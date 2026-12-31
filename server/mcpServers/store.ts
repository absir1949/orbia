/**
 * Postgres store for instance-level external MCP servers (`mcp_servers`).
 * Auth headers are never returned in API summaries (only `hasAuthHeader`).
 */
import {
  MCP_SERVER_SLUG_RE,
  type CreateMcpServerBody,
  type McpServerSummary,
  type UpdateMcpServerBody,
} from '../../shared/contracts.js';
import { query, queryOne } from '../db/pool.js';
import { badRequest, conflict, notFound } from '../errors.js';

export interface McpServerRow {
  id: string;
  slug: string;
  name: string;
  url: string;
  auth_header: string | null;
  description: string;
  enabled: boolean;
  created_at: Date;
  updated_at: Date;
}

export interface StoredMcpServer extends McpServerSummary {
  authHeader: string | null;
}

function toSummary(row: McpServerRow): McpServerSummary {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    url: row.url,
    hasAuthHeader: Boolean(row.auth_header && row.auth_header.trim()),
    description: row.description,
    enabled: row.enabled,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

function toStored(row: McpServerRow): StoredMcpServer {
  return {
    ...toSummary(row),
    authHeader: row.auth_header,
  };
}

function slugify(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 28);
  return base || 'mcp';
}

export async function listMcpServers(): Promise<McpServerSummary[]> {
  const rows = await query<McpServerRow>(
    'SELECT * FROM mcp_servers ORDER BY created_at ASC, name ASC',
  );
  return rows.map(toSummary);
}

export async function listEnabledMcpServers(): Promise<StoredMcpServer[]> {
  try {
    const rows = await query<McpServerRow>(
      'SELECT * FROM mcp_servers WHERE enabled = TRUE ORDER BY created_at ASC, name ASC',
    );
    return rows.map(toStored);
  } catch (err) {
    // Table may not exist yet in isolated unit tests that skip migrations.
    const code = (err as { code?: string } | null)?.code;
    if (code === '42P01') return [];
    throw err;
  }
}

export async function getMcpServer(id: string): Promise<StoredMcpServer | null> {
  const row = await queryOne<McpServerRow>('SELECT * FROM mcp_servers WHERE id = $1', [id]);
  return row ? toStored(row) : null;
}

export async function createMcpServer(input: CreateMcpServerBody): Promise<McpServerSummary> {
  const slug = (input.slug?.trim() || slugify(input.name)).toLowerCase();
  if (!MCP_SERVER_SLUG_RE.test(slug)) {
    throw badRequest('Invalid MCP server slug');
  }
  const existing = await queryOne<{ id: string }>('SELECT id FROM mcp_servers WHERE slug = $1', [slug]);
  if (existing) {
    throw conflict(`MCP server with slug "${slug}" already exists`);
  }
  const authHeader = input.authHeader?.trim() ? input.authHeader.trim() : null;
  const row = await queryOne<McpServerRow>(
    `INSERT INTO mcp_servers (slug, name, url, auth_header, description, enabled)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING *`,
    [slug, input.name.trim(), input.url.trim(), authHeader, input.description?.trim() ?? '', input.enabled ?? true],
  );
  return toSummary(row!);
}

export async function updateMcpServer(id: string, patch: UpdateMcpServerBody): Promise<McpServerSummary> {
  const current = await getMcpServer(id);
  if (!current) throw notFound('MCP server');
  const nextName = patch.name !== undefined ? patch.name.trim() : current.name;
  const nextUrl = patch.url !== undefined ? patch.url.trim() : current.url;
  const nextAuthHeader =
    patch.authHeader === undefined
      ? current.authHeader
      : patch.authHeader && patch.authHeader.trim()
        ? patch.authHeader.trim()
        : null;
  const nextDescription = patch.description !== undefined ? patch.description.trim() : current.description;
  const nextEnabled = patch.enabled !== undefined ? patch.enabled : current.enabled;

  const row = await queryOne<McpServerRow>(
    `UPDATE mcp_servers
        SET name = $2, url = $3, auth_header = $4, description = $5, enabled = $6, updated_at = NOW()
      WHERE id = $1
      RETURNING *`,
    [id, nextName, nextUrl, nextAuthHeader, nextDescription, nextEnabled],
  );
  return toSummary(row!);
}

export async function deleteMcpServer(id: string): Promise<void> {
  const row = await queryOne<{ id: string }>('DELETE FROM mcp_servers WHERE id = $1 RETURNING id', [id]);
  if (!row) throw notFound('MCP server');
}
