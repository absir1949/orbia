import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, Loader2, Plug, Plus, RefreshCw, Trash2, XCircle } from 'lucide-react';
import type { McpServerSummary, McpServerTestResult } from '@shared/contracts';
import { api } from '../../api';
import { useToast } from '../../ui/Toast';

export function McpServersTab() {
  const qc = useQueryClient();
  const toast = useToast();
  const serversQuery = useQuery({
    queryKey: ['admin', 'mcp-servers'],
    queryFn: () => api.listMcpServers(),
  });

  const [showAdd, setShowAdd] = useState(false);
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [url, setUrl] = useState('');
  const [authHeader, setAuthHeader] = useState('');
  const [description, setDescription] = useState('');
  const [draftTest, setDraftTest] = useState<McpServerTestResult | null>(null);
  const [testResults, setTestResults] = useState<Record<string, McpServerTestResult>>({});
  const [testingId, setTestingId] = useState<string | null>(null);

  const createMut = useMutation({
    mutationFn: () =>
      api.createMcpServer({
        name: name.trim(),
        slug: slug.trim() || undefined,
        url: url.trim(),
        authHeader: authHeader.trim() || null,
        description: description.trim() || undefined,
        enabled: true,
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin', 'mcp-servers'] });
      setShowAdd(false);
      setName('');
      setSlug('');
      setUrl('');
      setAuthHeader('');
      setDescription('');
      setDraftTest(null);
      toast('MCP server added', 'info');
    },
    onError: (err) => toast(err instanceof Error ? err.message : 'Failed to add MCP server'),
  });

  const toggleMut = useMutation({
    mutationFn: (srv: McpServerSummary) => api.updateMcpServer(srv.id, { enabled: !srv.enabled }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['admin', 'mcp-servers'] }),
    onError: (err) => toast(err instanceof Error ? err.message : 'Failed to update MCP server'),
  });

  const deleteMut = useMutation({
    mutationFn: (id: string) => api.deleteMcpServer(id),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin', 'mcp-servers'] });
      toast('MCP server removed', 'info');
    },
    onError: (err) => toast(err instanceof Error ? err.message : 'Failed to remove MCP server'),
  });

  const testDraftMut = useMutation({
    mutationFn: () => api.testMcpServer({ url: url.trim(), authHeader: authHeader.trim() || null }),
    onSuccess: (res) => setDraftTest(res),
    onError: (err) => setDraftTest({ ok: false, tools: [], error: err instanceof Error ? err.message : 'Test failed' }),
  });

  async function handleTestExisting(srv: McpServerSummary) {
    setTestingId(srv.id);
    try {
      const res = await api.testMcpServerById(srv.id);
      setTestResults((prev) => ({ ...prev, [srv.id]: res }));
    } catch (err) {
      setTestResults((prev) => ({
        ...prev,
        [srv.id]: { ok: false, tools: [], error: err instanceof Error ? err.message : 'Test failed' },
      }));
    } finally {
      setTestingId(null);
    }
  }

  const servers = serversQuery.data?.items ?? [];

  return (
    <section className="max-w-3xl space-y-4">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 className="text-sm font-semibold text-neutral-900 dark:text-neutral-100">External MCP Servers</h2>
          <p className="mt-1 text-xs text-neutral-500 dark:text-neutral-400">
            Connect any Streamable HTTP MCP server (such as a local Lody bridge, issue tracker, or automation runner).
            Enabled tools are automatically exposed to Orbia AI and Task Host in Agent mode as <code className="rounded bg-neutral-100 px-1 py-0.5 text-[11px] dark:bg-neutral-800">mcp_&lt;slug&gt;__&lt;tool&gt;</code>.
          </p>
        </div>
        <button
          type="button"
          onClick={() => {
            setShowAdd((v) => !v);
            setDraftTest(null);
          }}
          className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-neutral-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-neutral-800 dark:bg-white dark:text-neutral-900 dark:hover:bg-neutral-200"
        >
          <Plus size={13} />
          Add MCP Server
        </button>
      </div>

      {showAdd && (
        <div className="rounded-xl border border-neutral-200 bg-neutral-50/70 p-4 dark:border-neutral-800 dark:bg-neutral-900/50">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label className="mb-1 block text-xs font-medium text-neutral-700 dark:text-neutral-300">Name</label>
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g. Lody"
                className="w-full rounded-lg border border-neutral-200 bg-white px-2.5 py-1.5 text-sm outline-none focus:border-neutral-400 dark:border-neutral-700 dark:bg-neutral-950"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium text-neutral-700 dark:text-neutral-300">
                Slug <span className="font-normal text-neutral-400">(optional, used as tool prefix)</span>
              </label>
              <input
                value={slug}
                onChange={(e) => setSlug(e.target.value)}
                placeholder="e.g. lody"
                className="w-full rounded-lg border border-neutral-200 bg-white px-2.5 py-1.5 font-mono text-sm outline-none focus:border-neutral-400 dark:border-neutral-700 dark:bg-neutral-950"
              />
            </div>
            <div className="sm:col-span-2">
              <label className="mb-1 block text-xs font-medium text-neutral-700 dark:text-neutral-300">
                Streamable HTTP MCP URL
              </label>
              <input
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                placeholder="http://127.0.0.1:4920/mcp"
                className="w-full rounded-lg border border-neutral-200 bg-white px-2.5 py-1.5 font-mono text-sm outline-none focus:border-neutral-400 dark:border-neutral-700 dark:bg-neutral-950"
              />
            </div>
            <div className="sm:col-span-2">
              <label className="mb-1 block text-xs font-medium text-neutral-700 dark:text-neutral-300">
                Auth Header <span className="font-normal text-neutral-400">(optional, e.g. Bearer token or X-Bridge-Secret: xxx)</span>
              </label>
              <input
                type="password"
                value={authHeader}
                onChange={(e) => setAuthHeader(e.target.value)}
                placeholder="Leave empty if not required"
                className="w-full rounded-lg border border-neutral-200 bg-white px-2.5 py-1.5 font-mono text-sm outline-none focus:border-neutral-400 dark:border-neutral-700 dark:bg-neutral-950"
              />
            </div>
            <div className="sm:col-span-2">
              <label className="mb-1 block text-xs font-medium text-neutral-700 dark:text-neutral-300">Description</label>
              <input
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder="What this MCP server provides"
                className="w-full rounded-lg border border-neutral-200 bg-white px-2.5 py-1.5 text-sm outline-none focus:border-neutral-400 dark:border-neutral-700 dark:bg-neutral-950"
              />
            </div>
          </div>

          {draftTest && (
            <div className="mt-3 rounded-lg border border-neutral-200 bg-white p-3 text-xs dark:border-neutral-700 dark:bg-neutral-950">
              {draftTest.ok ? (
                <div className="space-y-1.5">
                  <div className="flex items-center gap-1.5 font-medium text-emerald-700 dark:text-emerald-400">
                    <CheckCircle2 size={14} />
                    Connected — {draftTest.tools.length} tool(s) discovered
                  </div>
                  {draftTest.tools.length > 0 && (
                    <div className="flex flex-wrap gap-1.5 pt-1">
                      {draftTest.tools.map((t) => (
                        <span
                          key={t.name}
                          title={t.description}
                          className="rounded bg-neutral-100 px-1.5 py-0.5 font-mono text-[11px] text-neutral-700 dark:bg-neutral-800 dark:text-neutral-300"
                        >
                          {t.name}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              ) : (
                <div className="flex items-center gap-1.5 text-red-600 dark:text-red-400">
                  <XCircle size={14} />
                  <span>{draftTest.error || 'Connection failed'}</span>
                </div>
              )}
            </div>
          )}

          <div className="mt-4 flex items-center justify-end gap-2">
            <button
              type="button"
              disabled={!url.trim() || testDraftMut.isPending}
              onClick={() => testDraftMut.mutate()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-neutral-200 bg-white px-3 py-1.5 text-xs font-medium text-neutral-700 hover:bg-neutral-50 disabled:opacity-50 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-200"
            >
              {testDraftMut.isPending ? <Loader2 size={13} className="animate-spin" /> : <RefreshCw size={13} />}
              Test connection
            </button>
            <button
              type="button"
              onClick={() => setShowAdd(false)}
              className="rounded-lg px-3 py-1.5 text-xs text-neutral-500 hover:bg-neutral-200/60 dark:hover:bg-neutral-800"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={!name.trim() || !url.trim() || createMut.isPending}
              onClick={() => createMut.mutate()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-neutral-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-neutral-800 disabled:opacity-50 dark:bg-white dark:text-neutral-900"
            >
              {createMut.isPending && <Loader2 size={13} className="animate-spin" />}
              Save
            </button>
          </div>
        </div>
      )}

      {serversQuery.isPending ? (
        <div className="py-8 text-center text-xs text-neutral-400">Loading MCP servers…</div>
      ) : servers.length === 0 ? (
        <div className="rounded-xl border border-dashed border-neutral-200 p-8 text-center dark:border-neutral-800">
          <Plug size={20} className="mx-auto mb-2 text-neutral-400" />
          <p className="text-sm font-medium text-neutral-700 dark:text-neutral-300">No external MCP servers connected yet</p>
          <p className="mt-1 text-xs text-neutral-500 dark:text-neutral-400">
            Add a Streamable HTTP MCP server to give Orbia AI live access to external tools and execution engines.
          </p>
        </div>
      ) : (
        <div className="space-y-2.5">
          {servers.map((srv) => {
            const test = testResults[srv.id];
            return (
              <div
                key={srv.id}
                className="rounded-xl border border-neutral-200 bg-white p-4 dark:border-neutral-800 dark:bg-neutral-900/40"
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="text-sm font-semibold text-neutral-900 dark:text-neutral-100">{srv.name}</span>
                      <span className="rounded bg-neutral-100 px-1.5 py-0.5 font-mono text-[11px] text-neutral-600 dark:bg-neutral-800 dark:text-neutral-300">
                        mcp_{srv.slug}__*
                      </span>
                      {srv.hasAuthHeader && (
                        <span className="rounded bg-blue-50 px-1.5 py-0.5 text-[10px] font-medium text-blue-700 dark:bg-blue-950/60 dark:text-blue-300">
                          Auth set
                        </span>
                      )}
                    </div>
                    <div className="mt-1 truncate font-mono text-xs text-neutral-500 dark:text-neutral-400">{srv.url}</div>
                    {srv.description && (
                      <p className="mt-1 text-xs text-neutral-500 dark:text-neutral-400">{srv.description}</p>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => void handleTestExisting(srv)}
                      disabled={testingId === srv.id}
                      className="inline-flex items-center gap-1 rounded-md border border-neutral-200 px-2.5 py-1 text-xs text-neutral-700 hover:bg-neutral-50 disabled:opacity-50 dark:border-neutral-700 dark:text-neutral-200 dark:hover:bg-neutral-800"
                    >
                      {testingId === srv.id ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />}
                      Test
                    </button>
                    <button
                      type="button"
                      onClick={() => toggleMut.mutate(srv)}
                      className={`rounded-md px-2.5 py-1 text-xs font-medium ${
                        srv.enabled
                          ? 'bg-emerald-50 text-emerald-700 hover:bg-emerald-100 dark:bg-emerald-950/60 dark:text-emerald-300'
                          : 'bg-neutral-100 text-neutral-500 hover:bg-neutral-200 dark:bg-neutral-800 dark:text-neutral-400'
                      }`}
                    >
                      {srv.enabled ? 'Enabled' : 'Disabled'}
                    </button>
                    <button
                      type="button"
                      aria-label={`Delete ${srv.name}`}
                      onClick={() => deleteMut.mutate(srv.id)}
                      className="rounded-md p-1.5 text-neutral-400 hover:bg-red-50 hover:text-red-600 dark:hover:bg-red-950/40"
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                </div>

                {test && (
                  <div className="mt-3 border-t border-neutral-100 pt-2.5 text-xs dark:border-neutral-800">
                    {test.ok ? (
                      <div className="space-y-1.5">
                        <div className="flex items-center gap-1.5 font-medium text-emerald-700 dark:text-emerald-400">
                          <CheckCircle2 size={13} />
                          Reachable — {test.tools.length} tool(s)
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          {test.tools.map((t) => (
                            <span
                              key={t.name}
                              title={t.description}
                              className="rounded bg-neutral-100 px-1.5 py-0.5 font-mono text-[11px] text-neutral-700 dark:bg-neutral-800 dark:text-neutral-300"
                            >
                              mcp_{srv.slug}__{t.name}
                            </span>
                          ))}
                        </div>
                      </div>
                    ) : (
                      <div className="flex items-center gap-1.5 text-red-600 dark:text-red-400">
                        <XCircle size={13} />
                        <span>{test.error || 'Connection failed'}</span>
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
