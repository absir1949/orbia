/**
 * Instance-admin API for external MCP servers (`/api/admin/mcp-servers*`,
 * cookie-session only) plus a read endpoint for the signed-in user's Team
 * Skills (`/api/skills`).
 */
import type { FastifyInstance } from 'fastify';
import {
  createMcpServerBodySchema,
  testMcpServerBodySchema,
  updateMcpServerBodySchema,
  type McpServersListResponse,
  type TeamSkillsListResponse,
} from '../../shared/contracts.js';
import * as session from '../auth/session.js';
import { assertNotDemo } from '../demo.js';
import { badRequest, notFound } from '../errors.js';
import { parseBody } from '../validate.js';
import { EndpointGuardError, validateBaseUrl } from '../assistant/endpointGuard.js';
import { listTeamSkills } from '../mcpSkills.js';
import * as store from './store.js';
import { testExternalMcpServer } from './client.js';

function validateMcpUrlForAdmin(raw: string): string {
  try {
    return validateBaseUrl(raw, 'instance');
  } catch (err) {
    if (err instanceof EndpointGuardError) throw badRequest(err.message);
    throw err;
  }
}

export function registerMcpServerRoutes(app: FastifyInstance): void {
  // Team skills (wiki pages tagged `skill` readable by the signed-in user).
  app.get('/api/skills', async (request) => {
    session.requireCookieAuth(request);
    const skills = await listTeamSkills(request.authUser!);
    return { items: skills } satisfies TeamSkillsListResponse;
  });

  app.get('/api/admin/mcp-servers', async (request) => {
    session.requireCookieAuth(request);
    session.requireInstanceAdmin(request);
    const items = await store.listMcpServers();
    return { items } satisfies McpServersListResponse;
  });

  app.post('/api/admin/mcp-servers', async (request, reply) => {
    assertNotDemo('Adding an MCP server');
    session.requireCookieAuth(request);
    session.requireInstanceAdmin(request);
    const body = parseBody(createMcpServerBodySchema, request.body);
    const url = validateMcpUrlForAdmin(body.url);
    const created = await store.createMcpServer({ ...body, url });
    reply.status(201);
    return created;
  });

  app.patch('/api/admin/mcp-servers/:id', async (request) => {
    assertNotDemo('Updating an MCP server');
    session.requireCookieAuth(request);
    session.requireInstanceAdmin(request);
    const { id } = request.params as { id: string };
    const body = parseBody(updateMcpServerBodySchema, request.body);
    const url = body.url !== undefined ? validateMcpUrlForAdmin(body.url) : undefined;
    return store.updateMcpServer(id, { ...body, ...(url !== undefined ? { url } : {}) });
  });

  app.delete('/api/admin/mcp-servers/:id', async (request, reply) => {
    assertNotDemo('Deleting an MCP server');
    session.requireCookieAuth(request);
    session.requireInstanceAdmin(request);
    const { id } = request.params as { id: string };
    await store.deleteMcpServer(id);
    reply.status(204);
  });

  app.post('/api/admin/mcp-servers/test', async (request) => {
    session.requireCookieAuth(request);
    session.requireInstanceAdmin(request);
    const body = parseBody(testMcpServerBodySchema, request.body);
    const url = validateMcpUrlForAdmin(body.url);
    return testExternalMcpServer(url, body.authHeader);
  });

  app.post('/api/admin/mcp-servers/:id/test', async (request) => {
    session.requireCookieAuth(request);
    session.requireInstanceAdmin(request);
    const { id } = request.params as { id: string };
    const server = await store.getMcpServer(id);
    if (!server) throw notFound('MCP server');
    return testExternalMcpServer(server.url, server.authHeader);
  });
}
