/**
 * AI assistant (Cursor SDK) — /api/assistant/* routes, cookie-session only
 * (session.requireCookieAuth first in every handler — a PAT must never reach
 * this: see shared/contracts.ts's own comment on the AI-assistant section).
 * Registered inside index.ts's protectedScope, next to registerPageChangeRoutes.
 *
 * 05.09.2026 — a run is now a server-side task (runs.ts's RunManager), not
 * something that lives and dies inside one HTTP request: POST /runs starts
 * it and returns immediately, GET /runs/:runId/events is a pure subscriber
 * (a dropped connection here does NOT cancel the run — see runs.ts's doc
 * comment). POST /chat/stream is kept as a thin backward-compatible wrapper
 * around the same startRun()/subscribe() pair.
 */
import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type {
  ActiveAssistantRunResponse,
  AssistantApprovalDecisionResponse,
  AssistantFeedbackResponse,
  AssistantCodexLoginState,
  AssistantConnectionCheck,
  AssistantConversation,
  AssistantConversationsResponse,
  AssistantMessage,
  AssistantModelsResponse,
  AssistantRunEvent,
  AssistantSettings,
  AssistantStreamEvent,
  DeskAdvisorsResponse,
  SendAssistantMessageBody,
  StartAssistantRunResponse,
  User,
} from '../../shared/contracts.js';
import {
  assistantApprovalDecisionBodySchema,
  assistantFeedbackBodySchema,
  assistantWarmBodySchema,
  assistantSurveyBodySchema,
  resolveActionGateBodySchema,
  saveAssistantKeyBodySchema,
  sendAssistantMessageBodySchema,
  updateAssistantModelBodySchema,
  createDeskItemBodySchema,
  updateConversationBodySchema,
} from '../../shared/contracts.js';
import * as session from '../auth/session.js';
import { assertNotDemo } from '../demo.js';
import { badRequest, conflict, forbidden, notFound, HttpError } from '../errors.js';
import { parseBody, queryString } from '../validate.js';
import { hasSecretConfigured } from '../secretCrypto.js';
import { recordAudit } from '../audit.js';
import * as assistantStore from './store.js';
import { extractDeliveryLinksFromText } from './deliveryLinks.js';
import type { AssistantConversationRow, AssistantMessageRow, AssistantSettingsRow } from './store.js';
import { getAgent, listAgents } from '../agents/store.js';
import { dispatchExternalAgentTurn } from '../agents/externalRuntime.js';
import * as runs from './runs.js';
import * as analytics from './analytics.js';
import { authorizeAssistantNavigation, requireAssistantSpaceAccess } from './access.js';
import { cursorRuntimeAvailable, listCursorModels, verifyCursorApiKey } from './cursorRuntime.js';
import * as sharedKeys from './sharedKeys.js';
import { warmAssistant, warmRateLimitAllows } from './warm.js';
import { isKnownProviderModel, parseAssistantModel, PROVIDER_MODELS, providerModelId } from './models.js';
import {
  buildProviderKeyInfo,
  deleteProviderCredential,
  auditHost,
  checkEndpointOrThrow,
  loadOpenAiModels,
  parseCredentialProvider,
  parseKeyProvider,
  saveProviderCredential,
  verifyProviderKeyBody,
} from './providerCredentials.js';
import {
  describeAssistantProviders,
  planAssistantRoute,
  resolveApiKey,
  resolveAssistantRoute,
  resolveKeySource,
  resolveProviderCredential,
} from './providerRouting.js';
import { verifyOpenAiServer, verifyProviderKey } from './runtime/index.js';
import { codexEnabled, providerEnabled } from './providerFlags.js';
import { CodexBusyError } from './codexHome.js';
import { CodexUnavailableError, cancelCodexLogin, checkCodexLogin, getCodexLoginState, startCodexLogin } from './codexLogin.js';
import { codexAuthStore, saveCodexLogin } from './codexStore.js';
import { codexRuntimeAvailable } from './codexHome.js';

export { resolveApiKey };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const ndjsonHeaders = {
  'content-type': 'application/x-ndjson; charset=utf-8',
  'cache-control': 'no-cache, no-transform',
  'x-accel-buffering': 'no',
} as const;

/** The one answer to "no key anywhere" for a run start / model change; generic because the key can come from several places. */
const NO_KEY_MESSAGE = 'No Orbia AI key is configured — add your own key in account settings or ask an administrator';

/** `?space=<slug>` on the settings routes: optional, trimmed, bounded. */
const keySpaceQuerySchema = z.object({ space: z.string().trim().max(200).optional() });

/**
 * The space level of the key lookup for a read-style route: the slug from
 * `?space=` only when the caller may read that space (viewer+, the same gate as
 * a run — requireAssistantSpaceAccess). An unknown slug and a space the caller
 * cannot see are both just "no space level" (null), never an error, so the
 * answer cannot be used to probe which private slugs exist.
 */
async function authorizedKeySpace(request: FastifyRequest, user: User): Promise<string | null> {
  const { space } = parseBody(keySpaceQuerySchema, request.query ?? {});
  if (!space) return null;
  try {
    await requireAssistantSpaceAccess(user, space);
  } catch (err) {
    if (err instanceof HttpError && err.status === 404) return null;
    throw err;
  }
  return space;
}

/** `codex login status` against the user's stored sign-in; false when there is none or the CLI says it is not valid. */
async function checkCodexSignIn(userId: string): Promise<boolean> {
  try {
    return await checkCodexLogin(userId, codexAuthStore(userId));
  } catch (error) {
    if (error instanceof CodexUnavailableError) throw new HttpError(503, error.message);
    if (error instanceof CodexBusyError) throw new HttpError(409, error.message);
    throw error;
  }
}

