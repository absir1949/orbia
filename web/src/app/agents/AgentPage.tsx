import { useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Bot,
  Brain,
  Check,
  Clock,
  FileText,
  Globe,
  History,
  Layers,
  MessageSquare,
  PanelLeftClose,
  PanelLeftOpen,
  Plug,
  Save,
  Trash2,
} from 'lucide-react';
import type { AgentRuntime, AgentScope } from '@shared/contracts';
import { api } from '../api';
import { useCustomHeader } from '../Shell';
import { NotificationsBell } from '../header/NotificationsBell';
import { HEADER_ICON_BUTTON } from '../header/PageActionsMenu';
import { useToast } from '../ui/Toast';
import { AgentRoutinesTab } from './AgentRoutinesTab';

const COLOR_SWATCHES = [
  '#2563eb',
  '#dc2626',
  '#7c3aed',
  '#d97706',
  '#059669',
  '#0891b2',
  '#db2777',
  '#525252',
] as const;

type AgentTab = 'instructions' | 'memory' | 'routines' | 'activity';

/**
 * Dedicated Agent workbench (`/s/:space/agents/:agentId` or `/s/:space/agents/new`).
 * Combines structured agent configuration (scope, runtime, role, color) with
 * file-first Markdown editors for `AGENT.md` (Instructions) and `MEMORY.md` (Memory),
 * plus an Activity tab listing Discussions where this agent spoke.
 */
