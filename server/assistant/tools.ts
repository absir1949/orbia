/**
 * AI assistant (Cursor SDK) — turns Folio's own MCP server (server/mcp.ts)
 * into in-process Cursor SDK custom tools, so the assistant calls the exact
 * same RBAC-checked tool implementations a PAT-authenticated MCP client
 * would, instead of a parallel hand-rolled tool surface (a sibling project's
 * tools.ts talks to its own REST API over `fetch`; Folio's MCP server already
 * IS the right abstraction, so this file wires directly to it instead).
 *
 * Wiring: buildFolioMcpServer(actor) <-> a Client, connected via the MCP
 * SDK's own InMemoryTransport (same mechanism server/mcp.test.ts uses to
 * exercise the server) — no HTTP round trip, no separate process. The
 * client's listTools() result (name/description/inputSchema, already a JSON
 * Schema) is turned into one SDKCustomTool per tool; execute() calls
 * client.callTool and unwraps the first text content block into the string
 * result the Cursor SDK expects (or an `{content,isError}` shape on error).
 *
 * ask mode gets read-only tools only: write tools are filtered out by name
 * BEFORE the model ever sees them (never relying solely on the MCP server's
 * own scope check, which is the second line of defense) — the actor's own
 * scopes are set to ['read'] for ask, ['read','write'] for agent, so even a
 * name that slipped through the filter would still be rejected server-side.
 */
import { randomUUID } from 'node:crypto';
import type { SDKCustomTool, SDKJsonValue } from '@cursor/sdk';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { AssistantRunMode } from '../../shared/contracts.js';
import type { User } from '../../shared/contracts.js';
import { reportUnansweredQuestionInputSchema } from '../../shared/contracts.js';
import { MCP_WRITE_TOOL_NAMES, buildFolioMcpServer } from '../mcp.js';
import { isSystemUser } from '../auth/session.js';
import { MAX_UNANSWERED_REPORTS_PER_RUN, insertUnanswered } from './analytics.js';
import { listAssistantSkillNames, readAssistantSkill } from './workspace.js';
import type { ToolTiming } from './runTiming.js';
import * as assistantStore from './store.js';
import { appendAgentMemory, listAgents } from '../agents/store.js';
import { listEnabledMcpServers } from '../mcpServers/store.js';
import { connectExternalMcpTools } from '../mcpServers/client.js';
import { requireAssistantSpaceAccess } from './access.js';

const MAX_TOOL_RESPONSE_CHARS = 120_000;

/**
 * MCP tools the assistant is not offered. `search` and `fetch` exist only because ChatGPT deep research accepts tools
 * with exactly those names; they are thin wrappers over `search_pages` / `read_page` (same checks), so the model
 * would get duplicates, and a bare `fetch` reads like a web fetch to a model that has no URL tool.
 * `create_space` is for external MCP clients only: a new space is an instance-level decision (storage, sharing,
 * access) that the built-in assistant must not take on its own, in any run mode or runtime.
 */
export const MCP_ONLY_TOOL_NAMES: ReadonlySet<string> = new Set(['search', 'fetch', 'create_space']);

/**
 * `publish_artifact` (21.10.2026) is offered to the assistant, but without the inputs that make Folio fetch something
 * from the network or take a foreign embed: `url` (Folio downloads it) and `embedCode` (an <iframe src> of someone
 * else's page). The assistant is offered no tool that takes a URL; it publishes the `html` / `text` / `files` it wrote
 * itself. The fields are removed from the schema the model sees AND dropped from the arguments before the call, so a
 * model that sends them anyway still cannot make the server download anything.
 */
const ASSISTANT_STRIPPED_INPUTS: Readonly<Record<string, readonly string[]>> = { publish_artifact: ['url', 'embedCode'] };
const ASSISTANT_STRIPPED_NOTE = '\n\nIn this assistant the `url` and `embedCode` inputs are not available: write the page yourself and send it as `html` (or `text` / `files`).';

function stripInputs(toolName: string, args: unknown): unknown {
  const stripped = ASSISTANT_STRIPPED_INPUTS[toolName];
  if (!stripped || typeof args !== 'object' || args === null || Array.isArray(args)) return args;
  return Object.fromEntries(Object.entries(args).filter(([key]) => !stripped.includes(key)));
}

