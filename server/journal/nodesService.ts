/**
 * PostgreSQL-backed Native Outliner Journal service.
 *
 * Each user owns a global daily stream of structured outline nodes
 * (`journal_nodes`) with fractional sibling ordering, folding, todo states,
 * cross-day subtree moves, and live links to Tasks (`ai_conversations`).
 */
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import type {
  CreateJournalNodeBody,
  DeskStatus,
  JournalDayStream,
  JournalNode,
  JournalStreamResponse,
  JournalTodoStatus,
  MoveJournalNodeBody,
  UpdateJournalNodeBody,
} from '../../shared/contracts.js';
import { isJournalDate, utcJournalDate } from '../../shared/journal.js';
import { query, withTransaction } from '../db/pool.js';
import { badRequest, notFound } from '../errors.js';

const POSITION_STEP = 1000;
const MIN_POSITION_GAP = 1e-6;
const DEFAULT_STREAM_LIMIT = 14;
const MAX_STREAM_LIMIT = 60;

interface JournalNodeRow {
  id: string;
  date: string;
  parent_id: string | null;
  position: number;
  content: string;
  todo_status: JournalTodoStatus;
  collapsed: boolean;
  task_id: string | null;
  task_title: string | null;
  task_desk_status: DeskStatus | null;
  task_space_slug: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

const NODE_SELECT = `
  SELECT
    j.id,
    j.date,
    j.parent_id,
    j.position,
    j.content,
    j.todo_status,
    j.collapsed,
    j.task_id,
    c.title AS task_title,
    c.desk_status AS task_desk_status,
    c.space_slug AS task_space_slug,
    j.created_at,
    j.updated_at
  FROM journal_nodes j
  LEFT JOIN ai_conversations c
    ON c.id = j.task_id AND c.user_id = j.user_id
`;

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : String(value);
}

