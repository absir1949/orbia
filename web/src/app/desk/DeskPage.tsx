import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, ChevronLeft, ChevronRight, Inbox, MessageSquare, PanelLeftClose, PanelLeftOpen, Plus, Sparkles, X, Zap } from 'lucide-react';
import type { ActionGate, AssistantConversationSummary, DeskStatus } from '@shared/contracts';
import { api } from '../api';
import { useCustomHeader } from '../Shell';
import { useLocalStorage } from '../hooks';
import { NotificationsBell } from '../header/NotificationsBell';
import { HEADER_ICON_BUTTON } from '../header/PageActionsMenu';
import { useToast } from '../ui/Toast';
import { ActionGateCard } from './ActionGateCard';

function formatRelative(iso: string): string {
  const diffMs = Date.now() - new Date(iso).getTime();
  const min = Math.floor(diffMs / 60_000);
  if (min < 1) return 'Just now';
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const days = Math.floor(hr / 24);
  return `${days}d ago`;
}

const ACTIVE_COLUMNS: ReadonlyArray<{
  key: Exclude<DeskStatus, 'done'>;
  title: string;
  emptyText: string;
  accentClass: string;
}> = [
  {
    key: 'inbox',
    title: 'Inbox',
    emptyText: 'Capture tasks or ideas for later',
    accentClass: 'bg-neutral-100/70 border-neutral-200/80 dark:bg-white/[0.025] dark:border-white/10',
  },
  {
    key: 'needs_you',
    title: 'Needs You',
    emptyText: 'Nothing waiting for your input',
    accentClass: 'bg-amber-50/40 border-amber-200/60 dark:bg-amber-950/15 dark:border-amber-900/40',
  },
  {
    key: 'to_review',
    title: 'To Review',
    emptyText: 'No finished deliverables waiting',
    accentClass: 'bg-neutral-100/80 border-neutral-200/80 dark:bg-white/[0.03] dark:border-white/10',
  },
  {
    key: 'running',
    title: 'Running',
    emptyText: 'No active background runs',
    accentClass: 'bg-neutral-100/80 border-neutral-200/80 dark:bg-white/[0.03] dark:border-white/10',
  },
];

/**
 * Global & Space Desk (`/s/:space/desk`): unified workbench of Inbox items,
 * active Discussions, and Agent tasks across all spaces (default) or the current space.
 *
 * Column order:
 *   1. Inbox (capture for later)  2. Needs You  3. To Review  4. Running  5. Done (collapsed)
 */