async function buildSettingsResponse(user: User, space: string | null): Promise<AssistantSettings> {
  const userId = user.id;
  const settings = await assistantStore.getSettings(userId);
  const picked = await resolveKeySource(userId, space, settings);
  const [plan, providers] = await Promise.all([planAssistantRoute(userId, space, settings.modelId), describeAssistantProviders(userId, space, picked, user)]);
  const cursorAvailable = cursorRuntimeAvailable();
  return {
    provider: 'CURSOR',
    model: settings.modelId,
    apiKeyConfigured: plan !== null,
    apiKeySource: plan?.source ?? 'none',
    apiKeyName: plan?.keyName ?? null,
    personalKeysAllowed: picked.personalKeysAllowed,
    encryptionAvailable: hasSecretConfigured(),
    // What a run on this plan needs: its own runtime (Cursor SDK, Codex binary); the key-based providers need none.
    runtimeAvailable: plan?.provider === 'codex' ? codexRuntimeAvailable() : plan !== null && plan.provider !== 'cursor' ? true : cursorAvailable,
    cursorRuntimeAvailable: cursorAvailable,
    routeProvider: plan?.provider ?? null,
    routeModel: plan && plan.provider !== 'cursor' ? plan.modelId : null,
    endpointHost: plan?.provider === 'openai' ? (plan.endpointHost ?? null) : null,
    providers,
  };
}

function serializeMessage(row: AssistantMessageRow): AssistantMessage {
  return {
    id: row.id,
    role: row.role,
    content: row.content,
    speakerAgentId: row.speakerAgentId,
    createdAt: row.createdAt.toISOString(),
  };
}

/** Shared by POST /runs, POST /chat/stream: finds/creates the conversation a message belongs to (same resolution order as before this round's split: explicit id > startNew > latest). */
async function resolveConversationForMessage(
  userId: string,
  input: SendAssistantMessageBody,
  navigation: { space: string | null; pageId: string | null },
): Promise<AssistantConversationRow> {
  const initialLinked = [
    ...(input.linkedPageIds ?? []),
    ...(navigation.pageId ? [navigation.pageId] : []),
  ];
  const isSteward = input.kind === 'steward';
  let conversation = input.startNew
    ? null
    : input.conversationId
      ? await assistantStore.findConversation(input.conversationId, userId)
      : isSteward
        ? await assistantStore.findStewardConversation(userId)
        : await assistantStore.findLatestConversation(userId);
  if (input.conversationId && !conversation) throw notFound('assistant conversation');
  if (!conversation) {
    const model = await assistantStore.getModel(userId);
    conversation = await assistantStore.insertConversation({
      userId,
      title: isSteward ? 'Orbia' : (input.displayMessage ?? input.message).slice(0, 80),
      cursorAgentId: `agent-${randomUUID()}`,
      model,
      spaceSlug: isSteward ? null : navigation.space,
      kind: input.kind ?? 'discussion',
      deskStatus: isSteward ? 'done' : 'running',
      linkedPageIds: isSteward ? [] : [...new Set(initialLinked)],
    });
  } else if (!isSteward && (navigation.space || initialLinked.length > 0)) {
    await assistantStore.mergeConversationContext(conversation.id, {
      spaceSlug: navigation.space,
      linkedPageIds: initialLinked,
    });
  }
  if (!isSteward) {
    const msgLinks = extractDeliveryLinksFromText(input.message);
    if (msgLinks.length > 0) {
      await assistantStore.mergeConversationDeliveryLinks(conversation.id, msgLinks).catch(() => undefined);
    }
  }
  return conversation;
}

/**
 * The ONE start-a-run path behind POST /runs and the compatibility POST
 * /chat/stream (they used to repeat this block, which is how a check could
 * land in one and not the other). The `space` and `pageId` in the body are
 * client claims about where the user is, and the assistant loads data keyed by
 * them (the space's `.agent` rules, the open page) — so they are authorized
 * first, before any conversation is found or created and before the key is
 * resolved: a space the caller cannot read is a 404 `space not found`, the same
 * answer as for a slug that does not exist (security review F-05). A
 * `conversationId` does not bypass it: the conversation is the caller's own
 * but is not bound to a space, so every message is checked on its own.
 */
async function startRunForRequest(request: FastifyRequest): Promise<{ runId: string; conversationId: string }> {
  const user = request.authUser!;
  const input = parseBody(sendAssistantMessageBodySchema, request.body);
  const navigation = await authorizeAssistantNavigation(user, input);
  const conversation = await resolveConversationForMessage(user.id, input, navigation);

  // External runtime agents route through Dispatch + Callback (no built-in AI key needed).
  if (input.advisorId) {
    const agent = await getAgent(input.advisorId).catch(() => null);
    if (agent && agent.runtime === 'external' && agent.externalEndpoint) {
      const host = request.headers.host || `127.0.0.1:${process.env.PORT || '4870'}`;
      const proto = (request.headers['x-forwarded-proto'] as string | undefined)?.split(',')[0]?.trim() || request.protocol || 'http';
      const callbackBaseUrl = process.env.PUBLIC_URL || `${proto}://${host}`;
      const dispatched = await dispatchExternalAgentTurn({
        user,
        conversation,
        agent,
        message: input.message,
        displayMessage: input.displayMessage,
        space: navigation.space,
        pageId: navigation.pageId,
        callbackBaseUrl,
      });
      return { runId: dispatched.runId, conversationId: dispatched.conversationId };
    }
  }

  const route = await resolveAssistantRoute(user, navigation.space, conversation.model);
  if (!route) throw conflict(NO_KEY_MESSAGE);
  if (route.provider === 'cursor' && !cursorRuntimeAvailable()) throw new HttpError(503, 'Cursor SDK requires Node.js 22.13 or newer');
  if (route.provider === 'codex' && !codexRuntimeAvailable()) throw new HttpError(503, 'Codex is not available on this server');

  return runs.startRun({
    user,
    conversation,
    message: input.message,
    displayMessage: input.displayMessage,
    runMode: input.runMode,
    currentPath: input.currentPath ?? null,
    localDate: input.localDate,
    space: navigation.space,
    pageId: navigation.pageId,
    advisorId: input.advisorId ?? null,
    route,
  });
}

/**
 * GET .../runs/:runId/events — the NDJSON subscription to a run, shared by the
 * signed-in route and the public-site route (publicRoutes.ts), which differ
 * only in WHO may read a run: `mayRead` gets the run's owner and conversation
 * and is asked BEFORE anything is written; false (or an unknown run) is a 404
 * `assistant run not found`, never a hijacked half-open stream.
 *
 * Live run: replay of the buffer with seq > since, then live events until the
 * terminal one. A run no longer in memory (evicted after RETAIN_MS, or lost
 * across a restart): its terminal state from ai_runs, once.
 */
