/**
 * External Agent Runtime — Dispatch + Callback protocol.
 *
 * Inspired by Lody (async sessions) and Raft (decoupled external runners):
 * - Outbound (Orbia -> External Agent): POSTs `turn.requested` with conversation
 *   context, `AGENT.md` instructions, `MEMORY.md`, and a scoped `callbackUrl` +
 *   `callbackToken`.
 *   - `202 Accepted` => async execution (Desk stays `running` until callback).
 *   - `200 OK` JSON  => sync fast-path (`{ reply?, actionGate?, deskStatus?, linkedPageIds? }`).
 * - Inbound (External Agent -> Orbia): `POST /api/agents/external/callback`
 *   authenticated by `callbackToken` (no cookie required) to push messages,
 *   "Needs You" Action Gates, or status updates back into Desk.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { ActionGateButton, AgentDetail, DeskStatus, User } from '../../shared/contracts.js';
import { badRequest, unauthorized } from '../errors.js';
import { parseBody } from '../validate.js';
import * as assistantStore from '../assistant/store.js';
import type { AssistantConversationRow } from '../assistant/store.js';
import {
  extractDeliveryLinksFromText,
  hasNewPrLink,
  updateDeliveryLinkStatuses,
} from '../assistant/deliveryLinks.js';

interface CallbackGrant {
  conversationId: string;
  userId: string;
  agentId: string;
  space: string | null;
  expiresAt: number;
}

const CALLBACK_TTL_MS = 24 * 60 * 60 * 1000;
const CALLBACK_PREFIX = 'orb_cb_';

function callbackSecret(): string {
  return (
    process.env.ORBIA_CALLBACK_SECRET ||
    process.env.SESSION_SECRET ||
    process.env.ENCRYPTION_KEY ||
    'orbia-local-callback-secret'
  );
}

function signPayload(encodedPayload: string): string {
  return createHmac('sha256', callbackSecret()).update(encodedPayload).digest('base64url');
}

/**
 * Issues a stateless HMAC-SHA256 signed callback token (`orb_cb_<payload>.<sig>`).
 * Survives server restarts and container deploys without needing an in-memory map
 * or extra database table.
 */
export function issueCallbackToken(
  grant: Omit<CallbackGrant, 'expiresAt'>,
  ttlMs = CALLBACK_TTL_MS,
): string {
  const full: CallbackGrant = { ...grant, expiresAt: Date.now() + ttlMs };
  const encoded = Buffer.from(JSON.stringify(full), 'utf8').toString('base64url');
  const sig = signPayload(encoded);
  return `${CALLBACK_PREFIX}${encoded}.${sig}`;
}

export function verifyCallbackToken(token: string): CallbackGrant | null {
  if (!token.startsWith(CALLBACK_PREFIX)) return null;
  const rest = token.slice(CALLBACK_PREFIX.length);
  const dot = rest.indexOf('.');
  if (dot <= 0 || dot === rest.length - 1) return null;
  const encoded = rest.slice(0, dot);
  const providedSig = rest.slice(dot + 1);
  const expectedSig = signPayload(encoded);
  const a = Buffer.from(providedSig, 'utf8');
  const b = Buffer.from(expectedSig, 'utf8');
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as Partial<CallbackGrant>;
    if (
      typeof parsed.conversationId !== 'string' ||
      typeof parsed.userId !== 'string' ||
      typeof parsed.agentId !== 'string' ||
      typeof parsed.expiresAt !== 'number'
    ) {
      return null;
    }
    if (parsed.expiresAt <= Date.now()) return null;
    return {
      conversationId: parsed.conversationId,
      userId: parsed.userId,
      agentId: parsed.agentId,
      space: typeof parsed.space === 'string' ? parsed.space : null,
      expiresAt: parsed.expiresAt,
    };
  } catch {
    return null;
  }
}

const externalActionGateSchema = z.object({
  title: z.string().trim().min(1).max(160),
  summary: z.string().max(4000).optional(),
  pageId: z.string().trim().min(1).max(120).nullable().optional(),
  actions: z
    .array(
      z.object({
        id: z.string().trim().min(1).max(64),
        label: z.string().trim().min(1).max(64),
        style: z.enum(['primary', 'secondary', 'danger']).optional(),
        webhookUrl: z.string().trim().max(500).nullable().optional(),
        useAgentEndpoint: z.boolean().optional(),
        payload: z.record(z.string(), z.unknown()).nullable().optional(),
      }),
    )
    .min(1)
    .max(6),
});

export const externalCallbackBodySchema = z.object({
  reply: z.string().max(50_000).optional(),
  linkedPageIds: z.array(z.string().trim().min(1).max(120)).max(50).optional(),
  deskStatus: z.enum(['needs_you', 'to_review', 'running', 'done']).optional(),
  actionGate: externalActionGateSchema.optional(),
});
export type ExternalCallbackBody = z.infer<typeof externalCallbackBodySchema>;