function rowToNode(row: JournalNodeRow): JournalNode {
  return {
    id: row.id,
    date: row.date,
    parentId: row.parent_id,
    position: Number(row.position),
    content: row.content,
    todoStatus: row.todo_status ?? null,
    collapsed: Boolean(row.collapsed),
    taskId: row.task_id,
    linkedTask:
      row.task_id && row.task_desk_status
        ? {
            conversationId: row.task_id,
            title: row.task_title || 'Untitled task',
            deskStatus: row.task_desk_status,
            spaceSlug: row.task_space_slug,
          }
        : null,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

export function clampStreamLimit(raw: string | undefined): number {
  if (!raw) return DEFAULT_STREAM_LIMIT;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 1) return DEFAULT_STREAM_LIMIT;
  return Math.min(n, MAX_STREAM_LIMIT);
}

/** Computes a fractional position among siblings, re-spacing them if the gap gets too small. */
async function computeSiblingPosition(
  client: PoolClient,
  userId: string,
  date: string,
  parentId: string | null,
  options: { afterNodeId?: string | null; beforeNodeId?: string | null; excludeId?: string },
): Promise<number> {
  const { rows } = await client.query<{ id: string; position: number }>(
    `SELECT id, position
     FROM journal_nodes
     WHERE user_id = $1
       AND date = $2
       AND parent_id IS NOT DISTINCT FROM $3
       ${options.excludeId ? 'AND id <> $4' : ''}
     ORDER BY position ASC, created_at ASC`,
    options.excludeId ? [userId, date, parentId, options.excludeId] : [userId, date, parentId],
  );

  if (rows.length === 0) return POSITION_STEP;

  const respace = async (): Promise<Array<{ id: string; position: number }>> => {
    const next: Array<{ id: string; position: number }> = [];
    for (let i = 0; i < rows.length; i++) {
      const pos = (i + 1) * POSITION_STEP;
      await client.query(`UPDATE journal_nodes SET position = $1 WHERE id = $2`, [pos, rows[i].id]);
      next.push({ id: rows[i].id, position: pos });
    }
    return next;
  };

  let siblings = rows.map((r) => ({ id: r.id, position: Number(r.position) }));

  if (options.afterNodeId) {
    let idx = siblings.findIndex((s) => s.id === options.afterNodeId);
    if (idx !== -1) {
      if (idx === siblings.length - 1) return siblings[idx].position + POSITION_STEP;
      if (siblings[idx + 1].position - siblings[idx].position < MIN_POSITION_GAP) {
        siblings = await respace();
        idx = siblings.findIndex((s) => s.id === options.afterNodeId);
      }
      return (siblings[idx].position + siblings[idx + 1].position) / 2;
    }
  }

  if (options.beforeNodeId) {
    let idx = siblings.findIndex((s) => s.id === options.beforeNodeId);
    if (idx !== -1) {
      if (idx === 0) return siblings[0].position - POSITION_STEP;
      if (siblings[idx].position - siblings[idx - 1].position < MIN_POSITION_GAP) {
        siblings = await respace();
        idx = siblings.findIndex((s) => s.id === options.beforeNodeId);
      }
      return (siblings[idx - 1].position + siblings[idx].position) / 2;
    }
  }

  return siblings[siblings.length - 1].position + POSITION_STEP;
}

async function fetchHydratedNode(client: PoolClient, userId: string, id: string): Promise<JournalNode> {
  const { rows } = await client.query<JournalNodeRow>(
    `${NODE_SELECT} WHERE j.id = $1 AND j.user_id = $2`,
    [id, userId],
  );
  if (rows.length === 0) throw notFound('Journal node not found');
  return rowToNode(rows[0]);
}

/**
 * Returns the continuous daily stream starting at `from` (default: today) and
 * walking backwards through up to `limit` non-empty dates, plus all dates with
 * content for the calendar indicator dots.
 */
export async function getJournalStream(
  userId: string,
  options: { from?: string; limit?: number } = {},
): Promise<JournalStreamResponse> {
  const from = options.from && isJournalDate(options.from) ? options.from : utcJournalDate();
  const limit = Math.max(1, Math.min(options.limit ?? DEFAULT_STREAM_LIMIT, MAX_STREAM_LIMIT));

  // All dates with meaningful content (for calendar dots).
  const datesRows = await query<{ date: string }>(
    `SELECT DISTINCT date
     FROM journal_nodes
     WHERE user_id = $1
       AND (btrim(content) <> '' OR task_id IS NOT NULL OR todo_status IS NOT NULL)
     ORDER BY date DESC`,
    [userId],
  );
  const allDates = datesRows.map((r) => r.date);

  // Pick up to `limit` dates <= `from` that have content, always anchoring `from` at top.
  const pastDates = allDates.filter((d) => d < from).slice(0, Math.max(0, limit - 1));
  const streamDates = [from, ...pastDates];

  const nodesRows = await query<JournalNodeRow>(
    `${NODE_SELECT}
     WHERE j.user_id = $1 AND j.date = ANY($2::text[])
     ORDER BY j.date DESC, j.position ASC, j.created_at ASC`,
    [userId, streamDates],
  );

  const byDate = new Map<string, JournalNode[]>();
  for (const d of streamDates) byDate.set(d, []);
  for (const row of nodesRows) {
    const list = byDate.get(row.date);
    if (list) list.push(rowToNode(row));
  }

  const days: JournalDayStream[] = streamDates.map((date) => ({
    date,
    nodes: byDate.get(date) ?? [],
  }));

  return { dates: allDates, days };
}

/** Creates a new journal outline node at the requested position. */
export async function createJournalNode(userId: string, body: CreateJournalNodeBody): Promise<JournalNode> {
  if (!isJournalDate(body.date)) throw badRequest('date must be a valid YYYY-MM-DD date');
  const id = body.id ?? randomUUID();
  const parentId = body.parentId ?? null;

  return withTransaction(async (client) => {
    if (parentId) {
      const parentCheck = await client.query<{ date: string }>(
        `SELECT date FROM journal_nodes WHERE id = $1 AND user_id = $2`,
        [parentId, userId],
      );
      if (parentCheck.rows.length === 0) throw notFound('Parent journal node not found');
      if (parentCheck.rows[0].date !== body.date) {
        throw badRequest('Parent node belongs to a different date');
      }
    }

    const position = await computeSiblingPosition(client, userId, body.date, parentId, {
      afterNodeId: body.afterNodeId,
      beforeNodeId: body.beforeNodeId,
    });

    await client.query(
      `INSERT INTO journal_nodes (id, user_id, date, parent_id, position, content, todo_status)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [id, userId, body.date, parentId, position, body.content ?? '', body.todoStatus ?? null],
    );

    return fetchHydratedNode(client, userId, id);
  });
}

/** Updates mutable fields on an existing journal node. */
export async function updateJournalNode(
  userId: string,
  id: string,
  body: UpdateJournalNodeBody,
): Promise<JournalNode> {
  const sets: string[] = [];
  const params: unknown[] = [];

  if (body.content !== undefined) {
    params.push(body.content);
    sets.push(`content = $${params.length}`);
  }
  if (body.todoStatus !== undefined) {
    params.push(body.todoStatus);
    sets.push(`todo_status = $${params.length}`);
  }
  if (body.collapsed !== undefined) {
    params.push(body.collapsed);
    sets.push(`collapsed = $${params.length}`);
  }
  if (body.taskId !== undefined) {
    params.push(body.taskId);
    sets.push(`task_id = $${params.length}`);
  }

  return withTransaction(async (client) => {
    if (sets.length > 0) {
      params.push(id, userId);
      const res = await client.query(
        `UPDATE journal_nodes
         SET ${sets.join(', ')}, updated_at = now()
         WHERE id = $${params.length - 1} AND user_id = $${params.length}`,
        params,
      );
      if (res.rowCount === 0) throw notFound('Journal node not found');
    }
    return fetchHydratedNode(client, userId, id);
  });
}

/** Moves a node (and its entire subtree) to a new parent, position, and/or date. */
export async function moveJournalNode(
  userId: string,
  id: string,
  body: MoveJournalNodeBody,
): Promise<JournalNode> {
  if (!isJournalDate(body.date)) throw badRequest('date must be a valid YYYY-MM-DD date');
  const targetParentId = body.parentId ?? null;
  if (targetParentId === id) throw badRequest('Cannot move a node inside itself');

  return withTransaction(async (client) => {
    const existing = await client.query<{ id: string; date: string }>(
      `SELECT id, date FROM journal_nodes WHERE id = $1 AND user_id = $2`,
      [id, userId],
    );
    if (existing.rows.length === 0) throw notFound('Journal node not found');

    if (targetParentId) {
      const parentCheck = await client.query<{ date: string }>(
        `SELECT date FROM journal_nodes WHERE id = $1 AND user_id = $2`,
        [targetParentId, userId],
      );
      if (parentCheck.rows.length === 0) throw notFound('Target parent node not found');
      if (parentCheck.rows[0].date !== body.date) {
        throw badRequest('Target parent node belongs to a different date');
      }

      // Cycle guard: reject if targetParentId is a descendant of `id`.
      const cycle = await client.query<{ id: string }>(
        `WITH RECURSIVE sub AS (
           SELECT id FROM journal_nodes WHERE parent_id = $1 AND user_id = $2
           UNION ALL
           SELECT j.id FROM journal_nodes j JOIN sub s ON j.parent_id = s.id WHERE j.user_id = $2
         )
         SELECT id FROM sub WHERE id = $3 LIMIT 1`,
        [id, userId, targetParentId],
      );
      if (cycle.rows.length > 0) throw badRequest('Cannot move a node into its own descendant');
    }

    const position = await computeSiblingPosition(client, userId, body.date, targetParentId, {
      afterNodeId: body.afterNodeId,
      beforeNodeId: body.beforeNodeId,
      excludeId: id,
    });

    await client.query(
      `UPDATE journal_nodes
       SET date = $1, parent_id = $2, position = $3, updated_at = now()
       WHERE id = $4 AND user_id = $5`,
      [body.date, targetParentId, position, id, userId],
    );

    // If moving across days, keep all descendants on the same date as the moved root.
    if (existing.rows[0].date !== body.date) {
      await client.query(
        `WITH RECURSIVE sub AS (
           SELECT id FROM journal_nodes WHERE parent_id = $1 AND user_id = $2
           UNION ALL
           SELECT j.id FROM journal_nodes j JOIN sub s ON j.parent_id = s.id WHERE j.user_id = $2
         )
         UPDATE journal_nodes
         SET date = $3, updated_at = now()
         WHERE id IN (SELECT id FROM sub)`,
        [id, userId, body.date],
      );
    }

    return fetchHydratedNode(client, userId, id);
  });
}

/** Deletes a node and cascades its descendants. */
export async function deleteJournalNode(userId: string, id: string): Promise<{ deleted: true }> {
  const rows = await query<{ id: string }>(
    `DELETE FROM journal_nodes WHERE id = $1 AND user_id = $2 RETURNING id`,
    [id, userId],
  );
  if (rows.length === 0) throw notFound('Journal node not found');
  return { deleted: true };
}
