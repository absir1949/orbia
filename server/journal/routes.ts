/**
 * REST routes for Daily Journals (`/api/spaces/:space/journals/*`).
 * Registered in `server/protectedRoutes.ts`. Token writes in review-mode spaces
 * are automatically handled by `refuseTokenWritesInReviewSpaces` because every
 * route starts with `/api/spaces/:space/`.
 */
import type { FastifyInstance } from 'fastify';
import {
  appendJournalBodySchema,
  createJournalNodeBodySchema,
  ensureJournalBodySchema,
  moveJournalNodeBodySchema,
  updateJournalNodeBodySchema,
} from '../../shared/contracts.js';
import { userViewer } from '../accessSql.js';
import * as session from '../auth/session.js';
import { resolveTextLanguage } from '../serverText.js';
import { parseBody, queryString } from '../validate.js';
import { appendJournalEntry, clampJournalLimit, ensureJournalPage, listJournals } from './service.js';
import {
  clampStreamLimit,
  createJournalNode,
  deleteJournalNode,
  getJournalStream,
  moveJournalNode,
  updateJournalNode,
} from './nodesService.js';

export function registerJournalRoutes(app: FastifyInstance): void {
  /** GET /api/spaces/:space/journals?before=YYYY-MM-DD&limit=10 */
  app.get('/api/spaces/:space/journals', async (request) => {
    const { space } = request.params as { space: string };
    await session.requireSpaceRole(request, space, 'viewer');
    const before = queryString(request, 'before') || undefined;
    const limit = clampJournalLimit(queryString(request, 'limit'));
    return listJournals(space, userViewer(request.authUser!), { before, limit });
  });

  /** POST /api/spaces/:space/journals/ensure — lazy-create a day's journal page. */
  app.post('/api/spaces/:space/journals/ensure', async (request) => {
    const { space } = request.params as { space: string };
    await session.requireSpaceRole(request, space, 'editor');
    session.requireWriteScope(request);
    const body = parseBody(ensureJournalBodySchema, request.body);
    const user = request.authUser!;
    return ensureJournalPage(space, body.date, user, {
      initialText: body.initialText,
      language: resolveTextLanguage(user.lang, request.headers['accept-language']),
    });
  });

  /** POST /api/spaces/:space/journals/append — append text (or under a heading) to a day's journal. */
  app.post('/api/spaces/:space/journals/append', async (request) => {
    const { space } = request.params as { space: string };
    await session.requireSpaceRole(request, space, 'editor');
    session.requireWriteScope(request);
    const body = parseBody(appendJournalBodySchema, request.body);
    const user = request.authUser!;
    return appendJournalEntry(space, user, {
      date: body.date,
      text: body.text,
      heading: body.heading,
      language: resolveTextLanguage(user.lang, request.headers['accept-language']),
    });
  });

  // -------------------------------------------------------------------------
  // Native Outliner Journal Node Tree (`/api/journal/*`, global per user)
  // -------------------------------------------------------------------------

  /** GET /api/journal/stream?from=YYYY-MM-DD&limit=14 */
  app.get('/api/journal/stream', async (request) => {
    const user = request.authUser!;
    const from = queryString(request, 'from') || undefined;
    const limit = clampStreamLimit(queryString(request, 'limit'));
    return getJournalStream(user.id, { from, limit });
  });

  /** POST /api/journal/nodes */
  app.post('/api/journal/nodes', async (request) => {
    session.requireWriteScope(request);
    const body = parseBody(createJournalNodeBodySchema, request.body);
    return createJournalNode(request.authUser!.id, body);
  });

  /** PATCH /api/journal/nodes/:id */
  app.patch('/api/journal/nodes/:id', async (request) => {
    session.requireWriteScope(request);
    const { id } = request.params as { id: string };
    const body = parseBody(updateJournalNodeBodySchema, request.body);
    return updateJournalNode(request.authUser!.id, id, body);
  });

  /** POST /api/journal/nodes/:id/move */
  app.post('/api/journal/nodes/:id/move', async (request) => {
    session.requireWriteScope(request);
    const { id } = request.params as { id: string };
    const body = parseBody(moveJournalNodeBodySchema, request.body);
    return moveJournalNode(request.authUser!.id, id, body);
  });

  /** DELETE /api/journal/nodes/:id */
  app.delete('/api/journal/nodes/:id', async (request) => {
    session.requireWriteScope(request);
    const { id } = request.params as { id: string };
    return deleteJournalNode(request.authUser!.id, id);
  });
}