export async function streamRunEvents(
  request: FastifyRequest,
  reply: FastifyReply,
  runId: string,
  since: number,
  mayRead: (run: { userId: string; conversationId: string }) => boolean | Promise<boolean>,
  /** The public site: an anonymous visitor gets the code of a failed run, never the provider's own words. */
  options: { hideProviderDetail?: boolean } = {},
): Promise<void> {
  const shown = (event: AssistantRunEvent): AssistantRunEvent => {
    if (!options.hideProviderDetail || event.type !== 'error') return event;
    const { detail: _detail, httpStatus: _httpStatus, ...rest } = event;
    return rest;
  };
  const peeked = runs.peek(runId);
  if (peeked) {
    if (!(await mayRead(peeked))) throw notFound('assistant run');
    reply.hijack();
    reply.raw.writeHead(200, ndjsonHeaders);
    let closed = false;
    // Declared before `send` and reassigned right after — runs.subscribe()
    // below calls `send` SYNCHRONOUSLY while replaying buffered events, and
    // if the replay's last event is already terminal, `send` needs to call
    // `unsubscribe()` from inside that very call. A `const unsubscribe =
    // runs.subscribe(...)` one-liner puts `unsubscribe` in the temporal
    // dead zone for exactly that synchronous replay call — `send` throwing
    // a ReferenceError there left the hijacked response hanging forever
    // (caught live in this round's own smoke test: a replay-only
    // reconnect stalled for the full curl --max-time instead of closing).
    let unsubscribe: (() => void) | null = null;
    const send = (event: AssistantRunEvent): void => {
      if (closed || reply.raw.writableEnded || reply.raw.destroyed) return;
      reply.raw.write(`${JSON.stringify(shown(event))}\n`);
      if (event.type === 'complete' || event.type === 'stopped' || event.type === 'error') {
        closed = true;
        unsubscribe?.();
        reply.raw.end();
      }
    };
    const subscribed = runs.subscribe(runId, since, send);
    if (!subscribed) {
      // Evicted between peek() and here (mayRead may have awaited): answer from the database instead of hanging open.
      const historical = await runs.loadTerminalFromDb(runId);
      if (historical && historical.event.type !== 'ping' && historical.event.seq > since) send(historical.event);
      if (!closed && !reply.raw.writableEnded) reply.raw.end();
      return;
    }
    unsubscribe = subscribed;
    // Only unsubscribe on a dropped connection — never abort the run itself.
    request.raw.on('close', () => {
      if (!closed) {
        closed = true;
        unsubscribe?.();
      }
    });
    return;
  }

  // External runtime runs (`ext-async-...` / `ext-sync-...` / `ext-err-...`) do
  // not live in `ai_runs`; their results arrive asynchronously via
  // `/api/agents/external/callback` and are observed through conversation polling.
  if (runId.startsWith('ext-')) {
    reply.hijack();
    reply.raw.writeHead(200, ndjsonHeaders);
    reply.raw.end();
    return;
  }

  // Not in memory: either it finished long enough ago to be evicted, or it
  // was lost across a restart (runs.recoverAfterRestart turned it into
  // 'error') — either way ai_runs still has its terminal state.
  const historical = await runs.loadTerminalFromDb(runId);
  if (!historical || !(await mayRead(historical))) throw notFound('assistant run');
  reply.hijack();
  reply.raw.writeHead(200, ndjsonHeaders);
  if (historical.event.type !== 'ping' && historical.event.seq > since) {
    reply.raw.write(`${JSON.stringify(shown(historical.event))}\n`);
  }
  reply.raw.end();
}

/**
 * Gate of the space-key routes: 404 `space not found` for a slug that does not
 * exist, 403 unless the caller administers the space (an instance admin or an
 * explicit `admin` member — session.canAdministerSpace, the same rule as the
 * rest of the space administration). The key is operational data in
 * PostgreSQL, so a plain member never reads even its name.
 */
async function requireSpaceKeyAdmin(request: FastifyRequest, space: string): Promise<User> {
  const user = request.authUser!;
  await session.requireSpaceAdministratorForUser(user, space);
  return user;
}

/** The OpenAI-compatible check of the personal settings screen: the form's values when it sends them, otherwise the saved credential. */
async function checkOpenAiServer(userId: string, space: string | null, rawBody: unknown): Promise<AssistantConnectionCheck> {
  const body = (rawBody ?? {}) as { apiKey?: unknown; baseUrl?: unknown; models?: unknown };
  let endpoint: { baseUrl: string; scope: 'user' | 'space' | 'instance' | 'environment'; model: string; secret: string } | null = null;
  if (typeof body.baseUrl === 'string' && body.baseUrl.trim()) {
    const model = Array.isArray(body.models) ? body.models.find((id): id is string => typeof id === 'string' && id.trim() !== '') : undefined;
    if (!model) throw badRequest('models is required');
    endpoint = { baseUrl: await checkEndpointOrThrow(body.baseUrl, 'user'), scope: 'user', model: model.trim(), secret: typeof body.apiKey === 'string' ? body.apiKey.trim() : '' };
  } else {
    const saved = await resolveProviderCredential(userId, space, 'openai');
    if (saved?.config) endpoint = { baseUrl: saved.config.baseUrl, scope: saved.scope, model: saved.config.models[0]!, secret: saved.secret };
  }
  if (!endpoint) return { ok: false, apiKeyName: null };
  const result = await verifyOpenAiServer(endpoint.secret, { baseUrl: endpoint.baseUrl, scope: endpoint.scope, model: endpoint.model });
  return { ok: result.verdict === 'ok', apiKeyName: null, message: result.message ?? null };
}