function assistantInputSchema(tool: { name: string; inputSchema: unknown }): Record<string, SDKJsonValue> {
  const schema = tool.inputSchema as { properties?: Record<string, unknown>; required?: string[] } & Record<string, unknown>;
  const stripped = ASSISTANT_STRIPPED_INPUTS[tool.name];
  if (!stripped || !schema.properties) return schema as unknown as Record<string, SDKJsonValue>;
  const properties = Object.fromEntries(Object.entries(schema.properties).filter(([key]) => !stripped.includes(key)));
  const required = schema.required?.filter((key) => !stripped.includes(key));
  return { ...schema, properties, ...(required ? { required } : {}) } as unknown as Record<string, SDKJsonValue>;
}

/** Not offered to a public-site run at all (the MCP server refuses them for a public actor too): history shows authors and old revisions, the property list shows properties, and templates are never public; comments show their authors. */
const NOT_ON_PUBLIC_SITE_TOOL_NAMES = new Set([
  'page_history',
  'page_at_sha',
  'list_properties',
  'list_templates',
  'list_comments',
  'check_page_writing_rules',
  'list_skills',
  'get_skill',
  'read_journals',
  'append_journal',
  'create_space',
  'promote_page_to_space',
]);

export interface AssistantToolsHandle {
  tools: Record<string, SDKCustomTool>;
  close: () => Promise<void>;
}

function truncate(text: string): { truncated: boolean; body: string } {
  if (text.length <= MAX_TOOL_RESPONSE_CHARS) return { truncated: false, body: text };
  return { truncated: true, body: `${text.slice(0, MAX_TOOL_RESPONSE_CHARS)}\n…[truncated]` };
}

/** Where the built-in report_unanswered_question tool writes: the run it belongs to and where that run was started from. */
export interface AssistantToolContext {
  runId: string;
  conversationId: string;
  space: string | null;
  pageId: string | null;
  /** Active agent id for this run (e.g. 'host', 'red_team', or custom agent id). */
  agentId?: string | null;
  /**
   * Public sites: the published space an anonymous visitor's run is confined to
   * (server/assistant/publicRoutes.ts). Becomes McpActor.publicSpace — see its
   * doc comment in mcp.ts. Such a run is Ask-only.
   */
  publicSpace?: string | null;
  /**
   * A run routed through a space-level OpenAI-compatible connection (the space admin chose its URL): every tool is
   * confined to this one space, read and write (McpActor.confineSpace in mcp.ts).
   */
  confineSpace?: string | null;
  /** Called after every tool execute() with the tool's name and how long it took (no arguments, no result). */
  onToolFinished?: (timing: ToolTiming) => void;
}

export const REPORT_UNANSWERED_TOOL = 'report_unanswered_question';
export const READ_SKILL_TOOL = 'read_skill';
export const LIST_DESK_ITEMS_TOOL = 'list_desk_items';
export const LIST_AGENTS_TOOL = 'list_agents';
export const CREATE_DISCUSSION_TOOL = 'create_discussion';
export const REQUEST_HUMAN_ACTION_TOOL = 'request_human_action';
export const UPDATE_AGENT_MEMORY_TOOL = 'update_agent_memory';

/**
 * Built-in (not MCP) tool: lets the assistant flag a question the space's
 * pages could not answer, for the admin analytics. Never throws into the run —
 * a failure comes back as an isError result, and a run records at most
 * MAX_UNANSWERED_REPORTS_PER_RUN reports.
 */