export function AgentPage() {
  const { space = '', agentId: rawId = '' } = useParams<{ space: string; agentId: string }>();
  const isNew = rawId === 'new';
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const toast = useToast();
  const chrome = useCustomHeader();

  const [tab, setTab] = useState<AgentTab>('instructions');
  const [name, setName] = useState('');
  const [role, setRole] = useState('');
  const [description, setDescription] = useState('');
  const [color, setColor] = useState<string>(COLOR_SWATCHES[0]);
  const [scope, setScope] = useState<AgentScope>('global');
  const [spaces, setSpaces] = useState<string[]>([]);
  const [runtime, setRuntime] = useState<AgentRuntime>('builtin');
  const [externalEndpoint, setExternalEndpoint] = useState('');
  const [instructions, setInstructions] = useState('');
  const [memory, setMemory] = useState('# Memory\n\n');
  const [dirty, setDirty] = useState(false);

  const spacesQuery = useQuery({
    queryKey: ['spaces'],
    queryFn: api.listSpaces,
    staleTime: 60_000,
  });

  const agentQuery = useQuery({
    queryKey: ['agents', rawId],
    queryFn: () => api.getAgent(rawId),
    enabled: !isNew && Boolean(rawId),
  });

  // Hydrate form state when switching agents or loading fresh data.
  useEffect(() => {
    setTab('instructions');
    if (isNew) {
      setName('');
      setRole('Specialist');
      setDescription('');
      setColor(COLOR_SWATCHES[0]);
      setScope('global');
      setSpaces(space ? [space] : []);
      setRuntime('builtin');
      setExternalEndpoint('');
      setInstructions('');
      setMemory('# Memory\n\n');
      setDirty(false);
      return;
    }
    const a = agentQuery.data;
    if (!a) return;
    setName(a.name);
    setRole(a.role);
    setDescription(a.description);
    setColor(a.color);
    setScope(a.scope);
    setSpaces(a.spaces);
    setRuntime(a.runtime);
    setExternalEndpoint(a.externalEndpoint ?? '');
    setInstructions(a.instructions);
    setMemory(a.memory);
    setDirty(false);
  }, [isNew, rawId, agentQuery.data, space]);

  const saveMutation = useMutation({
    mutationFn: async () => {
      if (!name.trim()) throw new Error('Agent name is required');
      if (isNew) {
        return api.createAgent({
          name: name.trim(),
          role: role.trim() || 'Specialist',
          description: description.trim(),
          color,
          scope,
          spaces: scope === 'spaces' ? spaces : [],
          runtime,
          externalEndpoint: runtime === 'external' ? (externalEndpoint.trim() || null) : null,
          instructions,
          memory,
        });
      }
      return api.updateAgent(rawId, {
        name: name.trim(),
        role: role.trim() || 'Agent',
        description: description.trim(),
        color,
        scope,
        spaces: scope === 'spaces' ? spaces : [],
        runtime,
        externalEndpoint: runtime === 'external' ? (externalEndpoint.trim() || null) : null,
        instructions,
        memory,
      });
    },
    onSuccess: (saved) => {
      setDirty(false);
      void queryClient.invalidateQueries({ queryKey: ['agents'] });
      void queryClient.invalidateQueries({ queryKey: ['assistant', 'advisors'] });
      toast(isNew ? `Created ${saved.name}` : `Saved ${saved.name}`);
      if (isNew) {
        navigate(`/s/${encodeURIComponent(space)}/agents/${encodeURIComponent(saved.id)}`, { replace: true });
      }
    },
    onError: (err) => {
      toast(err instanceof Error ? err.message : 'Failed to save agent', 'error');
    },
  });

  const deleteMutation = useMutation({
    mutationFn: () => api.deleteAgent(rawId),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['agents'] });
      void queryClient.invalidateQueries({ queryKey: ['assistant', 'advisors'] });
      toast('Agent deleted');
      navigate(`/s/${encodeURIComponent(space)}/tasks`, { replace: true });
    },
    onError: (err) => {
      toast(err instanceof Error ? err.message : 'Failed to delete agent', 'error');
    },
  });

  // Cmd/Ctrl+S saves the current agent.
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        if (!saveMutation.isPending && name.trim()) {
          saveMutation.mutate();
        }
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [saveMutation, name]);

  function toggleSpace(slug: string) {
    setDirty(true);
    setSpaces((prev) => (prev.includes(slug) ? prev.filter((s) => s !== slug) : [...prev, slug]));
  }

  if (!isNew && agentQuery.isLoading) {
    return <div className="p-8 text-sm text-neutral-400">Loading agent...</div>;
  }

  if (!isNew && agentQuery.isError) {
    return (
      <div className="p-8 text-sm text-red-600 dark:text-red-400">
        Agent not found.
      </div>
    );
  }

  const allSpaces = spacesQuery.data?.spaces ?? [];
  const recentSessions = agentQuery.data?.recentSessions ?? [];
  const isDefault = Boolean(agentQuery.data?.isDefault);

  return (
    <div className="flex h-full min-h-0 flex-col bg-white dark:bg-neutral-950">
      {/* Merged Top Header */}
      <header className="relative z-30 flex shrink-0 flex-wrap items-center gap-3 border-b border-neutral-200 bg-white/95 px-3 py-2.5 backdrop-blur dark:border-neutral-800 dark:bg-neutral-950/95">
        {chrome && (
          <button
            type="button"
            onClick={chrome.onToggleCollapse}
            data-sidebar-toggle=""
            aria-label={chrome.collapsed ? 'Show sidebar' : 'Hide sidebar'}
            title={chrome.collapsed ? 'Show sidebar (⌘B)' : 'Hide sidebar (⌘B)'}
            className={HEADER_ICON_BUTTON}
          >
            {chrome.collapsed ? <PanelLeftOpen size={16} /> : <PanelLeftClose size={16} />}
          </button>
        )}
        <span
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-white shadow-xs"
          style={{ backgroundColor: color }}
        >
          <Bot size={16} />
        </span>

        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <input
              type="text"
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                setDirty(true);
              }}
              placeholder="Agent name (e.g. Product Critic)"
              aria-label="Agent name"
              className="w-full max-w-sm bg-transparent text-lg font-semibold text-neutral-900 placeholder:text-neutral-400 focus:outline-none dark:text-neutral-100"
            />
            {isDefault && (
              <span className="rounded-full bg-blue-500/10 px-2 py-0.5 text-[11px] font-medium text-blue-600 dark:text-blue-400">
                Default
              </span>
            )}
            <span
              className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${
                runtime === 'external'
                  ? 'bg-amber-500/10 text-amber-700 dark:text-amber-400'
                  : 'bg-neutral-100 text-neutral-600 dark:bg-neutral-800 dark:text-neutral-300'
              }`}
            >
              {runtime === 'external' ? 'External' : 'Built-in'}
            </span>
          </div>
          <input
            type="text"
            value={role}
            onChange={(e) => {
              setRole(e.target.value);
              setDirty(true);
            }}
            placeholder="Role or specialty (e.g. Adversarial critic)"
            aria-label="Agent role"
            className="mt-0.5 w-full max-w-md bg-transparent text-xs text-neutral-500 placeholder:text-neutral-400 focus:outline-none dark:text-neutral-400"
          />
        </div>

        <div className="flex items-center gap-2">
          {!isNew && !isDefault && (
            <button
              type="button"
              onClick={() => {
                if (window.confirm(`Delete agent "${name}"? Its AGENT.md and MEMORY.md files will be removed.`)) {
                  deleteMutation.mutate();
                }
              }}
              disabled={deleteMutation.isPending}
              className="inline-flex h-8 items-center gap-1.5 rounded-md border border-neutral-200 px-2.5 text-xs font-medium text-neutral-600 hover:border-red-300 hover:bg-red-50 hover:text-red-600 dark:border-neutral-800 dark:text-neutral-400 dark:hover:border-red-900 dark:hover:bg-red-950/40 dark:hover:text-red-400"
            >
              <Trash2 size={13} />
              <span>Delete</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => saveMutation.mutate()}
            disabled={saveMutation.isPending || !name.trim() || (!isNew && !dirty)}
            className="inline-flex h-8 items-center gap-1.5 rounded-md bg-neutral-900 px-3 text-xs font-medium text-white hover:bg-neutral-800 disabled:opacity-40 dark:bg-neutral-100 dark:text-neutral-900 dark:hover:bg-neutral-200"
          >
            <Save size={13} />
            <span>{saveMutation.isPending ? 'Saving...' : isNew ? 'Create agent' : dirty ? 'Save changes' : 'Saved'}</span>
          </button>
          {chrome && <NotificationsBell />}
        </div>
      </header>

      {/* Structured Configuration Strip */}
      <section className="shrink-0 border-b border-neutral-200 bg-neutral-50/60 px-6 py-3.5 dark:border-neutral-800 dark:bg-neutral-900/30">
        <div className="mx-auto flex max-w-4xl flex-col gap-3">
          {/* Description + Color */}
          <div className="flex flex-wrap items-center gap-3">
            <input
              type="text"
              value={description}
              onChange={(e) => {
                setDescription(e.target.value);
                setDirty(true);
              }}
              placeholder="Short description shown when picking this agent in Discussions..."
              aria-label="Agent description"
              className="min-w-[240px] flex-1 rounded-md border border-neutral-200 bg-white px-2.5 py-1.5 text-xs text-neutral-800 placeholder:text-neutral-400 focus:border-neutral-400 focus:outline-none dark:border-neutral-800 dark:bg-neutral-950 dark:text-neutral-200"
            />
            <div className="flex items-center gap-1.5" role="radiogroup" aria-label="Agent color">
              {COLOR_SWATCHES.map((swatch) => (
                <button
                  key={swatch}
                  type="button"
                  onClick={() => {
                    setColor(swatch);
                    setDirty(true);
                  }}
                  aria-label={`Color ${swatch}`}
                  aria-checked={color === swatch}
                  role="radio"
                  className="flex h-5 w-5 items-center justify-center rounded-full transition-transform hover:scale-110"
                  style={{ backgroundColor: swatch }}
                >
                  {color === swatch && <Check size={11} className="text-white" />}
                </button>
              ))}
            </div>
          </div>

          {/* Scope + Runtime */}
          <div className="flex flex-wrap items-center gap-4 text-xs">
            <div className="flex items-center gap-1.5">
              <span className="font-medium text-neutral-500 dark:text-neutral-400">Scope:</span>
              <div className="inline-flex rounded-md border border-neutral-200 bg-white p-0.5 dark:border-neutral-800 dark:bg-neutral-950">
                <button
                  type="button"
                  onClick={() => {
                    setScope('global');
                    setDirty(true);
                  }}
                  className={`inline-flex items-center gap-1 rounded px-2 py-0.5 text-xs ${
                    scope === 'global'
                      ? 'bg-neutral-900 text-white dark:bg-neutral-100 dark:text-neutral-900'
                      : 'text-neutral-600 hover:text-neutral-900 dark:text-neutral-400 dark:hover:text-neutral-100'
                  }`}
                >
                  <Globe size={11} />
                  <span>Global</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setScope('spaces');
                    if (spaces.length === 0 && space) setSpaces([space]);
                    setDirty(true);
                  }}
                  className={`inline-flex items-center gap-1 rounded px-2 py-0.5 text-xs ${
                    scope === 'spaces'
                      ? 'bg-neutral-900 text-white dark:bg-neutral-100 dark:text-neutral-900'
                      : 'text-neutral-600 hover:text-neutral-900 dark:text-neutral-400 dark:hover:text-neutral-100'
                  }`}
                >
                  <Layers size={11} />
                  <span>Spaces</span>
                </button>
              </div>
            </div>

            <div className="flex items-center gap-1.5">
              <span className="font-medium text-neutral-500 dark:text-neutral-400">Runtime:</span>
              <div className="inline-flex rounded-md border border-neutral-200 bg-white p-0.5 dark:border-neutral-800 dark:bg-neutral-950">
                <button
                  type="button"
                  onClick={() => {
                    setRuntime('builtin');
                    setDirty(true);
                  }}
                  className={`inline-flex items-center gap-1 rounded px-2 py-0.5 text-xs ${
                    runtime === 'builtin'
                      ? 'bg-neutral-900 text-white dark:bg-neutral-100 dark:text-neutral-900'
                      : 'text-neutral-600 hover:text-neutral-900 dark:text-neutral-400 dark:hover:text-neutral-100'
                  }`}
                >
                  <Bot size={11} />
                  <span>Built-in</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setRuntime('external');
                    setDirty(true);
                  }}
                  className={`inline-flex items-center gap-1 rounded px-2 py-0.5 text-xs ${
                    runtime === 'external'
                      ? 'bg-neutral-900 text-white dark:bg-neutral-100 dark:text-neutral-900'
                      : 'text-neutral-600 hover:text-neutral-900 dark:text-neutral-400 dark:hover:text-neutral-100'
                  }`}
                >
                  <Plug size={11} />
                  <span>External</span>
                </button>
              </div>
            </div>

            {runtime === 'external' && (
              <input
                type="text"
                value={externalEndpoint}
                onChange={(e) => {
                  setExternalEndpoint(e.target.value);
                  setDirty(true);
                }}
                placeholder="External connector URL or runtime target (reserved)"
                aria-label="External endpoint"
                className="min-w-[240px] flex-1 rounded-md border border-neutral-200 bg-white px-2.5 py-1 text-xs text-neutral-800 placeholder:text-neutral-400 focus:border-neutral-400 focus:outline-none dark:border-neutral-800 dark:bg-neutral-950 dark:text-neutral-200"
              />
            )}
          </div>

          {/* Space selector chips when scope === 'spaces' */}
          {scope === 'spaces' && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[11px] text-neutral-500 dark:text-neutral-400">Active in:</span>
              {allSpaces.map((s) => {
                const selected = spaces.includes(s.slug);
                return (
                  <button
                    key={s.slug}
                    type="button"
                    onClick={() => toggleSpace(s.slug)}
                    className={`rounded-full border px-2.5 py-0.5 text-[11px] transition-colors ${
                      selected
                        ? 'border-neutral-900 bg-neutral-900 text-white dark:border-neutral-100 dark:bg-neutral-100 dark:text-neutral-900'
                        : 'border-neutral-200 bg-white text-neutral-600 hover:border-neutral-300 dark:border-neutral-800 dark:bg-neutral-950 dark:text-neutral-400'
                    }`}
                  >
                    {s.name || s.slug}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </section>

      {/* Tabs */}
      <div className="shrink-0 border-b border-neutral-200 px-6 dark:border-neutral-800">
        <div className="mx-auto flex max-w-4xl items-center gap-1">
          <button
            type="button"
            onClick={() => setTab('instructions')}
            className={`inline-flex items-center gap-1.5 border-b-2 px-3 py-2.5 text-xs font-medium transition-colors ${
              tab === 'instructions'
                ? 'border-neutral-900 text-neutral-900 dark:border-neutral-100 dark:text-neutral-100'
                : 'border-transparent text-neutral-500 hover:text-neutral-800 dark:text-neutral-400 dark:hover:text-neutral-200'
            }`}
          >
            <FileText size={13} />
            <span>Instructions</span>
            <span className="text-[10px] font-normal text-neutral-400">AGENT.md</span>
          </button>
          <button
            type="button"
            onClick={() => setTab('memory')}
            className={`inline-flex items-center gap-1.5 border-b-2 px-3 py-2.5 text-xs font-medium transition-colors ${
              tab === 'memory'
                ? 'border-neutral-900 text-neutral-900 dark:border-neutral-100 dark:text-neutral-100'
                : 'border-transparent text-neutral-500 hover:text-neutral-800 dark:text-neutral-400 dark:hover:text-neutral-200'
            }`}
          >
            <Brain size={13} />
            <span>Memory</span>
            <span className="text-[10px] font-normal text-neutral-400">MEMORY.md</span>
          </button>
          {!isNew && (
            <button
              type="button"
              onClick={() => setTab('routines')}
              className={`inline-flex items-center gap-1.5 border-b-2 px-3 py-2.5 text-xs font-medium transition-colors ${
                tab === 'routines'
                  ? 'border-neutral-900 text-neutral-900 dark:border-neutral-100 dark:text-neutral-100'
                  : 'border-transparent text-neutral-500 hover:text-neutral-800 dark:text-neutral-400 dark:hover:text-neutral-200'
              }`}
            >
              <Clock size={13} />
              <span>Routines</span>
            </button>
          )}
          {!isNew && (
            <button
              type="button"
              onClick={() => setTab('activity')}
              className={`inline-flex items-center gap-1.5 border-b-2 px-3 py-2.5 text-xs font-medium transition-colors ${
                tab === 'activity'
                  ? 'border-neutral-900 text-neutral-900 dark:border-neutral-100 dark:text-neutral-100'
                  : 'border-transparent text-neutral-500 hover:text-neutral-800 dark:text-neutral-400 dark:hover:text-neutral-200'
              }`}
            >
              <History size={13} />
              <span>Activity</span>
              <span className="rounded-full bg-neutral-100 px-1.5 py-px text-[10px] tabular-nums text-neutral-500 dark:bg-neutral-800 dark:text-neutral-400">
                {recentSessions.length}
              </span>
            </button>
          )}
        </div>
      </div>

      {/* Tab Body */}
      <main className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
        <div className="mx-auto flex h-full max-w-4xl flex-col">
          {tab === 'instructions' && (
            <div className="flex flex-1 flex-col gap-2">
              <p className="text-xs text-neutral-500 dark:text-neutral-400">
                Stored in <code className="rounded bg-neutral-100 px-1 py-0.5 text-[11px] dark:bg-neutral-800">agents/{isNew ? '<id>' : rawId}/AGENT.md</code>. Applied whenever this agent is called in a Discussion.
              </p>
              <textarea
                value={instructions}
                onChange={(e) => {
                  setInstructions(e.target.value);
                  setDirty(true);
                }}
                placeholder="Write this agent's persona, thinking principles, and boundaries in Markdown..."
                aria-label="Agent instructions"
                className="min-h-[340px] flex-1 resize-none rounded-lg border border-neutral-200 bg-white p-4 font-mono text-[13px] leading-relaxed text-neutral-800 placeholder:text-neutral-400 focus:border-neutral-400 focus:outline-none dark:border-neutral-800 dark:bg-neutral-900/40 dark:text-neutral-200"
              />
            </div>
          )}

          {tab === 'memory' && (
            <div className="flex flex-1 flex-col gap-2">
              <p className="text-xs text-neutral-500 dark:text-neutral-400">
                Stored in <code className="rounded bg-neutral-100 px-1 py-0.5 text-[11px] dark:bg-neutral-800">agents/{isNew ? '<id>' : rawId}/MEMORY.md</code>. Durable preferences and lessons learned are automatically included on this agent's turns.
              </p>
              <textarea
                value={memory}
                onChange={(e) => {
                  setMemory(e.target.value);
                  setDirty(true);
                }}
                placeholder="# Memory&#10;&#10;- Record durable preferences, recurring patterns, and lessons learned..."
                aria-label="Agent memory"
                className="min-h-[340px] flex-1 resize-none rounded-lg border border-neutral-200 bg-white p-4 font-mono text-[13px] leading-relaxed text-neutral-800 placeholder:text-neutral-400 focus:border-neutral-400 focus:outline-none dark:border-neutral-800 dark:bg-neutral-900/40 dark:text-neutral-200"
              />
            </div>
          )}

          {tab === 'routines' && !isNew && (
            <AgentRoutinesTab agentId={rawId} currentSpace={space} spaces={allSpaces} />
          )}

          {tab === 'activity' && (
            <div className="flex flex-col gap-2">
              {recentSessions.length === 0 ? (
                <p className="py-8 text-center text-sm text-neutral-400 dark:text-neutral-500">
                  This agent hasn't participated in any Discussions yet.
                </p>
              ) : (
                <ul className="divide-y divide-neutral-200 rounded-lg border border-neutral-200 dark:divide-neutral-800 dark:border-neutral-800">
                  {recentSessions.map((s) => (
                    <li key={s.conversationId}>
                      <button
                        type="button"
                        onClick={() =>
                          navigate(
                            `/s/${encodeURIComponent(s.spaceSlug || space)}/tasks/${encodeURIComponent(s.conversationId)}`,
                          )
                        }
                        className="flex w-full items-center gap-3 px-4 py-3 text-left hover:bg-neutral-50 dark:hover:bg-neutral-900/60"
                      >
                        <MessageSquare size={14} className="shrink-0 text-neutral-400" />
                        <span className="min-w-0 flex-1 truncate text-sm font-medium text-neutral-800 dark:text-neutral-200">
                          {s.title || 'Untitled discussion'}
                        </span>
                        {s.spaceSlug && (
                          <span className="rounded bg-neutral-100 px-1.5 py-0.5 text-[11px] text-neutral-500 dark:bg-neutral-800 dark:text-neutral-400">
                            {s.spaceSlug}
                          </span>
                        )}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>
      </main>
    </div>
  );
}
