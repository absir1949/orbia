/**
 * Streamable HTTP MCP client helper for connecting Orbia's assistant to
 * external MCP servers configured by an instance administrator.
 */
import type { SDKCustomTool, SDKJsonValue } from '@cursor/sdk';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { McpDiscoveredTool, McpServerTestResult } from '../../shared/contracts.js';
import { issueCallbackToken } from '../agents/externalRuntime.js';
import { extractDeliveryLinksFromMcpOutput } from '../assistant/deliveryLinks.js';
import * as assistantStore from '../assistant/store.js';
import type { StoredMcpServer } from './store.js';

const CONNECT_TIMEOUT_MS = 4_000;
const MAX_EXTERNAL_TOOL_CHARS = 120_000;

/** Tracks assistant runIds that scheduled an async MCP callback so finishDone keeps the Task in `running`. */
const pendingAsyncCallbackRuns = new Set<string>();

export function consumeAsyncCallbackPending(runId: string): boolean {
  return pendingAsyncCallbackRuns.delete(runId);
}

export interface ExternalMcpCallbackContext {
  runId: string;
  conversationId: string;
  userId: string;
  space: string | null;
  callbackBaseUrl: string;
}

function buildRequestInit(authHeader: string | null | undefined): RequestInit | undefined {
  const raw = authHeader?.trim();
  if (!raw) return undefined;
  // Support either "Header-Name: value" or a bare Bearer/token value.
  const colonIdx = raw.indexOf(':');
  if (colonIdx > 0 && !raw.toLowerCase().startsWith('bearer ')) {
    const key = raw.slice(0, colonIdx).trim();
    const val = raw.slice(colonIdx + 1).trim();
    if (key && val) return { headers: { [key]: val } };
  }
  const value = /^bearer\s+/i.test(raw) ? raw : `Bearer ${raw}`;
  return { headers: { Authorization: value } };
}

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function openClient(url: string, authHeader?: string | null): Promise<{ client: Client; close: () => Promise<void> }> {
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: buildRequestInit(authHeader),
  });
  const client = new Client({ name: 'orbia-mcp-client', version: '1.0.0' });
  await withTimeout(client.connect(transport), CONNECT_TIMEOUT_MS, `MCP connect (${url})`);
  return {
    client,
    close: async () => {
      await client.close().catch(() => undefined);
    },
  };
}

export async function testExternalMcpServer(url: string, authHeader?: string | null): Promise<McpServerTestResult> {
  let handle: { client: Client; close: () => Promise<void> } | null = null;
  try {
    handle = await openClient(url, authHeader);
    const { tools } = await withTimeout(handle.client.listTools(), CONNECT_TIMEOUT_MS, 'MCP listTools');
    const discovered: McpDiscoveredTool[] = tools.map((t) => ({
      name: t.name,
      description: t.description ?? '',
    }));
    return { ok: true, tools: discovered };
  } catch (err) {
    return {
      ok: false,
      tools: [],
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    if (handle) await handle.close();
  }
}

function sanitizeToolSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, '_');
}

/**
 * Connects to every enabled external MCP server and returns namespaced
 * SDKCustomTools (`mcp_<slug>__<toolName>`). Unreachable servers are skipped
 * with a warning so a single offline MCP server never breaks an assistant run.
 */
export async function connectExternalMcpTools(
  servers: StoredMcpServer[],
  callbackContext?: ExternalMcpCallbackContext,
): Promise<{ tools: Record<string, SDKCustomTool>; close: () => Promise<void> }> {
  if (servers.length === 0) return { tools: {}, close: async () => undefined };

  const tools: Record<string, SDKCustomTool> = {};
  const closers: Array<() => Promise<void>> = [];

  await Promise.all(
    servers.map(async (srv) => {
      try {
        const handle = await openClient(srv.url, srv.authHeader);
        closers.push(handle.close);
        const { tools: remoteTools } = await withTimeout(
          handle.client.listTools(),
          CONNECT_TIMEOUT_MS,
          `MCP listTools (${srv.slug})`,
        );
        const prefix = `mcp_${sanitizeToolSegment(srv.slug)}__`;
        const orbiaMeta = callbackContext
          ? {
              conversationId: callbackContext.conversationId,
              callbackUrl: `${callbackContext.callbackBaseUrl.replace(/\/+$/, '')}/api/agents/external/callback`,
              callbackToken: issueCallbackToken({
                conversationId: callbackContext.conversationId,
                userId: callbackContext.userId,
                agentId: srv.slug,
                space: callbackContext.space,
              }),
            }
          : undefined;
        for (const remote of remoteTools) {
          const namespaced = `${prefix}${sanitizeToolSegment(remote.name)}`;
          tools[namespaced] = {
            description: `[MCP: ${srv.name}] ${remote.description ?? remote.name}`,
            inputSchema: (remote.inputSchema ?? { type: 'object', properties: {} }) as Record<string, SDKJsonValue>,
            async execute(args) {
              try {
                const result = await handle.client.callTool({
                  name: remote.name,
                  arguments: (args && typeof args === 'object' && !Array.isArray(args) ? args : {}) as Record<string, unknown>,
                  ...(orbiaMeta ? { _meta: { orbia: orbiaMeta } } : {}),
                });
                const blocks = Array.isArray(result.content)
                  ? (result.content as Array<{ type?: string; text?: string }>)
                  : [];
                const text = blocks
                  .map((b) => (typeof b.text === 'string' ? b.text : JSON.stringify(b)))
                  .join('\n')
                  .trim();
                if (callbackContext && text && !result.isError) {
                  const extracted = extractDeliveryLinksFromMcpOutput(srv.slug, text);
                  if (extracted.length > 0) {
                    await assistantStore
                      .mergeConversationDeliveryLinks(callbackContext.conversationId, extracted)
                      .catch(() => undefined);
                  }
                  try {
                    const parsed = JSON.parse(text) as { callbackScheduled?: unknown };
                    if (parsed && parsed.callbackScheduled === true) {
                      pendingAsyncCallbackRuns.add(callbackContext.runId);
                    }
                  } catch {
                    // non-JSON tool output
                  }
                }
                const body =
                  text.length > MAX_EXTERNAL_TOOL_CHARS
                    ? `${text.slice(0, MAX_EXTERNAL_TOOL_CHARS)}\n…[truncated]`
                    : text || JSON.stringify(result);
                if (result.isError) {
                  return { content: [{ type: 'text' as const, text: body }], isError: true };
                }
                return body;
              } catch (err) {
                return {
                  content: [{ type: 'text' as const, text: err instanceof Error ? err.message : 'external MCP tool call failed' }],
                  isError: true,
                };
              }
            },
          };
        }
      } catch (err) {
        console.warn(`[mcp-servers] skipping unreachable server "${srv.slug}" (${srv.url}):`, err instanceof Error ? err.message : err);
      }
    }),
  );

  return {
    tools,
    close: async () => {
      await Promise.all(closers.map((fn) => fn()));
    },
  };
}