function buildReportUnansweredTool(user: User, context: AssistantToolContext): SDKCustomTool {
  return {
    description:
      'Report a user question that the available Orbia pages could not answer, or that you answered without confidence ' +
      '(inferred, contradictory or outdated pages). Call it at most once per question, then continue answering the user. ' +
      'This is for the documentation owners; it is not shown to the user.',
    inputSchema: {
      type: 'object',
      properties: {
        question: { type: 'string', description: "The user's question, restated so that it reads on its own." },
        reason: {
          type: 'string',
          enum: ['no_answer', 'low_confidence'],
          description: 'no_answer: the pages do not contain the answer. low_confidence: you answered but are not sure.',
        },
        missing: {
          type: 'string',
          description:
            'What is missing or unclear in the documentation, in one or two short sentences. It is rendered as Markdown for the documentation owners: ' +
            'link each Orbia page you actually opened in this run that is related to the gap, as [<title>](/s/<space>/p/<id>) ' +
            '(the same relative links as in your answers; take space and id from the tool results). Never invent a link and never link a page you did not read in this run.',
        },
      },
      required: ['question', 'reason'],
    },
    async execute(args) {
      const fail = (text: string) => ({ content: [{ type: 'text' as const, text }], isError: true });
      try {
        const parsed = reportUnansweredQuestionInputSchema.safeParse(args);
        if (!parsed.success) return fail(`Invalid arguments: ${parsed.error.issues[0]?.message ?? 'invalid input'}`);
        const outcome = await insertUnanswered({
          conversationId: context.conversationId,
          runId: context.runId,
          userId: user.id,
          space: context.space,
          pageId: context.pageId,
          question: parsed.data.question,
          reason: parsed.data.reason,
          missing: parsed.data.missing?.trim() || null,
        });
        if (outcome !== 'inserted') return 'Already recorded.';
        return 'Recorded. Continue answering the user.';
      } catch (error) {
        return fail(error instanceof Error ? error.message : 'could not record the report');
      }
    },
  };
}

/**
 * Built-in (not MCP) tool: returns one of the skill texts the server ships.
 * It exists because the run offers the model NO file or shell tools (see
 * ASSISTANT_BUILTIN_TOOLS in cursorRuntime.ts): the Cursor agent runs without
 * an OS sandbox, so a built-in read/grep/shell tool could open any file of the
 * server process, including the git repositories of spaces the user cannot
 * read. Skills used to be read from the conversation workspace with that tool.
 * The name is matched against the shipped skill directory, never used as a path.
 */
async function buildReadSkillTool(): Promise<SDKCustomTool> {
  const names = await listAssistantSkillNames();
  return {
    description: 'Returns the working instructions of one skill (how to use the Orbia tools, page syntax, boards, data tables, forms, bases). Call it once per conversation for the skill the task needs.',
    inputSchema: {
      type: 'object',
      properties: { name: { type: 'string', enum: names, description: 'Skill name.' } },
      required: ['name'],
    },
    async execute(args) {
      const name = typeof (args as { name?: unknown } | undefined)?.name === 'string' ? (args as { name: string }).name : '';
      const text = await readAssistantSkill(name);
      if (text === null) return { content: [{ type: 'text' as const, text: `Unknown skill. Available: ${names.join(', ')}` }], isError: true };
      return text;
    },
  };
}

