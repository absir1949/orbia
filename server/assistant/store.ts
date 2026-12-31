/**
 * AI assistant (Cursor SDK) — DB access for db/migrations/022_ai_assistant.sql:
 * user_assistant_settings (one row per user: encrypted Cursor API key + model
 * preference), ai_conversations, ai_messages. Same encryption pattern as
 * userConfluenceCredentials.ts/userGitCredentials.ts — encryptSecret/
 * decryptSecret keyed by ORBIA_SECRET (server/secretCrypto.ts) — and the
 * decrypted key is returned ONLY by getDecryptedCursorKey, never by the
 * settings-row readers below, mirroring those two modules' own split between
 * "info for an HTTP response" and "server-side only, feeds an outbound call".
 */
import { randomUUID } from 'node:crypto';
import { query, queryOne, withTransaction } from '../db/pool.js';
import type { PoolClient } from 'pg';
import type {
  ActionGate,
  ActionGateButton,
  DeliveryLink,
  DeskStatus,
  WorkThreadKind,
} from '../../shared/contracts.js';
import { deliveryLinkSchema } from '../../shared/contracts.js';
import { mergeDeliveryLinks } from './deliveryLinks.js';
import { decryptSecret, encryptSecret, hasSecretConfigured } from '../secretCrypto.js';
import { normalizeAssistantModelPreference } from './models.js';
import { notifyActionGateCreated } from '../agents/notify.js';

export interface AssistantSettingsRow {
  userId: string;
  cursorKeyName: string | null;
  cursorEmail: string | null;
  modelId: string;
  hasKey: boolean;
}

interface RawSettingsRow {
  user_id: string;
  cursor_key_enc: Buffer | null;
  cursor_key_name: string | null;
  cursor_email: string | null;
  model_id: string;
}

function toSettingsRow(row: RawSettingsRow): AssistantSettingsRow {
  return {
    userId: row.user_id,
    cursorKeyName: row.cursor_key_name,
    cursorEmail: row.cursor_email,
    modelId: row.model_id,
    hasKey: row.cursor_key_enc !== null,
  };
}

/** Never returns the key itself — see module doc comment. Returns a default row (no key, model 'auto') for a user who has never touched assistant settings, without writing anything. */
export async function getSettings(userId: string): Promise<AssistantSettingsRow> {
  const row = await queryOne<RawSettingsRow>('SELECT * FROM user_assistant_settings WHERE user_id = $1', [userId]);
  if (!row) return { userId, cursorKeyName: null, cursorEmail: null, modelId: 'auto', hasKey: false };
  return toSettingsRow(row);
}

/** Server-side only — feeds cursorRuntime.ts's outbound Cursor SDK calls. Never wired to an HTTP response. */
export async function getDecryptedCursorKey(userId: string): Promise<string | null> {
  const row = await queryOne<{ cursor_key_enc: Buffer | null }>('SELECT cursor_key_enc FROM user_assistant_settings WHERE user_id = $1', [userId]);
  if (!row?.cursor_key_enc) return null;
  return decryptSecret(row.cursor_key_enc);
}

/** Throws (via secretCrypto.ts's own key derivation) if ORBIA_SECRET is not set — callers check hasSecretConfigured() first for a clean 409 instead of a raw throw. */
export async function saveCursorKey(userId: string, apiKey: string, keyName: string, email: string | null): Promise<void> {
  if (!hasSecretConfigured()) throw new Error('ORBIA_SECRET is not set — cannot encrypt/decrypt saved Cursor API keys.');
  const enc = encryptSecret(apiKey);
  await query(
    `INSERT INTO user_assistant_settings (user_id, cursor_key_enc, cursor_key_name, cursor_email, model_id)
     VALUES ($1, $2, $3, $4, 'auto')
     ON CONFLICT (user_id) DO UPDATE SET cursor_key_enc = EXCLUDED.cursor_key_enc, cursor_key_name = EXCLUDED.cursor_key_name, cursor_email = EXCLUDED.cursor_email, updated_at = now()`,
    [userId, enc, keyName, email],
  );
}

export async function deleteCursorKey(userId: string): Promise<void> {
  await query(
    `UPDATE user_assistant_settings SET cursor_key_enc = NULL, cursor_key_name = NULL, cursor_email = NULL, updated_at = now() WHERE user_id = $1`,
    [userId],
  );
}

/** A user who has never touched assistant settings gets the operator-configured CURSOR_AGENT_MODEL (default 'auto') rather than a hardcoded 'auto' — see .env.example. */
export async function getModel(userId: string): Promise<string> {
  const row = await queryOne<{ model_id: string }>('SELECT model_id FROM user_assistant_settings WHERE user_id = $1', [userId]);
  return normalizeAssistantModelPreference(row?.model_id ?? process.env.CURSOR_AGENT_MODEL ?? 'auto');
}