export function registerAssistantRoutes(app: FastifyInstance): void {
  app.get('/api/assistant/settings', async (request) => {
    session.requireCookieAuth(request);
    const user = request.authUser!;
    return buildSettingsResponse(user, await authorizedKeySpace(request, user));
  });

  app.get('/api/assistant/models', async (request) => {
    session.requireCookieAuth(request);
    const user = request.authUser!;
    const space = await authorizedKeySpace(request, user);
    const [resolved, current, cursorSource] = await Promise.all([resolveApiKey(user.id, space), assistantStore.getModel(user.id), resolveKeySource(user.id, space)]);
    const connected = (await describeAssistantProviders(user.id, space, cursorSource, user)).filter((provider) => provider.id !== 'cursor' && provider.connected);
    let items: AssistantModelsResponse['items'] = [{ id: 'auto', label: 'Auto', description: null }];
    let error: string | null = null;
    if (resolved && cursorRuntimeAvailable()) {
      try {
        items = (await listCursorModels(resolved.apiKey)).map((item) => (item.id === 'auto' ? item : { ...item, provider: 'cursor' as const }));
      } catch (err) {
        // The settings screen must stay usable even if Cursor's catalog is down —
        // but the reason has to be visible (it was silently swallowed before).
        error = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
        request.log.warn({ err }, 'assistant: Cursor model catalog failed');
      }
    } else if (!resolved && connected.length === 0) {
      error = 'no Cursor API key';
    }
    for (const provider of connected) {
      if (provider.id === 'cursor') continue;
      // OpenAI-compatible: the models of the credential a run would use, not a fixed catalogue.
      const catalog = provider.id === 'openai' ? (provider.models ?? []).map((id) => ({ id, label: id, description: null })) : PROVIDER_MODELS[provider.id];
      for (const model of catalog) {
        items.push({ ...model, id: providerModelId(provider.id, model.id), provider: provider.id });
      }
    }
    if (!items.some((item) => item.id === current)) items.push({ id: current, label: current, description: null });
    return { items, error } satisfies AssistantModelsResponse;
  });

  app.put('/api/assistant/settings/model', async (request) => {
    session.requireCookieAuth(request);
    const user = request.authUser!;
    const body = parseBody(updateAssistantModelBodySchema, request.body);
    const space = await authorizedKeySpace(request, user);
    const parsedModel = parseAssistantModel(body.model);
    if (parsedModel.provider !== 'cursor') {
      if (!providerEnabled(parsedModel.provider)) throw badRequest('Model is not available');
      if (!isKnownProviderModel(parsedModel.provider, parsedModel.modelId)) throw badRequest('Model is not available');
      if (!(await planAssistantRoute(user.id, space, body.model, { strict: true }))) throw conflict(NO_KEY_MESSAGE);
    } else if (body.model !== 'auto') {
      const resolved = await resolveApiKey(user.id, space);
      if (!resolved) throw conflict(NO_KEY_MESSAGE);
      if (!cursorRuntimeAvailable()) throw new HttpError(503, 'Cursor SDK requires Node.js 22.13 or newer');
      const models = await listCursorModels(resolved.apiKey);
      if (!models.some((item) => item.id === body.model)) throw badRequest('Cursor model is not available');
    }
    await assistantStore.saveModel(user.id, body.model);
    return buildSettingsResponse(user, space);
  });

  app.post('/api/assistant/settings/check', async (request) => {
    session.requireCookieAuth(request);
    const user = request.authUser!;
    const supplied = (request.body as { apiKey?: string } | undefined)?.apiKey?.trim();
    const apiKey = supplied || (await resolveApiKey(user.id, await authorizedKeySpace(request, user)))?.apiKey;
    if (!apiKey || !cursorRuntimeAvailable()) return { ok: false, apiKeyName: null } satisfies AssistantConnectionCheck;
    try {
      const identity = await verifyCursorApiKey(apiKey);
      return { ok: true, apiKeyName: identity.apiKeyName } satisfies AssistantConnectionCheck;
    } catch {
      return { ok: false, apiKeyName: null } satisfies AssistantConnectionCheck;
    }
  });

  app.put('/api/assistant/settings/key', async (request) => {
    assertNotDemo('Connecting an AI key');
    session.requireCookieAuth(request);
    const user = request.authUser!;
    // The instance policy: an admin who switched personal keys off means the shared key is the only one in use, so a new personal key could never be used.
    if (!(await sharedKeys.getPersonalKeysAllowed())) throw forbidden('Personal AI keys are disabled on this instance');
    if (!hasSecretConfigured()) throw conflict('ORBIA_SECRET is not configured on this server — Cursor API keys cannot be stored securely.');
    if (!cursorRuntimeAvailable()) throw new HttpError(503, 'Cursor SDK requires Node.js 22.13 or newer');
    const body = parseBody(saveAssistantKeyBodySchema, request.body);
    let identity: Awaited<ReturnType<typeof verifyCursorApiKey>>;
    try {
      identity = await verifyCursorApiKey(body.apiKey);
    } catch {
      throw badRequest('Cursor API key was not accepted');
    }
    await assistantStore.saveCursorKey(user.id, body.apiKey, identity.apiKeyName, identity.email);
    recordAudit(user.id, 'user.cursor_connected', user.id, { source: 'assistant' });
    return { ok: true, apiKeyName: identity.apiKeyName } satisfies AssistantConnectionCheck;
  });

  app.delete('/api/assistant/settings/key', async (request, reply) => {
    session.requireCookieAuth(request);
    const user = request.authUser!;
    await assistantStore.deleteCursorKey(user.id);
    recordAudit(user.id, 'user.cursor_disconnected', user.id, { source: 'assistant' });
    reply.status(204);
    return null;
  });

  // --- Keys of the other providers (personal) -------------------------------

  app.put('/api/assistant/settings/providers/:provider/key', async (request) => {
    assertNotDemo('Connecting an AI key');
    session.requireCookieAuth(request);
    const user = request.authUser!;
    const provider = parseKeyProvider((request.params as { provider: string }).provider);
    if (!(await sharedKeys.getPersonalKeysAllowed())) throw forbidden('Personal AI keys are disabled on this instance');
    const verified = await verifyProviderKeyBody(provider, request.body, { scope: 'user', userId: user.id });
    await saveProviderCredential(provider, { scope: 'user', userId: user.id }, verified.apiKey, verified.label, user.id, verified.config);
    recordAudit(user.id, 'user.assistant_provider_connected', user.id, { provider, source: 'assistant', ...(verified.config ? { host: auditHost(verified.config.baseUrl) } : {}) });
    return { ok: true, apiKeyName: verified.label } satisfies AssistantConnectionCheck;
  });

  app.delete('/api/assistant/settings/providers/:provider/key', async (request, reply) => {
    assertNotDemo('Disconnecting an AI key');
    session.requireCookieAuth(request);
    const user = request.authUser!;
    const provider = parseCredentialProvider((request.params as { provider: string }).provider);
    if (provider === 'codex') cancelCodexLogin(user.id);
    await deleteProviderCredential(provider, { scope: 'user', userId: user.id });
    recordAudit(user.id, 'user.assistant_provider_disconnected', user.id, { provider, source: 'assistant' });
    reply.status(204);
    return null;
  });

  // --- Codex: sign in with a ChatGPT subscription (device code) -------------
  // One pending login per user; the CLI's output gives the URL and the code, the finished auth.json is stored encrypted.

  app.post('/api/assistant/settings/providers/codex/login', async (request) => {
    if (!codexEnabled()) throw notFound('assistant provider');
    assertNotDemo('Connecting an AI account');
    session.requireCookieAuth(request);
    const user = request.authUser!;
    if (!(await sharedKeys.getPersonalKeysAllowed())) throw forbidden('Personal AI keys are disabled on this instance');
    if (!hasSecretConfigured()) throw conflict('ORBIA_SECRET is not configured on this server — the sign-in cannot be stored securely.');
    if (!codexRuntimeAvailable()) throw new HttpError(503, 'Codex is not available on this server');
    try {
      return await startCodexLogin(user.id, {
        save: (authJson, email) => saveCodexLogin(user.id, authJson, email),
        onConnected: () => recordAudit(user.id, 'user.assistant_provider_connected', user.id, { provider: 'codex', source: 'assistant' }),
      }) satisfies AssistantCodexLoginState;
    } catch (error) {
      if (error instanceof CodexUnavailableError) throw new HttpError(503, error.message);
      throw error;
    }
  });

  app.get('/api/assistant/settings/providers/codex/login', async (request) => {
    if (!codexEnabled()) throw notFound('assistant provider');
    session.requireCookieAuth(request);
    return getCodexLoginState(request.authUser!.id) satisfies AssistantCodexLoginState;
  });

  app.delete('/api/assistant/settings/providers/codex/login', async (request) => {
    if (!codexEnabled()) throw notFound('assistant provider');
    assertNotDemo('Connecting an AI account');
    session.requireCookieAuth(request);
    cancelCodexLogin(request.authUser!.id);
    return { status: 'idle' } satisfies AssistantCodexLoginState;
  });

  app.post('/api/assistant/settings/providers/:provider/check', async (request) => {
    session.requireCookieAuth(request);
    const user = request.authUser!;
    const provider = parseCredentialProvider((request.params as { provider: string }).provider);
    // Codex has no key: the CLI itself says whether the stored ChatGPT sign-in is valid.
    if (provider === 'codex') return { ok: await checkCodexSignIn(user.id), apiKeyName: null } satisfies AssistantConnectionCheck;
    if (provider === 'openai') return checkOpenAiServer(user.id, await authorizedKeySpace(request, user), request.body);
    const supplied = (request.body as { apiKey?: string } | undefined)?.apiKey?.trim();
    const secret = supplied || (await resolveProviderCredential(user.id, await authorizedKeySpace(request, user), provider))?.secret;
    if (!secret) return { ok: false, apiKeyName: null } satisfies AssistantConnectionCheck;
    return { ok: (await verifyProviderKey(provider, secret)) === 'ok', apiKeyName: null } satisfies AssistantConnectionCheck;
  });

  // OpenAI-compatible: the models the server offers, for the "load models" button (personal level).
  app.post('/api/assistant/settings/providers/openai/models', async (request) => {
    session.requireCookieAuth(request);
    const user = request.authUser!;
    if (!(await sharedKeys.getPersonalKeysAllowed())) throw forbidden('Personal AI keys are disabled on this instance');
    return loadOpenAiModels(request.body, { scope: 'user', userId: user.id });
  });

  // --- Space-wide shared key (/api/spaces/:space/assistant-key) -------------
  // One Cursor key for a whole space: set by a space admin (or an instance
  // admin), used by every member's runs in that space unless they have their
  // own key (and the instance policy allows it). Never returned, only the name.

  app.get('/api/spaces/:space/assistant-key', async (request) => {
    session.requireCookieAuth(request);
    const { space } = request.params as { space: string };
    await requireSpaceKeyAdmin(request, space);
    return sharedKeys.buildSpaceKeyInfo(space);
  });

  app.put('/api/spaces/:space/assistant-key', async (request) => {
    assertNotDemo('Connecting an AI key');
    session.requireCookieAuth(request);
    const { space } = request.params as { space: string };
    const user = await requireSpaceKeyAdmin(request, space);
    const verified = await sharedKeys.verifySharedKeyBody(request.body);
    await sharedKeys.saveSpaceKey(space, verified.apiKey, verified.apiKeyName, verified.email, user.id);
    recordAudit(user.id, 'assistant.space_key_set', space, { keyName: verified.apiKeyName });
    return sharedKeys.buildSpaceKeyInfo(space);
  });

  app.delete('/api/spaces/:space/assistant-key', async (request, reply) => {
    session.requireCookieAuth(request);
    const { space } = request.params as { space: string };
    const user = await requireSpaceKeyAdmin(request, space);
    await sharedKeys.deleteSpaceKey(space);
    recordAudit(user.id, 'assistant.space_key_removed', space);
    reply.status(204);
    return null;
  });

  // The same for the other providers, one key per provider and space.

  app.get('/api/spaces/:space/assistant-providers/:provider/key', async (request) => {
    session.requireCookieAuth(request);
    const { space, provider: rawProvider } = request.params as { space: string; provider: string };
    await requireSpaceKeyAdmin(request, space);
    return buildProviderKeyInfo(parseKeyProvider(rawProvider), 'space', space);
  });

  app.put('/api/spaces/:space/assistant-providers/:provider/key', async (request) => {
    assertNotDemo('Connecting an AI key');
    session.requireCookieAuth(request);
    const { space, provider: rawProvider } = request.params as { space: string; provider: string };
    const user = await requireSpaceKeyAdmin(request, space);
    const provider = parseKeyProvider(rawProvider);
    const verified = await verifyProviderKeyBody(provider, request.body, { scope: 'space', space });
    await saveProviderCredential(provider, { scope: 'space', space }, verified.apiKey, verified.label, user.id, verified.config);
    recordAudit(user.id, 'assistant.space_provider_key_set', space, { provider, keyName: verified.label, ...(verified.config ? { host: auditHost(verified.config.baseUrl) } : {}) });
    return buildProviderKeyInfo(provider, 'space', space);
  });

  app.post('/api/spaces/:space/assistant-providers/openai/models', async (request) => {
    session.requireCookieAuth(request);
    const { space } = request.params as { space: string };
    await requireSpaceKeyAdmin(request, space);
    return loadOpenAiModels(request.body, { scope: 'space', space });
  });

  app.delete('/api/spaces/:space/assistant-providers/:provider/key', async (request, reply) => {
    assertNotDemo('Disconnecting an AI key');
    session.requireCookieAuth(request);
    const { space, provider: rawProvider } = request.params as { space: string; provider: string };
    const user = await requireSpaceKeyAdmin(request, space);
    const provider = parseKeyProvider(rawProvider);
    await deleteProviderCredential(provider, { scope: 'space', space });
    recordAudit(user.id, 'assistant.space_provider_key_removed', space, { provider });
    reply.status(204);
    return null;
  });

  app.get('/api/assistant/chat', async (request) => {
    session.requireCookieAuth(request);
    const user = request.authUser!;
    const conversationId = queryString(request.query, 'conversationId') || undefined;
    const stewardOnly = queryString(request.query, 'steward') === '1';
    const conversation = conversationId
      ? await assistantStore.findConversation(conversationId, user.id)
      : stewardOnly
        ? await assistantStore.findStewardConversation(user.id)
        : await assistantStore.findLatestConversation(user.id);
    if (conversationId && !conversation) throw notFound('assistant conversation');
    const messages = conversation ? await assistantStore.listMessages(conversation.id) : [];
    const actionGates = conversation ? await assistantStore.listActionGates(conversation.id) : [];
    const ratings = await analytics.listFeedback(
      messages.filter((m) => m.role === 'assistant').map((m) => m.id),
      user.id,
    );
    const surveyDue = conversation ? await analytics.computeSurveyDue(conversation.id) : null;
    // The route of the conversation's own model, resolved as a run would: the model selected in settings may differ.
    const plan = conversation ? await planAssistantRoute(user.id, await authorizedKeySpace(request, user), conversation.model) : null;
    return {
      conversationId: conversation?.id ?? null,
      title: conversation?.title ?? null,
      model: conversation?.model ?? null,
      spaceSlug: conversation?.spaceSlug ?? null,
      kind: conversation?.kind ?? 'discussion',
      deskStatus: conversation?.deskStatus ?? 'needs_you',
      linkedPageIds: conversation?.linkedPageIds ?? [],
      deliveryLinks: conversation?.deliveryLinks ?? [],
      routeModel: plan && plan.provider !== 'cursor' ? plan.modelId : null,
      endpointHost: plan?.provider === 'openai' ? (plan.endpointHost ?? null) : null,
      messages: messages.map((m) => (m.role === 'assistant' ? { ...serializeMessage(m), feedback: ratings.get(m.id) ?? null } : serializeMessage(m))),
      actionGates,
      surveyDue,
      activeRun: conversation ? runs.getActiveRunForConversation(conversation.id) : null,
    } satisfies AssistantConversation;
  });

  app.put('/api/assistant/messages/:messageId/feedback', async (request) => {
    session.requireCookieAuth(request);
    const user = request.authUser!;
    const { messageId } = request.params as { messageId: string };
    const body = parseBody(assistantFeedbackBodySchema, request.body);
    // A malformed id can never match a message; answering 404 avoids a uuid cast error.
    if (!UUID_RE.test(messageId) || !(await analytics.findOwnedAssistantMessage(messageId, user.id))) throw notFound('assistant message');
    await analytics.setFeedback(messageId, user.id, body.rating);
    return { messageId, rating: body.rating } satisfies AssistantFeedbackResponse;
  });

  app.post('/api/assistant/conversations/:conversationId/survey', async (request, reply) => {
    session.requireCookieAuth(request);
    const user = request.authUser!;
    const { conversationId } = request.params as { conversationId: string };
    const body = parseBody(assistantSurveyBodySchema, request.body);
    const conversation = UUID_RE.test(conversationId) ? await assistantStore.findConversation(conversationId, user.id) : null;
    if (!conversation) throw notFound('assistant conversation');
    if (!(await analytics.isAssistantMessageOf(body.afterMessageId, conversation.id))) {
      throw badRequest('afterMessageId must be an assistant message of this conversation');
    }
    await analytics.upsertSurvey({
      conversationId: conversation.id,
      userId: user.id,
      afterMessageId: body.afterMessageId,
      answer: body.answer,
      comment: body.comment?.trim() || null,
    });
    reply.status(201);
    return { ok: true };
  });

  app.post('/api/assistant/gates/:gateId/resolve', async (request) => {
    assertNotDemo('Resolving an action gate');
    session.requireCookieAuth(request);
    const user = request.authUser!;
    const { gateId } = request.params as { gateId: string };
    const body = parseBody(resolveActionGateBodySchema, request.body);
    const gate = UUID_RE.test(gateId) ? await assistantStore.findActionGate(gateId, user.id) : null;
    if (!gate) throw notFound('action gate');
    if (gate.status === 'resolved') return gate;
    const chosen = gate.actions.find((a) => a.id === body.actionId);
    if (!chosen) throw badRequest('Unknown actionId for this gate');

    const conversation = await assistantStore.findConversation(gate.conversationId, user.id);
    let targetUrl = chosen.webhookUrl?.trim() || null;
    if (!targetUrl && chosen.useAgentEndpoint && gate.agentId) {
      const agent = await getAgent(gate.agentId).catch(() => null);
      targetUrl = agent?.externalEndpoint?.trim() || null;
    }

    let webhookResult: string | null = null;
    if (targetUrl) {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 15_000);
        try {
          const resp = await fetch(targetUrl, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              gateId: gate.id,
              actionId: chosen.id,
              label: chosen.label,
              note: body.note ?? null,
              payload: chosen.payload ?? null,
              conversationId: gate.conversationId,
              space: conversation?.spaceSlug ?? null,
              pageId: gate.pageId,
            }),
            signal: controller.signal,
          });
          const text = (await resp.text()).slice(0, 400);
          webhookResult = `HTTP ${resp.status}${text ? `: ${text}` : ''}`;
        } finally {
          clearTimeout(timer);
        }
      } catch (err) {
        webhookResult = `Error: ${err instanceof Error ? err.message : 'webhook call failed'}`;
      }
    }

    const resolved = await assistantStore.resolveActionGate(gate.id, user.id, {
      chosenActionId: chosen.id,
      resolutionNote: body.note ?? null,
      webhookResult,
    });
    const noteLine = body.note ? `\n${body.note}` : '';
    const webhookLine = webhookResult ? `\n\nExecutor result: ${webhookResult}` : '';
    const decisionText = `[Decision: ${chosen.label}]${noteLine}${webhookLine}`;

    // If no external webhook handled this action and it is not a cancel/danger
    // action, automatically wake the agent so it can revise or continue.
    const shouldResumeAgent = !targetUrl && chosen.style !== 'danger' && conversation !== null;
    if (shouldResumeAgent && conversation) {
      const route = await resolveAssistantRoute(user, conversation.spaceSlug, conversation.model).catch(() => null);
      if (route) {
        try {
          await runs.startRun({
            user,
            conversation,
            message:
              `The user responded to your Action Gate "${gate.title}" by clicking "${chosen.label}".` +
              (body.note ? `\nUser note: ${body.note}` : '') +
              `\nContinue from this decision (revise the draft, update memory with update_agent_memory if they stated a durable preference, or post a fresh request_human_action gate when ready).`,
            displayMessage: decisionText,
            runMode: 'agent',
            space: conversation.spaceSlug,
            pageId: gate.pageId,
            currentPath: conversation.spaceSlug
              ? `/s/${encodeURIComponent(conversation.spaceSlug)}/tasks/${encodeURIComponent(conversation.id)}`
              : '/tasks',
            route,
            advisorId: gate.agentId,
          });
          return resolved!;
        } catch {
          // Fall back to recording the decision message if a run is already active.
        }
      }
    }

    await assistantStore.insertMessage(gate.conversationId, 'user', decisionText);
    // Routine/task sessions complete automatically once the human approves via webhook or cancels/skips.
    if (conversation?.kind === 'session') {
      await assistantStore.setConversationDeskStatus(gate.conversationId, 'done');
    }
    return resolved!;
  });

  app.get('/api/assistant/advisors', async (request) => {
    session.requireCookieAuth(request);
    const space = queryString(request.query, 'space') || undefined;
    const agents = await listAgents(space ? { space } : undefined);
    return {
      items: agents.map((a) => ({
        id: a.id,
        name: a.name,
        role: a.role,
        color: a.color,
        description: a.description,
        isDefault: a.isDefault,
      })),
    } satisfies DeskAdvisorsResponse;
  });

  app.get('/api/assistant/conversations', async (request) => {
    session.requireCookieAuth(request);
    const user = request.authUser!;
    const rawSpace = queryString(request.query, 'space') || undefined;
    const rawPageId = queryString(request.query, 'pageId') || undefined;
    if (rawSpace) {
      await requireAssistantSpaceAccess(user, rawSpace);
    }
    const rows = await assistantStore.listConversations(user.id, 50, {
      ...(rawSpace ? { spaceSlug: rawSpace } : {}),
      ...(rawPageId ? { pageId: rawPageId } : {}),
    });
    const pendingGates = await assistantStore.listPendingActionGatesByConversation(
      user.id,
      rows.map((r) => r.id),
    );
    const items = rows.map((conversation) => {
      const activeRunId = runs.getActiveRunForConversation(conversation.id)?.runId ?? null;
      return {
        conversationId: conversation.id,
        title: conversation.title,
        model: conversation.model,
        spaceSlug: conversation.spaceSlug,
        kind: conversation.kind,
        deskStatus: activeRunId ? 'running' : conversation.deskStatus,
        linkedPageIds: conversation.linkedPageIds,
        deliveryLinks: conversation.deliveryLinks,
        createdAt: conversation.createdAt.toISOString(),
        updatedAt: conversation.updatedAt.toISOString(),
        activeRunId,
        pendingGate: pendingGates.get(conversation.id) ?? null,
      };
    });
    return { items } satisfies AssistantConversationsResponse;
  });

  app.post('/api/assistant/conversations', async (request, reply) => {
    assertNotDemo('Creating a desk item');
    session.requireCookieAuth(request);
    const user = request.authUser!;
    const body = parseBody(createDeskItemBodySchema, request.body);
    await requireAssistantSpaceAccess(user, body.space);
    const created = await assistantStore.insertConversation({
      userId: user.id,
      title: body.title,
      cursorAgentId: `task-${randomUUID()}`,
      model: 'auto',
      spaceSlug: body.space,
      kind: 'discussion',
      deskStatus: body.deskStatus,
      linkedPageIds: body.linkedPageIds ?? [],
      deliveryLinks: body.deliveryLinks ?? [],
    });
    reply.status(201);
    return {
      conversationId: created.id,
      title: created.title,
      model: created.model,
      spaceSlug: created.spaceSlug,
      kind: created.kind,
      deskStatus: created.deskStatus,
      linkedPageIds: created.linkedPageIds,
      deliveryLinks: created.deliveryLinks,
      createdAt: created.createdAt.toISOString(),
      updatedAt: created.updatedAt.toISOString(),
      activeRunId: null,
      pendingGate: null,
    };
  });

  app.patch('/api/assistant/conversations/:conversationId', async (request) => {
    assertNotDemo('Updating a discussion');
    session.requireCookieAuth(request);
    const user = request.authUser!;
    const { conversationId } = request.params as { conversationId: string };
    if (!UUID_RE.test(conversationId)) throw notFound('assistant conversation');
    const body = parseBody(updateConversationBodySchema, request.body);
    const updated = await assistantStore.updateConversation(conversationId, user.id, body);
    if (!updated) throw notFound('assistant conversation');
    const activeRunId = runs.getActiveRunForConversation(updated.id)?.runId ?? null;
    return {
      conversationId: updated.id,
      title: updated.title,
      model: updated.model,
      spaceSlug: updated.spaceSlug,
      kind: updated.kind,
      deskStatus: activeRunId ? 'running' : updated.deskStatus,
      linkedPageIds: updated.linkedPageIds,
      deliveryLinks: updated.deliveryLinks,
      createdAt: updated.createdAt.toISOString(),
      updatedAt: updated.updatedAt.toISOString(),
      activeRunId,
    };
  });

  // --- Continuous runs (05.09.2026) ----------------------------------------

  app.post('/api/assistant/runs', async (request, reply) => {
    assertNotDemo('The AI assistant');
    session.requireCookieAuth(request);
    const { runId, conversationId } = await startRunForRequest(request);
    reply.status(202);
    return { conversationId, runId } satisfies StartAssistantRunResponse;
  });

  // The panel was opened (or its conversation switched): prepare for the next message. Same checks as a run;
  // the preparation itself runs after the 202 and costs no model tokens (warm.ts).
  app.post('/api/assistant/warm', async (request, reply) => {
    assertNotDemo('The AI assistant');
    session.requireCookieAuth(request);
    const user = request.authUser!;
    const input = parseBody(assistantWarmBodySchema, request.body);
    const navigation = await authorizeAssistantNavigation(user, input);
    const conversation = input.conversationId ? await assistantStore.findConversation(input.conversationId, user.id) : null;
    if (input.conversationId && !conversation) throw notFound('assistant conversation');
    reply.status(202);
    if (warmRateLimitAllows(user.id, [input.conversationId ?? null, navigation.space, navigation.pageId, input.runMode])) {
      void warmAssistant({ user, space: navigation.space, pageId: navigation.pageId, currentPath: input.currentPath ?? null, runMode: input.runMode, conversation });
    }
    return {};
  });

  app.get('/api/assistant/runs/:runId/events', async (request, reply) => {
    session.requireCookieAuth(request);
    const user = request.authUser!;
    const { runId } = request.params as { runId: string };
    const since = Number(queryString(request.query, 'since')) || 0;
    await streamRunEvents(request, reply, runId, since, (run) => run.userId === user.id);
  });

  app.get('/api/assistant/runs/active', async (request) => {
    session.requireCookieAuth(request);
    return { run: runs.getActiveRunForUser(request.authUser!.id) } satisfies ActiveAssistantRunResponse;
  });

  app.post('/api/assistant/runs/:runId/stop', async (request, reply) => {
    session.requireCookieAuth(request);
    const { runId } = request.params as { runId: string };
    const stopped = await runs.stop(runId, request.authUser!.id);
    if (!stopped) throw notFound('active assistant run');
    reply.status(202);
    return { stopped: true };
  });

  app.post('/api/assistant/runs/:runId/approvals/:approvalId', async (request) => {
    session.requireCookieAuth(request);
    const { runId, approvalId } = request.params as { runId: string; approvalId: string };
    const { decision } = parseBody(assistantApprovalDecisionBodySchema, request.body);
    const result = runs.decideApproval(runId, request.authUser!.id, approvalId, decision);
    if (result === 'not_found') throw notFound('assistant approval request');
    if (result === 'conflict') throw conflict('This approval request has already been decided, has expired, or its run has ended');
    return { approvalId, decision } satisfies AssistantApprovalDecisionResponse;
  });

  // --- Backward-compatible wrapper: same request, same response shape -----

  app.post('/api/assistant/chat/stream', async (request, reply) => {
    assertNotDemo('The AI assistant');
    session.requireCookieAuth(request);
    // Everything that can refuse (space/page access, key, runtime) happens in
    // here, BEFORE the response is hijacked below — a refusal is a plain JSON
    // error status, never a half-open NDJSON stream.
    const { runId, conversationId } = await startRunForRequest(request);

    reply.hijack();
    reply.raw.writeHead(200, ndjsonHeaders);
    const write = (event: AssistantStreamEvent): void => {
      if (!reply.raw.writableEnded && !reply.raw.destroyed) reply.raw.write(`${JSON.stringify(event)}\n`);
    };
    write({ type: 'conversation', conversationId });

    let closed = false;
    // See the /runs/:runId/events handler's own comment above: `unsubscribe`
    // must exist (even if not yet assigned) before `onEvent` can be called,
    // because runs.subscribe() below invokes it synchronously while
    // replaying — here that replay always includes at least the just-emitted
    // 'starting' status, and could include the terminal event too if the run
    // (mocked or genuinely instant) already finished by the time this
    // subscribes.
    let unsubscribe: (() => void) | null = null;
    const onEvent = (event: AssistantRunEvent): void => {
      if (closed || event.type === 'ping') return;
      const { seq: _seq, ...rest } = event;
      write(rest as AssistantStreamEvent);
      if (event.type === 'complete' || event.type === 'stopped' || event.type === 'error') {
        closed = true;
        unsubscribe?.();
        reply.raw.end();
      }
    };
    unsubscribe = runs.subscribe(runId, 0, onEvent) ?? (() => {});
    // Historically this route aborted the run when the request closed — that
    // was exactly the bug this round fixes (F5/navigation/idle-proxy killing
    // a run mid-thought). Now: only unsubscribe. The run keeps going; a
    // client can pick it back up via GET /runs/:runId/events?since=.
    request.raw.on('close', () => {
      if (!closed) {
        closed = true;
        unsubscribe?.();
      }
    });
  });

  app.post('/api/assistant/chat/:conversationId/stop', async (request, reply) => {
    session.requireCookieAuth(request);
    const { conversationId } = request.params as { conversationId: string };
    const active = runs.getActiveRunForConversation(conversationId);
    if (!active) throw notFound('active assistant run');
    const stopped = await runs.stop(active.runId, request.authUser!.id);
    if (!stopped) throw notFound('active assistant run');
    reply.status(202);
    return { stopped: true };
  });
}