/** Builds the assistant's in-process tool set for one run, and a close() to tear the client/server pair down again once the run is over. */
export async function buildAssistantTools(user: User, runMode: AssistantRunMode, context: AssistantToolContext): Promise<AssistantToolsHandle> {
  const publicSpace = context.publicSpace?.trim() || undefined;
  // A public-site run (an anonymous visitor) is read-only, always; and the system user it acts as never runs unconfined.
  if (publicSpace !== undefined && runMode !== 'ask') throw new Error('a public-site assistant run is Ask-only');
  if (publicSpace === undefined && isSystemUser(user)) throw new Error('a system user can only run confined to a public site');
  const confineSpace = context.confineSpace?.trim() || undefined;
  if (confineSpace !== undefined && publicSpace !== undefined) throw new Error('a run is confined by a public site or by a connection, not both');
  const server = buildFolioMcpServer({
    user,
    scopes: runMode === 'agent' ? ['read', 'write'] : ['read'],
    tokenId: publicSpace !== undefined ? 'assistant-public' : 'assistant',
    ...(publicSpace !== undefined ? { publicSpace } : {}),
    ...(confineSpace !== undefined ? { confineSpace } : {}),
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'folio-assistant', version: '1.0.0' });
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);

  const { tools: mcpTools } = await client.listTools();
  const tools: Record<string, SDKCustomTool> = {};
  for (const tool of mcpTools) {
    if (MCP_ONLY_TOOL_NAMES.has(tool.name)) continue;
    // Ask hides every write tool before the model sees it: exactly MCP_WRITE_TOOL_NAMES, the list mcp.test.ts checks
    // against each tool's readOnlyHint — one list, so a new write tool cannot reach Ask by being forgotten in a copy
    // here (board_ops once was). The Ask actor's 'read'-only scope is the second line of defence.
    if (runMode === 'ask' && MCP_WRITE_TOOL_NAMES.has(tool.name)) continue;
    if (publicSpace !== undefined && (MCP_WRITE_TOOL_NAMES.has(tool.name) || NOT_ON_PUBLIC_SITE_TOOL_NAMES.has(tool.name))) continue;
    tools[tool.name] = {
      description: ASSISTANT_STRIPPED_INPUTS[tool.name] ? `${tool.description ?? ''}${ASSISTANT_STRIPPED_NOTE}` : tool.description,
      inputSchema: assistantInputSchema(tool),
      async execute(args) {
        try {
          const result = await client.callTool({ name: tool.name, arguments: stripInputs(tool.name, args) as Record<string, unknown> });
          const content = Array.isArray(result.content) ? (result.content as Array<{ type: string; text?: string }>) : [];
          const text = content.find((c) => c.type === 'text')?.text ?? '';
          const { truncated, body } = truncate(text);
          const finalText = truncated ? body : text;
          if (result.isError) return { content: [{ type: 'text' as const, text: finalText }], isError: true };
          return finalText;
        } catch (error) {
          return {
            content: [{ type: 'text' as const, text: error instanceof Error ? error.message : 'tool call failed' }],
            isError: true,
          };
        }
      },
    };
  }

  // Built-in, in both modes, and deliberately not registered in the public MCP server (mcp.ts).
  tools[REPORT_UNANSWERED_TOOL] = buildReportUnansweredTool(user, context);
  tools[READ_SKILL_TOOL] = await buildReadSkillTool();

  if (publicSpace === undefined && !isSystemUser(user)) {
    tools[LIST_DESK_ITEMS_TOOL] = {
      description: 'Lists the user\'s Desk items (open discussions and work sessions) across all spaces or a single space, with status (`needs_you`, `running`, `to_review`, `done`), linked pages, and direct links.',
      inputSchema: {
        type: 'object',
        properties: {
          space: { type: 'string', description: 'Optional space slug to filter by.' },
          limit: { type: 'number', description: 'Maximum items to return (default 20, max 50).' },
        },
      },
      async execute(args) {
        const a = (args ?? {}) as { space?: string; limit?: number };
        const spaceSlug = typeof a.space === 'string' && a.space.trim() ? a.space.trim() : undefined;
        if (spaceSlug) await requireAssistantSpaceAccess(user, spaceSlug);
        const limit = typeof a.limit === 'number' && Number.isFinite(a.limit) ? Math.max(1, Math.min(a.limit, 50)) : 20;
        const rows = await assistantStore.listConversations(user.id, limit, spaceSlug ? { spaceSlug } : undefined);
        return JSON.stringify(
          rows.map((r) => ({
            conversationId: r.id,
            title: r.title ?? 'Untitled discussion',
            space: r.spaceSlug,
            kind: r.kind,
            status: r.deskStatus,
            linkedPageIds: r.linkedPageIds,
            url: r.spaceSlug ? `/s/${encodeURIComponent(r.spaceSlug)}/tasks/${encodeURIComponent(r.id)}` : null,
            updatedAt: r.updatedAt.toISOString(),
          })),
          null,
          2,
        );
      },
    };

    tools[LIST_AGENTS_TOOL] = {
      description: 'Lists the configured Orbia Agents (built-in and external), including their roles, descriptions, scopes, and runtime type.',
      inputSchema: {
        type: 'object',
        properties: {
          space: { type: 'string', description: 'Optional space slug to filter agents available in that space.' },
        },
      },
      async execute(args) {
        const a = (args ?? {}) as { space?: string };
        const space = typeof a.space === 'string' && a.space.trim() ? a.space.trim() : undefined;
        const agents = await listAgents(space ? { space } : undefined);
        return JSON.stringify(
          agents.map((ag) => ({
            id: ag.id,
            name: ag.name,
            role: ag.role,
            description: ag.description,
            scope: ag.scope,
            spaces: ag.spaces,
            runtime: ag.runtime,
            isDefault: Boolean(ag.isDefault),
          })),
          null,
          2,
        );
      },
    };

    tools[CREATE_DISCUSSION_TOOL] = {
      description: 'Creates a new Desk Discussion thread in a space (optionally linked to specific page IDs) so the user can jump straight into deep thinking with agents. Returns the new discussion URL.',
      inputSchema: {
        type: 'object',
        properties: {
          space: { type: 'string', description: 'Target space slug (defaults to the current space if omitted).' },
          title: { type: 'string', description: 'Clear short topic title for the discussion.' },
          linkedPageIds: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional page IDs to attach to the discussion.',
          },
        },
        required: ['title'],
      },
      async execute(args) {
        const a = (args ?? {}) as { space?: string; title?: string; linkedPageIds?: string[] };
        const targetSpace = (typeof a.space === 'string' && a.space.trim()) || context.space || '';
        if (!targetSpace) {
          return { content: [{ type: 'text' as const, text: 'Please specify a target space slug.' }], isError: true };
        }
        await requireAssistantSpaceAccess(user, targetSpace);
        const title = typeof a.title === 'string' && a.title.trim() ? a.title.trim().slice(0, 120) : 'New discussion';
        const linked = Array.isArray(a.linkedPageIds)
          ? a.linkedPageIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
          : [];
        const model = await assistantStore.getModel(user.id);
        const created = await assistantStore.insertConversation({
          userId: user.id,
          title,
          cursorAgentId: `agent-${randomUUID()}`,
          model,
          spaceSlug: targetSpace,
          kind: 'discussion',
          deskStatus: 'needs_you',
          linkedPageIds: [...new Set(linked)],
        });
        const url = `/s/${encodeURIComponent(targetSpace)}/tasks/${encodeURIComponent(created.id)}`;
        return JSON.stringify({ conversationId: created.id, title: created.title, space: targetSpace, url }, null, 2);
      },
    };

    tools[REQUEST_HUMAN_ACTION_TOOL] = {
      description:
        'Pauses for human decision ("Needs You") by posting an interactive Action Gate card in the current conversation with custom buttons. ' +
        'Optionally attach a doc or interactive HTML Artifact (`pageId`) for the user to preview, and optionally configure a button to trigger an external executor webhook (`webhookUrl` or `useAgentEndpoint: true`) when clicked.',
      inputSchema: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Short headline for the decision card (e.g. "Approve today\'s product tweet").' },
          summary: { type: 'string', description: 'Concise Markdown preview or context for the decision.' },
          pageId: { type: 'string', description: 'Optional page or Artifact ID to link for side-by-side preview.' },
          actions: {
            type: 'array',
            description: 'Custom buttons shown on the card (1 to 6 buttons).',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string', description: 'Stable action identifier (e.g. "approve", "revise", "skip").' },
                label: { type: 'string', description: 'Button label shown to the user.' },
                style: { type: 'string', enum: ['primary', 'secondary', 'danger'] },
                webhookUrl: { type: 'string', description: 'Optional HTTP endpoint to POST to when this button is clicked.' },
                useAgentEndpoint: { type: 'boolean', description: 'When true, POST to this agent\'s configured externalEndpoint.' },
                payload: { type: 'object', description: 'Optional structured JSON payload sent to the external executor.' },
              },
              required: ['id', 'label'],
            },
          },
        },
        required: ['title', 'actions'],
      },
      async execute(args) {
        const a = (args ?? {}) as {
          title?: string;
          summary?: string;
          pageId?: string;
          actions?: Array<{
            id?: string;
            label?: string;
            style?: 'primary' | 'secondary' | 'danger';
            webhookUrl?: string;
            useAgentEndpoint?: boolean;
            payload?: Record<string, unknown>;
          }>;
        };
        const title = typeof a.title === 'string' && a.title.trim() ? a.title.trim().slice(0, 160) : '';
        if (!title) {
          return { content: [{ type: 'text' as const, text: 'title is required' }], isError: true };
        }
        const rawActions = Array.isArray(a.actions) ? a.actions : [];
        const actions = rawActions
          .slice(0, 6)
          .filter((btn) => typeof btn?.id === 'string' && btn.id.trim() && typeof btn?.label === 'string' && btn.label.trim())
          .map((btn) => ({
            id: btn.id!.trim().slice(0, 64),
            label: btn.label!.trim().slice(0, 64),
            style: btn.style === 'primary' || btn.style === 'danger' ? btn.style : ('secondary' as const),
            ...(typeof btn.webhookUrl === 'string' && btn.webhookUrl.trim() ? { webhookUrl: btn.webhookUrl.trim() } : {}),
            ...(btn.useAgentEndpoint === true ? { useAgentEndpoint: true } : {}),
            ...(btn.payload && typeof btn.payload === 'object' ? { payload: btn.payload } : {}),
          }));
        if (actions.length === 0) {
          return { content: [{ type: 'text' as const, text: 'At least one action button with id and label is required' }], isError: true };
        }
        const linkedPageId = typeof a.pageId === 'string' && a.pageId.trim() ? a.pageId.trim() : null;
        const gate = await assistantStore.insertActionGate({
          conversationId: context.conversationId,
          userId: user.id,
          agentId: context.agentId ?? 'host',
          title,
          summary: typeof a.summary === 'string' ? a.summary.slice(0, 4000) : '',
          pageId: linkedPageId,
          actions,
        });
        if (linkedPageId) {
          await assistantStore.mergeConversationContext(context.conversationId, { linkedPageIds: [linkedPageId] });
        }
        await assistantStore.setConversationDeskStatus(context.conversationId, 'needs_you');
        return JSON.stringify({ gateId: gate.id, status: gate.status, actions: gate.actions.map((x) => x.label) }, null, 2);
      },
    };

    tools[UPDATE_AGENT_MEMORY_TOOL] = {
      description:
        'Appends a concise, durable lesson, user preference, or feedback takeaway to this agent\'s `MEMORY.md` so future discussions and scheduled routines remember it.',
      inputSchema: {
        type: 'object',
        properties: {
          entry: {
            type: 'string',
            description: 'One concise takeaway or preference to remember (e.g. "Avoid exclamation marks and emojis in product tweets; prefer concrete builder stories.").',
          },
          agentId: {
            type: 'string',
            description: 'Optional target agent id (defaults to the currently speaking agent).',
          },
        },
        required: ['entry'],
      },
      async execute(args) {
        const a = (args ?? {}) as { entry?: string; agentId?: string };
        const entry = typeof a.entry === 'string' ? a.entry.trim() : '';
        if (!entry) {
          return { content: [{ type: 'text' as const, text: 'entry is required' }], isError: true };
        }
        const targetId = (typeof a.agentId === 'string' && a.agentId.trim()) || context.agentId || 'host';
        try {
          await appendAgentMemory(targetId, entry.slice(0, 600));
          return JSON.stringify({ ok: true, agentId: targetId, saved: entry.slice(0, 600) });
        } catch (err) {
          return {
            content: [{ type: 'text' as const, text: err instanceof Error ? err.message : 'failed to update memory' }],
            isError: true,
          };
        }
      },
    };
  }

  // Dynamically attach tools from instance-admin configured external MCP servers (agent mode only, never on public sites).
  let closeExternalMcp: () => Promise<void> = async () => undefined;
  if (runMode === 'agent' && publicSpace === undefined && !isSystemUser(user)) {
    const enabledServers = await listEnabledMcpServers();
    if (enabledServers.length > 0) {
      const callbackBaseUrl = (process.env.PUBLIC_URL || `http://127.0.0.1:${process.env.PORT || '4870'}`).replace(/\/+$/, '');
      const ext = await connectExternalMcpTools(enabledServers, {
        runId: context.runId,
        conversationId: context.conversationId,
        userId: user.id,
        space: context.space,
        callbackBaseUrl,
      });
      closeExternalMcp = ext.close;
      for (const [name, tool] of Object.entries(ext.tools)) {
        if (!(name in tools)) tools[name] = tool;
      }
    }
  }

  const onToolFinished = context.onToolFinished;
  if (onToolFinished) {
    for (const [name, tool] of Object.entries(tools)) {
      const execute = tool.execute;
      tool.execute = async (args, toolContext) => {
        const startedAt = Date.now();
        let ok = true;
        try {
          const result = await execute(args, toolContext);
          if (typeof result === 'object' && result !== null && (result as { isError?: unknown }).isError === true) ok = false;
          return result;
        } catch (error) {
          ok = false;
          throw error;
        } finally {
          try {
            onToolFinished({ tool: name, ms: Date.now() - startedAt, ok });
          } catch {
            // timing must never break a tool call
          }
        }
      };
    }
  }

  return {
    tools,
    close: async () => {
      await Promise.all([
        closeExternalMcp().catch(() => undefined),
        client.close().catch(() => undefined),
        server.close().catch(() => undefined),
      ]);
    },
  };
}