export async function applyExternalCallback(
  grant: CallbackGrant,
  body: ExternalCallbackBody,
): Promise<{ ok: true; conversationId: string; gateId?: string }> {
  const linked = [...(body.linkedPageIds ?? [])];
  if (body.actionGate?.pageId) linked.push(body.actionGate.pageId);
  if (linked.length > 0) {
    await assistantStore.mergeConversationContext(grant.conversationId, { linkedPageIds: linked });
  }

  if (body.reply && body.reply.trim()) {
    await assistantStore.insertMessage(grant.conversationId, 'assistant', body.reply.trim(), grant.agentId);
  }

  let gateId: string | undefined;
  if (body.actionGate) {
    const actions: ActionGateButton[] = body.actionGate.actions.map((a) => ({
      id: a.id,
      label: a.label,
      style: a.style ?? 'secondary',
      ...(a.webhookUrl ? { webhookUrl: a.webhookUrl } : {}),
      ...(a.useAgentEndpoint ? { useAgentEndpoint: true } : {}),
      ...(a.payload ? { payload: a.payload } : {}),
    }));
    const gate = await assistantStore.insertActionGate({
      conversationId: grant.conversationId,
      userId: grant.userId,
      agentId: grant.agentId,
      title: body.actionGate.title,
      summary: body.actionGate.summary ?? '',
      pageId: body.actionGate.pageId ?? null,
      actions,
    });
    gateId = gate.id;
  }

  let introducedNewPr = false;
  if (body.reply && body.reply.trim()) {
    const incomingLinks = extractDeliveryLinksFromText(body.reply);
    const { previous } = await assistantStore
      .mergeConversationDeliveryLinks(grant.conversationId, incomingLinks, (links) =>
        updateDeliveryLinkStatuses(links, 'lody_session', 'running', 'done'),
      )
      .catch(() => ({ previous: [], merged: [] }));
    introducedNewPr = hasNewPrLink(previous, incomingLinks);
  }

  const nextStatus: DeskStatus = body.actionGate
    ? 'needs_you'
    : introducedNewPr
      ? 'to_review'
      : body.deskStatus ?? (body.reply ? 'needs_you' : 'running');
  await assistantStore.setConversationDeskStatus(grant.conversationId, nextStatus);

  return { ok: true, conversationId: grant.conversationId, ...(gateId ? { gateId } : {}) };
}

export async function dispatchExternalAgentTurn(input: {
  user: User;
  conversation: AssistantConversationRow;
  agent: Omit<AgentDetail, 'recentSessions'>;
  message: string;
  displayMessage?: string;
  space: string | null;
  pageId: string | null;
  callbackBaseUrl: string;
}): Promise<{ conversationId: string; runId: string; async: boolean }> {
  const endpoint = input.agent.externalEndpoint?.trim();
  if (!endpoint) {
    throw badRequest(`External agent "${input.agent.name}" has no externalEndpoint configured`);
  }

  await assistantStore.insertMessage(input.conversation.id, 'user', input.displayMessage ?? input.message);
  await assistantStore.setConversationDeskStatus(input.conversation.id, 'running');

  const callbackToken = issueCallbackToken({
    conversationId: input.conversation.id,
    userId: input.user.id,
    agentId: input.agent.id,
    space: input.space,
  });
  const callbackUrl = `${input.callbackBaseUrl.replace(/\/+$/, '')}/api/agents/external/callback`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);
  try {
    const resp = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        event: 'turn.requested',
        conversationId: input.conversation.id,
        space: input.space,
        pageId: input.pageId,
        agentId: input.agent.id,
        agentName: input.agent.name,
        message: input.message,
        instructions: input.agent.instructions,
        memory: input.agent.memory,
        linkedPageIds: input.conversation.linkedPageIds,
        callbackUrl,
        callbackToken,
      }),
      signal: controller.signal,
    });

    if (!resp.ok) {
      const errText = (await resp.text().catch(() => '')).slice(0, 300);
      await assistantStore.insertMessage(
        input.conversation.id,
        'assistant',
        `External agent error (HTTP ${resp.status})${errText ? `: ${errText}` : ''}`,
        input.agent.id,
      );
      await assistantStore.setConversationDeskStatus(input.conversation.id, 'needs_you');
      return { conversationId: input.conversation.id, runId: `ext-err-${Date.now()}`, async: false };
    }

    if (resp.status === 202) {
      return { conversationId: input.conversation.id, runId: `ext-async-${Date.now()}`, async: true };
    }

    const ct = resp.headers.get('content-type') ?? '';
    if (ct.includes('application/json')) {
      const json = await resp.json().catch(() => null);
      if (json && typeof json === 'object') {
        const parsed = externalCallbackBodySchema.safeParse(json);
        if (parsed.success) {
          const grant = verifyCallbackToken(callbackToken)!;
          await applyExternalCallback(grant, parsed.data);
        }
      }
    }
    return { conversationId: input.conversation.id, runId: `ext-sync-${Date.now()}`, async: false };
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'External agent request failed';
    await assistantStore.insertMessage(
      input.conversation.id,
      'assistant',
      `External agent unreachable: ${msg}`,
      input.agent.id,
    );
    await assistantStore.setConversationDeskStatus(input.conversation.id, 'needs_you');
    return { conversationId: input.conversation.id, runId: `ext-err-${Date.now()}`, async: false };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Registers `POST /api/agents/external/callback` on the root Fastify instance
 * (outside cookie-auth protectedScope). Authenticated strictly by the scoped
 * `Authorization: Bearer <callbackToken>` issued during dispatch.
 */
export function registerExternalAgentCallbackRoute(app: FastifyInstance): void {
  app.post('/api/agents/external/callback', async (request) => {
    const auth = request.headers.authorization ?? '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    const grant = token ? verifyCallbackToken(token) : null;
    if (!grant) throw unauthorized('Invalid or expired external agent callback token');
    const body = parseBody(externalCallbackBodySchema, request.body);
    return applyExternalCallback(grant, body);
  });
}