export function DeskPage() {
  const { space = '' } = useParams<{ space: string }>();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const toast = useToast();
  const chrome = useCustomHeader();
  const [scope, setScope] = useLocalStorage<'all' | 'space'>('orbia:desk-scope', 'all');
  const [inboxDraft, setInboxDraft] = useState('');
  const inboxInputRef = useRef<HTMLInputElement>(null);
  const [doneExpanded, setDoneExpanded] = useState(false);
  const [activeGateModal, setActiveGateModal] = useState<{
    gate: ActionGate;
    conversationId: string;
    sourceTitle: string;
    sourceKind: 'discussion' | 'session' | 'steward';
  } | null>(null);

  const agentsQuery = useQuery({
    queryKey: ['agents'],
    queryFn: () => api.listAgents(),
    staleTime: 60_000,
  });
  const agentMap = useMemo(
    () => new Map((agentsQuery.data?.items ?? []).map((a) => [a.id, a])),
    [agentsQuery.data],
  );

  useEffect(() => {
    if (!activeGateModal) return;
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') setActiveGateModal(null);
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeGateModal]);

  const resolveGate = useMutation({
    mutationFn: ({ gateId, actionId, note }: { gateId: string; actionId: string; note: string }) =>
      api.resolveActionGate(gateId, { actionId, ...(note ? { note } : {}) }),
    onSuccess: () => {
      setActiveGateModal(null);
      void queryClient.invalidateQueries({ queryKey: ['assistant', 'conversations', space] });
      void queryClient.invalidateQueries({ queryKey: ['assistant', 'conversations'] });
      toast('Decision recorded');
    },
    onError: (err) => toast(err instanceof Error ? err.message : 'Failed to resolve decision', 'error'),
  });

  const spacesQuery = useQuery({
    queryKey: ['spaces'],
    queryFn: () => (typeof api.listSpaces === 'function' ? api.listSpaces() : Promise.resolve({ spaces: [] })),
    staleTime: 60_000,
  });
  const spaceNameMap = useMemo(
    () => new Map((spacesQuery.data?.spaces ?? []).map((s) => [s.slug, s.name])),
    [spacesQuery.data],
  );
  const currentSpaceLabel = spaceNameMap.get(space) ?? space;

  const deskQuery = useQuery({
    queryKey: scope === 'all' ? ['assistant', 'conversations', 'all'] : ['assistant', 'conversations', space],
    queryFn: () =>
      scope === 'all' && typeof api.listAllDeskItems === 'function'
        ? api.listAllDeskItems()
        : api.listSpaceDeskItems(space),
    enabled: Boolean(space),
    refetchInterval: 10_000,
  });

  const createInboxItem = useMutation({
    mutationFn: (title: string) =>
      api.createDeskItem({
        title,
        space,
        deskStatus: 'inbox',
      }),
    onSuccess: () => {
      setInboxDraft('');
      void queryClient.invalidateQueries({ queryKey: ['assistant', 'conversations'] });
    },
    onError: (err) => {
      toast(err instanceof Error ? err.message : 'Failed to add item', 'error');
    },
  });

  const updateStatus = useMutation({
    mutationFn: ({ id, deskStatus }: { id: string; deskStatus: DeskStatus }) =>
      api.updateAssistantConversation(id, { deskStatus }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['assistant', 'conversations', space] });
      void queryClient.invalidateQueries({ queryKey: ['assistant', 'conversations'] });
    },
    onError: (err) => {
      toast(err instanceof Error ? err.message : 'Failed to update status', 'error');
    },
  });

  const grouped = useMemo(() => {
    const map: Record<DeskStatus, AssistantConversationSummary[]> = {
      inbox: [],
      needs_you: [],
      to_review: [],
      running: [],
      done: [],
    };
    for (const item of deskQuery.data?.items ?? []) {
      if (item.kind === 'steward') continue;
      if (scope === 'space' && item.spaceSlug && item.spaceSlug !== space) continue;
      const status: DeskStatus = item.activeRunId ? 'running' : (item.deskStatus ?? 'needs_you');
      map[status].push(item);
    }
    return map;
  }, [deskQuery.data, scope, space]);

  const openThread = (conversationId: string, itemSpace?: string | null) => {
    const targetSpace = itemSpace || space;
    navigate(`/s/${encodeURIComponent(targetSpace)}/desk/${encodeURIComponent(conversationId)}`);
  };

  const openNewDiscussion = () => {
    navigate(`/s/${encodeURIComponent(space)}/desk/new`);
  };

  const handleInboxSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const title = inboxDraft.trim();
    if (!title || createInboxItem.isPending) return;
    createInboxItem.mutate(title);
  };

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col bg-neutral-50/60 dark:bg-neutral-950">
      {/* Merged single-row header */}
      <header className="relative z-30 flex h-12 shrink-0 items-center justify-between gap-3 border-b border-neutral-200/80 bg-white/95 px-2.5 backdrop-blur dark:border-white/10 dark:bg-neutral-950/95">
        <div className="flex min-w-0 items-center gap-2">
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
          <h1 className="shrink-0 text-[14px] font-semibold tracking-tight text-neutral-900 dark:text-neutral-100">Desk</h1>
          <div
            role="group"
            aria-label="Desk scope"
            className="inline-flex shrink-0 items-center rounded-lg bg-neutral-100 p-0.5 text-xs dark:bg-white/[0.06]"
          >
            <button
              type="button"
              onClick={() => setScope('all')}
              className={`rounded-md px-2.5 py-1 font-medium transition-colors ${
                scope === 'all'
                  ? 'bg-white text-neutral-900 shadow-2xs dark:bg-neutral-800 dark:text-white'
                  : 'text-neutral-500 hover:text-neutral-800 dark:text-neutral-400 dark:hover:text-neutral-200'
              }`}
            >
              All
            </button>
            <button
              type="button"
              onClick={() => setScope('space')}
              className={`max-w-[140px] truncate rounded-md px-2.5 py-1 font-medium transition-colors ${
                scope === 'space'
                  ? 'bg-white text-neutral-900 shadow-2xs dark:bg-neutral-800 dark:text-white'
                  : 'text-neutral-500 hover:text-neutral-800 dark:text-neutral-400 dark:hover:text-neutral-200'
              }`}
            >
              {currentSpaceLabel}
            </button>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            onClick={openNewDiscussion}
            className="inline-flex shrink-0 items-center gap-1.5 rounded-md bg-neutral-900 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-neutral-700 dark:bg-white dark:text-neutral-900 dark:hover:bg-neutral-200"
          >
            <Plus className="h-3.5 w-3.5" />
            New Discussion
          </button>
          {chrome && <NotificationsBell />}
        </div>
      </header>

      {/* Columns */}
      <div className="min-h-0 flex-1 overflow-auto p-5">
        {deskQuery.isLoading ? (
          <div className="p-4 text-sm text-neutral-400">Loading Desk…</div>
        ) : (
          <div className="flex min-h-full items-start gap-3.5">
            {ACTIVE_COLUMNS.map((col) => {
              const items = grouped[col.key];
              return (
                <div
                  key={col.key}
                  className={`flex min-w-[250px] flex-1 flex-col rounded-xl border p-2.5 ${col.accentClass}`}
                >
                  <div className="mb-2.5 flex items-center justify-between px-1.5">
                    <span className="text-xs font-semibold text-neutral-700 dark:text-neutral-200">{col.title}</span>
                    <span className="text-[11px] font-medium text-neutral-400">{items.length}</span>
                  </div>

                  {col.key === 'inbox' && (
                    <form onSubmit={handleInboxSubmit} className="mb-2.5">
                      <div className="flex items-center gap-1.5 rounded-lg border border-neutral-200/90 bg-white px-2.5 py-1.5 focus-within:border-neutral-400 dark:border-white/10 dark:bg-neutral-900 dark:focus-within:border-white/30">
                        <Plus className="h-3.5 w-3.5 shrink-0 text-neutral-400" />
                        <input
                          ref={inboxInputRef}
                          type="text"
                          value={inboxDraft}
                          onChange={(e) => setInboxDraft(e.target.value)}
                          placeholder={`Add to ${currentSpaceLabel}…`}
                          disabled={createInboxItem.isPending}
                          className="min-w-0 flex-1 bg-transparent text-xs text-neutral-900 outline-none placeholder:text-neutral-400 dark:text-neutral-100"
                        />
                      </div>
                    </form>
                  )}

                  {items.length === 0 ? (
                    <div className="px-2 py-6 text-center text-xs text-neutral-400 dark:text-neutral-500">
                      {col.emptyText}
                    </div>
                  ) : (
                    <div className="flex flex-col gap-2">
                      {items.map((item) => {
                        const gate = item.pendingGate ?? null;
                        const gateAgent = gate ? (agentMap.get(gate.agentId ?? 'host') ?? null) : null;
                        const gateAgentName = gateAgent?.name ?? (gate?.agentId || 'Host');
                        const gateAgentColor = gateAgent?.color ?? '#2563eb';
                        const sourceTitle = item.title || (item.kind === 'session' ? 'Routine task' : 'Untitled discussion');
                        const handleCardClick = () => {
                          if (gate) {
                            setActiveGateModal({
                              gate,
                              conversationId: item.conversationId,
                              sourceTitle,
                              sourceKind: item.kind ?? 'discussion',
                            });
                          } else {
                            openThread(item.conversationId, item.spaceSlug);
                          }
                        };
                        return (
                        <div
                          key={item.conversationId}
                          onClick={handleCardClick}
                          role="button"
                          tabIndex={0}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault();
                              handleCardClick();
                            }
                          }}
                          className={`group cursor-pointer rounded-lg border p-3 shadow-[0_1px_2px_rgb(0_0_0/0.03)] transition-colors ${
                            gate
                              ? 'border-amber-300/80 bg-white hover:border-amber-400 dark:border-amber-500/35 dark:bg-neutral-900 dark:hover:border-amber-400/60'
                              : 'border-neutral-200/90 bg-white hover:border-neutral-400 dark:border-white/10 dark:bg-neutral-900 dark:hover:border-white/25'
                          }`}
                        >
                          <div className="mb-1.5 flex items-center justify-between gap-2 text-[11px] text-neutral-400">
                            {gate ? (
                              <div className="flex min-w-0 items-center gap-2">
                                <span className="inline-flex shrink-0 items-center gap-1 font-semibold text-amber-700 dark:text-amber-300">
                                  <Sparkles className="h-3 w-3" />
                                  Approval
                                </span>
                                <span className="inline-flex min-w-0 items-center gap-1 truncate text-neutral-600 dark:text-neutral-300">
                                  <span
                                    className="h-1.5 w-1.5 shrink-0 rounded-full"
                                    style={{ backgroundColor: gateAgentColor }}
                                    aria-hidden="true"
                                  />
                                  <span className="truncate">{gateAgentName}</span>
                                </span>
                              </div>
                            ) : (
                              <div className="flex min-w-0 items-center gap-1.5">
                                <span className="inline-flex shrink-0 items-center gap-1 font-medium text-neutral-500 dark:text-neutral-400">
                                  {col.key === 'inbox' ? (
                                    <Inbox className="h-3 w-3 text-neutral-400" />
                                  ) : item.kind === 'session' ? (
                                    <Zap className="h-3 w-3 text-emerald-600" />
                                  ) : (
                                    <MessageSquare className="h-3 w-3 text-blue-600" />
                                  )}
                                  {col.key === 'inbox' ? 'Inbox' : item.kind === 'session' ? 'Task' : 'Discussion'}
                                </span>
                                {scope === 'all' && item.spaceSlug && (
                                  <span className="truncate rounded bg-neutral-100 px-1.5 py-px text-[10.5px] font-medium text-neutral-500 dark:bg-white/[0.07] dark:text-neutral-400">
                                    {spaceNameMap.get(item.spaceSlug) ?? item.spaceSlug}
                                  </span>
                                )}
                              </div>
                            )}
                            <span className="shrink-0">{formatRelative(item.updatedAt)}</span>
                          </div>
                          <div className="line-clamp-2 text-[13px] font-medium leading-snug text-neutral-900 dark:text-neutral-100">
                            {gate ? gate.title : (item.title || 'Untitled discussion')}
                          </div>
                          {gate?.summary && (
                            <p className="mt-1 line-clamp-2 text-[11.5px] leading-snug text-neutral-500 dark:text-neutral-400">
                              {gate.summary.replace(/[#>*_`]/g, '').trim()}
                            </p>
                          )}
                          <div className="mt-2.5 flex items-center justify-between gap-2 text-[11px] text-neutral-400">
                            <span className="min-w-0 truncate">
                              {gate
                                ? `From: ${sourceTitle}`
                                : (item.linkedPageIds?.length ?? 0) > 0
                                  ? `${item.linkedPageIds!.length} linked doc${item.linkedPageIds!.length > 1 ? 's' : ''}`
                                  : 'No linked docs'}
                            </span>
                            <div className="flex items-center gap-1 opacity-0 transition-opacity group-hover:opacity-100">
                              {col.key !== 'running' && (
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    updateStatus.mutate({ id: item.conversationId, deskStatus: 'done' });
                                  }}
                                  className="inline-flex items-center gap-1 rounded border border-neutral-200 bg-neutral-50 px-1.5 py-0.5 text-[11px] font-medium text-neutral-600 hover:bg-neutral-100 hover:text-neutral-900 dark:border-white/15 dark:bg-white/5 dark:text-neutral-300"
                                >
                                  <Check className="h-3 w-3" />
                                  Done
                                </button>
                              )}
                            </div>
                          </div>
                        </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}

            {/* Done column — collapsed by default on the right */}
            {!doneExpanded ? (
              <button
                type="button"
                onClick={() => setDoneExpanded(true)}
                title="Expand Done"
                className="flex w-11 shrink-0 flex-col items-center gap-2.5 rounded-xl border border-neutral-200/80 bg-neutral-100/80 py-3 text-neutral-500 transition-colors hover:bg-neutral-200/70 hover:text-neutral-800 dark:border-white/10 dark:bg-white/[0.03] dark:text-neutral-400 dark:hover:bg-white/[0.07]"
              >
                <ChevronLeft className="h-3.5 w-3.5" />
                <span
                  className="text-xs font-semibold tracking-wide"
                  style={{ writingMode: 'vertical-rl' }}
                >
                  Done ({grouped.done.length})
                </span>
              </button>
            ) : (
              <div className="flex w-[260px] shrink-0 flex-col rounded-xl border border-neutral-200/80 bg-neutral-100/70 p-2.5 dark:border-white/10 dark:bg-white/[0.03]">
                <div className="mb-2.5 flex items-center justify-between px-1.5">
                  <span className="text-xs font-semibold text-neutral-500 dark:text-neutral-400">
                    Done ({grouped.done.length})
                  </span>
                  <button
                    type="button"
                    onClick={() => setDoneExpanded(false)}
                    className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[11px] text-neutral-500 hover:bg-neutral-200/70 hover:text-neutral-800 dark:hover:bg-white/10"
                  >
                    Collapse
                    <ChevronRight className="h-3 w-3" />
                  </button>
                </div>
                {grouped.done.length === 0 ? (
                  <div className="px-2 py-6 text-center text-xs text-neutral-400">No completed items yet</div>
                ) : (
                  <div className="flex flex-col gap-2">
                    {grouped.done.map((item) => (
                      <div
                        key={item.conversationId}
                        onClick={() => openThread(item.conversationId, item.spaceSlug)}
                        role="button"
                        tabIndex={0}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            openThread(item.conversationId, item.spaceSlug);
                          }
                        }}
                        className="cursor-pointer rounded-lg border border-neutral-200/70 bg-white/75 p-2.5 opacity-80 transition-opacity hover:opacity-100 dark:border-white/10 dark:bg-neutral-900/70"
                      >
                        <div className="mb-1 flex items-center justify-between text-[11px] text-neutral-400">
                          <span>Done</span>
                          <span>{formatRelative(item.updatedAt)}</span>
                        </div>
                        <div className="line-clamp-2 text-[13px] font-medium text-neutral-700 dark:text-neutral-300">
                          {item.title || 'Untitled discussion'}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Direct Approval Modal — decide without entering a chat thread */}
      {activeGateModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-xs"
          onClick={() => setActiveGateModal(null)}
        >
          <div
            className="w-full max-w-xl rounded-2xl border border-neutral-200 bg-white p-4 shadow-2xl dark:border-neutral-700 dark:bg-neutral-900"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-2 pb-2">
              <div className="flex min-w-0 items-center gap-2 text-xs text-neutral-500 dark:text-neutral-400">
                {(() => {
                  const ag = agentMap.get(activeGateModal.gate.agentId ?? 'host');
                  return (
                    <span className="inline-flex shrink-0 items-center gap-1.5 font-medium text-neutral-700 dark:text-neutral-200">
                      <span
                        className="h-2 w-2 rounded-full"
                        style={{ backgroundColor: ag?.color ?? '#2563eb' }}
                        aria-hidden="true"
                      />
                      {ag?.name ?? (activeGateModal.gate.agentId || 'Host')}
                    </span>
                  );
                })()}
                <span className="text-neutral-300 dark:text-neutral-700">·</span>
                <span className="truncate">
                  {activeGateModal.sourceKind === 'session' ? 'Task: ' : 'From: '}
                  {activeGateModal.sourceTitle}
                </span>
              </div>
              <button
                type="button"
                onClick={() => setActiveGateModal(null)}
                aria-label="Close"
                className="shrink-0 rounded p-1 text-neutral-400 hover:bg-neutral-100 hover:text-neutral-700 dark:hover:bg-neutral-800"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <ActionGateCard
              gate={activeGateModal.gate}
              resolving={resolveGate.isPending}
              onOpenPage={(pid) => {
                setActiveGateModal(null);
                navigate(`/s/${encodeURIComponent(space)}/p/${encodeURIComponent(pid)}`);
              }}
              onResolve={(gateId, action, note) =>
                resolveGate.mutate({ gateId, actionId: action.id, note })
              }
            />
            <div className="flex justify-end pt-1">
              <button
                type="button"
                onClick={() => {
                  const id = activeGateModal.conversationId;
                  setActiveGateModal(null);
                  openThread(id);
                }}
                className="text-[11px] text-neutral-400 hover:text-neutral-700 dark:hover:text-neutral-200"
              >
                Open full thread →
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