export async function saveModel(userId: string, model: string): Promise<void> {
  const normalized = normalizeAssistantModelPreference(model);
  await query(
    `INSERT INTO user_assistant_settings (user_id, model_id) VALUES ($1, $2)
     ON CONFLICT (user_id) DO UPDATE SET model_id = EXCLUDED.model_id, updated_at = now()`,
    [userId, normalized],
  );
}

// ---------------------------------------------------------------------------
// Conversations / messages
// ---------------------------------------------------------------------------

export interface AssistantConversationRow {
  id: string;
  userId: string;
  title: string | null;
  cursorAgentId: string;
  model: string;
  spaceSlug: string | null;
  kind: WorkThreadKind;
  deskStatus: DeskStatus;
  linkedPageIds: string[];
  deliveryLinks: DeliveryLink[];
  createdAt: Date;
  updatedAt: Date;
}

interface RawConversationRow {
  id: string;
  user_id: string;
  title: string | null;
  cursor_agent_id: string;
  model: string;
  space_slug?: string | null;
  kind?: string | null;
  desk_status?: string | null;
  linked_page_ids?: string[] | null;
  delivery_links?: unknown;
  created_at: Date;
  updated_at: Date;
}

function normalizeKind(raw: string | null | undefined): WorkThreadKind {
  if (raw === 'session' || raw === 'steward') return raw;
  return 'discussion';
}

function normalizeDeskStatus(raw: string | null | undefined): DeskStatus {
  if (raw === 'inbox' || raw === 'to_review' || raw === 'running' || raw === 'waiting' || raw === 'done') return raw;
  return 'needs_you';
}

function normalizeDeliveryLinks(raw: unknown): DeliveryLink[] {
  if (!Array.isArray(raw)) return [];
  const out: DeliveryLink[] = [];
  for (const item of raw) {
    const parsed = deliveryLinkSchema.safeParse(item);
    if (parsed.success) out.push(parsed.data);
  }
  return out;
}

function toConversationRow(row: RawConversationRow): AssistantConversationRow {
  return {
    id: row.id,
    userId: row.user_id,
    title: row.title,
    cursorAgentId: row.cursor_agent_id,
    model: row.model,
    spaceSlug: row.space_slug ?? null,
    kind: normalizeKind(row.kind),
    deskStatus: normalizeDeskStatus(row.desk_status),
    linkedPageIds: Array.isArray(row.linked_page_ids) ? row.linked_page_ids : [],
    deliveryLinks: normalizeDeliveryLinks(row.delivery_links),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function insertConversation(input: {
  userId: string;
  title: string | null;
  cursorAgentId: string;
  model: string;
  spaceSlug?: string | null;
  kind?: WorkThreadKind;
  deskStatus?: DeskStatus;
  linkedPageIds?: string[];
  deliveryLinks?: DeliveryLink[];
}): Promise<AssistantConversationRow> {
  const row = await queryOne<RawConversationRow>(
    `INSERT INTO ai_conversations (id, user_id, title, cursor_agent_id, model, space_slug, kind, desk_status, linked_page_ids, delivery_links)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb) RETURNING *`,
    [
      randomUUID(),
      input.userId,
      input.title,
      input.cursorAgentId,
      input.model,
      input.spaceSlug ?? null,
      input.kind ?? 'discussion',
      input.deskStatus ?? 'needs_you',
      input.linkedPageIds ?? [],
      JSON.stringify(input.deliveryLinks ?? []),
    ],
  );
  return toConversationRow(row!);
}

/**
 * Public sites: a conversation of an anonymous visitor — owned by the public
 * visitor system user, bound to ONE published space, and reachable only with
 * the guest token whose sha256 is stored here (the token itself is never stored).
 */
export async function insertPublicConversation(input: {
  userId: string;
  space: string;
  guestTokenHash: string;
  title: string | null;
  cursorAgentId: string;
  model: string;
}): Promise<AssistantConversationRow> {
  const row = await queryOne<RawConversationRow>(
    `INSERT INTO ai_conversations (id, user_id, title, cursor_agent_id, model, public_space, guest_token_hash)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
    [randomUUID(), input.userId, input.title, input.cursorAgentId, input.model, input.space, input.guestTokenHash],
  );
  return toConversationRow(row!);
}

/** A public conversation of `space` owned by `userId` (the public visitor), with its stored guest-token hash — the caller compares the token. */
export async function findPublicConversation(
  id: string,
  userId: string,
  space: string,
): Promise<{ conversation: AssistantConversationRow; guestTokenHash: string } | null> {
  const row = await queryOne<RawConversationRow & { guest_token_hash: string | null }>(
    'SELECT * FROM ai_conversations WHERE id = $1 AND user_id = $2 AND public_space = $3 AND guest_token_hash IS NOT NULL',
    [id, userId, space],
  );
  return row ? { conversation: toConversationRow(row), guestTokenHash: row.guest_token_hash! } : null;
}

export async function findConversation(id: string, userId: string): Promise<AssistantConversationRow | null> {
  const row = await queryOne<RawConversationRow>('SELECT * FROM ai_conversations WHERE id = $1 AND user_id = $2', [id, userId]);
  return row ? toConversationRow(row) : null;
}

export async function findLatestConversation(userId: string): Promise<AssistantConversationRow | null> {
  const row = await queryOne<RawConversationRow>('SELECT * FROM ai_conversations WHERE user_id = $1 ORDER BY updated_at DESC LIMIT 1', [userId]);
  return row ? toConversationRow(row) : null;
}

/** The user's single continuous Orbia Steward conversation (`kind = 'steward'`), kept separate from Desk Discussions. */
export async function findStewardConversation(userId: string): Promise<AssistantConversationRow | null> {
  const row = await queryOne<RawConversationRow>(
    `SELECT * FROM ai_conversations WHERE user_id = $1 AND kind = 'steward' ORDER BY updated_at DESC LIMIT 1`,
    [userId],
  );
  return row ? toConversationRow(row) : null;
}

/** Most recent 50 first, per the round's contract (AssistantConversationsResponse doc comment in shared/contracts.ts). Excludes steward streams from Desk listings. */
export async function listConversations(
  userId: string,
  limit = 50,
  options?: { spaceSlug?: string; pageId?: string },
): Promise<AssistantConversationRow[]> {
  const capped = Math.max(1, Math.min(limit, 100));
  const where = ['user_id = $1', `kind != 'steward'`];
  const params: unknown[] = [userId];
  let idx = 2;
  if (options?.spaceSlug) {
    where.push(`space_slug = $${idx++}`);
    params.push(options.spaceSlug);
  }
  if (options?.pageId) {
    where.push(`$${idx++} = ANY(linked_page_ids)`);
    params.push(options.pageId);
  }
  params.push(capped);
  const rows = await query<RawConversationRow>(
    `SELECT * FROM ai_conversations WHERE ${where.join(' AND ')} ORDER BY updated_at DESC LIMIT $${idx}`,
    params,
  );
  return rows.map(toConversationRow);
}

export async function updateConversation(
  id: string,
  userId: string,
  patch: { title?: string; deskStatus?: DeskStatus; linkedPageIds?: string[]; deliveryLinks?: DeliveryLink[] },
): Promise<AssistantConversationRow | null> {
  const sets: string[] = [];
  const params: unknown[] = [id, userId];
  let idx = 3;
  if (patch.title !== undefined) {
    sets.push(`title = $${idx++}`);
    params.push(patch.title);
  }
  if (patch.deskStatus !== undefined) {
    sets.push(`desk_status = $${idx++}`);
    params.push(patch.deskStatus);
  }
  if (patch.linkedPageIds !== undefined) {
    sets.push(`linked_page_ids = $${idx++}`);
    params.push([...new Set(patch.linkedPageIds)]);
  }
  if (patch.deliveryLinks !== undefined) {
    sets.push(`delivery_links = $${idx++}::jsonb`);
    params.push(JSON.stringify(patch.deliveryLinks.slice(0, 30)));
  }
  if (sets.length === 0) return findConversation(id, userId);
  sets.push('updated_at = now()');
  const row = await queryOne<RawConversationRow>(
    `UPDATE ai_conversations SET ${sets.join(', ')} WHERE id = $1 AND user_id = $2 RETURNING *`,
    params,
  );
  return row ? toConversationRow(row) : null;
}

export async function mergeConversationDeliveryLinks(
  id: string,
  incoming: DeliveryLink[],
  transform?: (links: DeliveryLink[]) => DeliveryLink[],
): Promise<{ previous: DeliveryLink[]; merged: DeliveryLink[] }> {
  const current = await queryOne<RawConversationRow>('SELECT delivery_links FROM ai_conversations WHERE id = $1', [id]);
  const previous = current ? normalizeDeliveryLinks(current.delivery_links) : [];
  let merged = mergeDeliveryLinks(previous, incoming);
  if (transform) merged = transform(merged);
  if (current) {
    await query('UPDATE ai_conversations SET delivery_links = $2::jsonb, updated_at = now() WHERE id = $1', [
      id,
      JSON.stringify(merged),
    ]);
  }
  return { previous, merged };
}

export async function setConversationDeskStatus(id: string, deskStatus: DeskStatus): Promise<void> {
  await query('UPDATE ai_conversations SET desk_status = $2, updated_at = now() WHERE id = $1', [id, deskStatus]);
}

export async function mergeConversationContext(
  id: string,
  options: { spaceSlug?: string | null; linkedPageIds?: string[] },
): Promise<void> {
  const current = await queryOne<RawConversationRow>('SELECT * FROM ai_conversations WHERE id = $1', [id]);
  if (!current) return;
  const nextSpace = current.space_slug ?? options.spaceSlug ?? null;
  const existing = Array.isArray(current.linked_page_ids) ? current.linked_page_ids : [];
  const incoming = options.linkedPageIds ?? [];
  const merged = [...new Set([...existing, ...incoming])].slice(0, 50);
  if (nextSpace === (current.space_slug ?? null) && merged.length === existing.length) return;
  await query(
    'UPDATE ai_conversations SET space_slug = $2, linked_page_ids = $3, updated_at = now() WHERE id = $1',
    [id, nextSpace, merged],
  );
}

export async function touchConversation(id: string, client?: PoolClient): Promise<void> {
  const runner = client ? (text: string, params: unknown[]) => client.query(text, params) : query;
  await runner('UPDATE ai_conversations SET updated_at = now() WHERE id = $1', [id]);
}

export interface AssistantMessageRow {
  id: string;
  conversationId: string;
  role: 'user' | 'assistant';
  content: string;
  speakerAgentId: string | null;
  createdAt: Date;
}

interface RawMessageRow {
  id: string;
  conversation_id: string;
  role: 'user' | 'assistant';
  content: string;
  speaker_agent_id?: string | null;
  created_at: Date;
}

function toMessageRow(row: RawMessageRow): AssistantMessageRow {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    role: row.role,
    content: row.content,
    speakerAgentId: row.speaker_agent_id ?? null,
    createdAt: row.created_at,
  };
}

/** Inserts a message. With `client` it joins the caller's transaction (the caller owns BEGIN/COMMIT); without, it is its own transaction. */
export async function insertMessage(
  conversationId: string,
  role: 'user' | 'assistant',
  content: string,
  speakerAgentId?: string | null,
  client?: PoolClient,
): Promise<AssistantMessageRow> {
  const write = async (c: PoolClient): Promise<AssistantMessageRow> => {
    const row = await c.query<RawMessageRow>(
      'INSERT INTO ai_messages (id, conversation_id, role, content, speaker_agent_id) VALUES ($1, $2, $3, $4, $5) RETURNING *',
      [randomUUID(), conversationId, role, content, speakerAgentId ?? null],
    );
    await touchConversation(conversationId, c);
    return toMessageRow(row.rows[0]!);
  };
  return client ? write(client) : withTransaction(write);
}

export async function listMessages(conversationId: string, limit = 80): Promise<AssistantMessageRow[]> {
  const rows = await query<RawMessageRow>(
    'SELECT * FROM ai_messages WHERE conversation_id = $1 ORDER BY created_at ASC LIMIT $2',
    [conversationId, Math.max(1, Math.min(limit, 200))],
  );
  return rows.map(toMessageRow);
}

/** The newest `limit` messages of a conversation, oldest first (listMessages keeps the oldest ones when it hits its limit). */
export async function listRecentMessages(conversationId: string, limit: number): Promise<AssistantMessageRow[]> {
  const rows = await query<RawMessageRow>(
    'SELECT * FROM ai_messages WHERE conversation_id = $1 ORDER BY created_at DESC LIMIT $2',
    [conversationId, Math.max(1, Math.min(limit, 200))],
  );
  return rows.map(toMessageRow).reverse();
}

/** runs.ts's loadTerminalFromDb: rebuilds the `complete` event for a run whose in-memory buffer is gone (evicted or lost to a restart) but whose ai_runs row still points at a saved message. */
export async function findMessageById(id: string): Promise<AssistantMessageRow | null> {
  const row = await queryOne<RawMessageRow>('SELECT * FROM ai_messages WHERE id = $1', [id]);
  return row ? toMessageRow(row) : null;
}

/** Recent conversations owned by `userId` where `agentId` spoke (for the Agent workbench Activity tab). */
export async function listAgentRecentSessions(
  userId: string,
  agentId: string,
  includeDefault: boolean,
  limit = 15,
): Promise<AssistantConversationRow[]> {
  const capped = Math.max(1, Math.min(limit, 50));
  const predicate = includeDefault
    ? `(m.speaker_agent_id = $2 OR (m.role = 'assistant' AND m.speaker_agent_id IS NULL))`
    : `m.speaker_agent_id = $2`;
  const rows = await query<RawConversationRow>(
    `SELECT c.*
     FROM ai_conversations c
     WHERE c.user_id = $1
       AND EXISTS (
         SELECT 1 FROM ai_messages m
         WHERE m.conversation_id = c.id AND ${predicate}
       )
     ORDER BY c.updated_at DESC
     LIMIT $3`,
    [userId, agentId, capped],
  );
  return rows.map(toConversationRow);
}

interface RawActionGateRow {
  id: string;
  conversation_id: string;
  user_id: string;
  agent_id: string | null;
  title: string;
  summary: string;
  page_id: string | null;
  actions: ActionGateButton[] | null;
  status: string;
  chosen_action_id: string | null;
  resolution_note: string | null;
  webhook_result: string | null;
  created_at: Date;
  resolved_at: Date | null;
}

function toActionGate(row: RawActionGateRow): ActionGate {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    agentId: row.agent_id,
    title: row.title,
    summary: row.summary ?? '',
    pageId: row.page_id,
    actions: Array.isArray(row.actions) ? row.actions : [],
    status: row.status === 'resolved' ? 'resolved' : 'pending',
    chosenActionId: row.chosen_action_id,
    resolutionNote: row.resolution_note,
    webhookResult: row.webhook_result,
    createdAt: row.created_at.toISOString(),
    resolvedAt: row.resolved_at ? row.resolved_at.toISOString() : null,
  };
}

export async function insertActionGate(input: {
  conversationId: string;
  userId: string;
  agentId?: string | null;
  title: string;
  summary?: string;
  pageId?: string | null;
  actions: ActionGateButton[];
}): Promise<ActionGate> {
  const row = await queryOne<RawActionGateRow>(
    `INSERT INTO ai_action_gates (id, conversation_id, user_id, agent_id, title, summary, page_id, actions)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb) RETURNING *`,
    [
      randomUUID(),
      input.conversationId,
      input.userId,
      input.agentId ?? null,
      input.title,
      input.summary ?? '',
      input.pageId ?? null,
      JSON.stringify(input.actions),
    ],
  );
  const gate = toActionGate(row!);
  void notifyActionGateCreated(gate);
  return gate;
}

export async function listActionGates(conversationId: string): Promise<ActionGate[]> {
  const rows = await query<RawActionGateRow>(
    'SELECT * FROM ai_action_gates WHERE conversation_id = $1 ORDER BY created_at ASC',
    [conversationId],
  );
  return rows.map(toActionGate);
}

/** Returns the latest pending ActionGate per conversation id for the given user (for Desk cards). */
export async function listPendingActionGatesByConversation(
  userId: string,
  conversationIds: readonly string[],
): Promise<Map<string, ActionGate>> {
  const map = new Map<string, ActionGate>();
  if (conversationIds.length === 0) return map;
  const rows = await query<RawActionGateRow>(
    `SELECT * FROM ai_action_gates
     WHERE user_id = $1 AND status = 'pending' AND conversation_id = ANY($2::uuid[])
     ORDER BY created_at DESC`,
    [userId, [...conversationIds]],
  );
  for (const row of rows) {
    if (!map.has(row.conversation_id)) {
      map.set(row.conversation_id, toActionGate(row));
    }
  }
  return map;
}

export async function findActionGate(id: string, userId: string): Promise<ActionGate | null> {
  const row = await queryOne<RawActionGateRow>(
    'SELECT * FROM ai_action_gates WHERE id = $1 AND user_id = $2',
    [id, userId],
  );
  return row ? toActionGate(row) : null;
}

export async function resolveActionGate(
  id: string,
  userId: string,
  input: { chosenActionId: string; resolutionNote?: string | null; webhookResult?: string | null },
): Promise<ActionGate | null> {
  const row = await queryOne<RawActionGateRow>(
    `UPDATE ai_action_gates
     SET status = 'resolved', chosen_action_id = $3, resolution_note = $4, webhook_result = $5, resolved_at = now()
     WHERE id = $1 AND user_id = $2
     RETURNING *`,
    [id, userId, input.chosenActionId, input.resolutionNote ?? null, input.webhookResult ?? null],
  );
  return row ? toActionGate(row) : null;
}
