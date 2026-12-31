import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, ChevronDown, ChevronLeft, ChevronRight, CircleDashed, Clock, FileText, PanelLeftClose, PanelLeftOpen, Plus, Sparkles, X } from 'lucide-react';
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
  key: Exclude<DeskStatus, 'waiting' | 'done'>;
  title: string;
  emptyText: string;
  dotClass: string;
}> = [
  {
    key: 'inbox',
    title: 'Inbox',
    emptyText: 'No tasks yet',
    dotClass: 'bg-neutral-400',
  },
  {
    key: 'needs_you',
    title: 'Needs You',
    emptyText: 'All caught up',
    dotClass: 'bg-amber-500',
  },
  {
    key: 'to_review',
    title: 'To Review',
    emptyText: 'Nothing to review',
    dotClass: 'bg-blue-500',
  },
  {
    key: 'running',
    title: 'Running',
    emptyText: 'No active runs',
    dotClass: 'bg-emerald-500 animate-pulse',
  },
];

/** Allowed drag transitions: Inbox is capture-only (never a drop target); active cards move to Waiting instead of back to Inbox. */
function canMoveToStatus(from: DeskStatus, to: DeskStatus): boolean {
  if (from === to || to === 'inbox' || to === 'running' || from === 'running') return false;
  if (from === 'inbox') return to === 'needs_you' || to === 'done';
  if (from === 'needs_you') return to === 'waiting' || to === 'done';
  if (from === 'to_review') return to === 'needs_you' || to === 'waiting' || to === 'done';
  if (from === 'waiting') return to === 'needs_you' || to === 'done';
  return false;
}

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
  const [newTaskOpen, setNewTaskOpen] = useState(false);
  const [newTaskTitle, setNewTaskTitle] = useState('');
  const [newTaskNotes, setNewTaskNotes] = useState('');
  const [newTaskSpace, setNewTaskSpace] = useState(space);
  const [newTaskAgentId, setNewTaskAgentId] = useState<string>('host');
  const [spaceMenuOpen, setSpaceMenuOpen] = useState(false);
  const [agentMenuOpen, setAgentMenuOpen] = useState(false);
  const [draggingItem, setDraggingItem] = useState<{
    id: string;
    from: DeskStatus;
    anchorLeft: number;
    anchorTop: number;
  } | null>(null);
  const draggingRef = useRef<{ id: string; from: DeskStatus } | null>(null);
  const [dragOverCol, setDragOverCol] = useState<DeskStatus | null>(null);
  const newTaskTitleRef = useRef<HTMLInputElement>(null);
  const [waitingExpanded, setWaitingExpanded] = useState(false);
  const [doneExpanded, setDoneExpanded] = useState(false);
  const [activeGateModal, setActiveGateModal] = useState<{
    gate: ActionGate;
    conversationId: string;
    sourceTitle: string;
    sourceKind: 'discussion' | 'session' | 'steward';
  } | null>(null);

  useEffect(() => {
    setNewTaskSpace(space);
  }, [space]);

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      if (e.key.toLowerCase() !== 'c') return;
      if (newTaskOpen || activeGateModal) return;
      const target = e.target as HTMLElement | null;
      if (target && (target.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"]') || target.isContentEditable)) {
        return;
      }
      e.preventDefault();
      setNewTaskSpace(space);
      setNewTaskOpen(true);
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [newTaskOpen, activeGateModal, space]);

  useEffect(() => {
    if (!newTaskOpen) {
      setSpaceMenuOpen(false);
      setAgentMenuOpen(false);
      return;
    }
    newTaskTitleRef.current?.focus();
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        if (spaceMenuOpen) setSpaceMenuOpen(false);
        else if (agentMenuOpen) setAgentMenuOpen(false);
        else setNewTaskOpen(false);
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [newTaskOpen, spaceMenuOpen, agentMenuOpen]);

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

  const createTask = useMutation({
    mutationFn: (body: {
      title: string;
      space: string;
      deskStatus: 'inbox' | 'needs_you';
      openAfter?: boolean;
      initialNotes?: string;
      agentId?: string;
    }) =>
      api.createDeskItem({
        title: body.title,
        space: body.space,
        deskStatus: body.deskStatus,
      }),
    onSuccess: (created, vars) => {
      setNewTaskOpen(false);
      setNewTaskTitle('');
      setNewTaskNotes('');
      void queryClient.invalidateQueries({ queryKey: ['assistant', 'conversations'] });
      if (vars.openAfter) {
        const autoSendMessage = vars.initialNotes ? `${vars.title}\n\n${vars.initialNotes}` : vars.title;
        navigate(`/s/${encodeURIComponent(created.spaceSlug || vars.space)}/tasks/${encodeURIComponent(created.conversationId)}`, {
          state: {
            initialAgentId: vars.agentId || 'host',
            autoSendMessage,
          },
        });
      }
    },
    onError: (err) => {
      toast(err instanceof Error ? err.message : 'Failed to create task', 'error');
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
      waiting: [],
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
    navigate(`/s/${encodeURIComponent(targetSpace)}/tasks/${encodeURIComponent(conversationId)}`);
  };

  const openNewTaskModal = () => {
    setNewTaskSpace(space);
    setNewTaskOpen(true);
  };

  const submitNewTask = (mode: 'inbox' | 'discuss') => {
    const title = newTaskTitle.trim();
    const notes = newTaskNotes.trim();
    const targetSpace = newTaskSpace || space;
    if (!title || createTask.isPending) return;
    if (mode === 'discuss') {
      createTask.mutate({
        title,
        space: targetSpace,
        deskStatus: 'needs_you',
        openAfter: true,
        initialNotes: notes || undefined,
        agentId: newTaskAgentId,
      });
    } else {
      createTask.mutate({
        title,
        space: targetSpace,
        deskStatus: 'inbox',
      });
    }
  };

  const clearDragState = () => {
    draggingRef.current = null;
    setDraggingItem(null);
    setDragOverCol(null);
  };

  const handleDropToColumn = (targetStatus: DeskStatus) => {
    const active = draggingRef.current ?? draggingItem;
    clearDragState();
    if (!active) return;
    if (!canMoveToStatus(active.from, targetStatus)) return;
    updateStatus.mutate({ id: active.id, deskStatus: targetStatus });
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
          <h1 className="shrink-0 text-[14px] font-semibold tracking-tight text-neutral-900 dark:text-neutral-100">Tasks</h1>
          <div
            role="group"
            aria-label="Tasks scope"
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
            onClick={openNewTaskModal}
            title="New Task (C)"
            className="inline-flex shrink-0 items-center gap-1.5 rounded-md bg-neutral-900 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-neutral-700 dark:bg-white dark:text-neutral-900 dark:hover:bg-neutral-200"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>New Task</span>
            <kbd aria-hidden="true" className="ml-0.5 rounded bg-white/15 px-1 py-px font-mono text-[10px] leading-tight text-white/80 dark:bg-black/10 dark:text-neutral-600">
              C
            </kbd>
          </button>
          {chrome && <NotificationsBell />}
        </div>
      </header>

      {/* Columns — borderless Linear-style board */}
      <div className="min-h-0 flex-1 overflow-auto bg-[#fafafa] px-5 py-4 dark:bg-neutral-950">
        {deskQuery.isLoading ? (
          <div className="p-4 text-sm text-neutral-400">Loading Tasks…</div>
        ) : (
          <div className="flex min-h-full items-stretch gap-5">
            {ACTIVE_COLUMNS.map((col) => {
              const items = grouped[col.key];
              const canDropHere = Boolean(draggingItem && canMoveToStatus(draggingItem.from, col.key));
              const isDropTarget = canDropHere && dragOverCol === col.key;
              return (
                <div
                  key={col.key}
                  onDragEnter={(e) => {
                    if (!canDropHere) return;
                    e.preventDefault();
                    e.dataTransfer.dropEffect = 'move';
                    if (dragOverCol !== col.key) setDragOverCol(col.key);
                  }}
                  onDragOver={(e) => {
                    if (!canDropHere) return;
                    e.preventDefault();
                    e.dataTransfer.dropEffect = 'move';
                    if (dragOverCol !== col.key) setDragOverCol(col.key);
                  }}
                  onDragLeave={(e) => {
                    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
                    if (dragOverCol === col.key) setDragOverCol(null);
                  }}
                  onDrop={(e) => {
                    if (!canDropHere) return;
                    e.preventDefault();
                    e.stopPropagation();
                    handleDropToColumn(col.key);
                  }}
                  className={`flex min-w-[252px] flex-1 flex-col rounded-xl transition-colors ${
                    isDropTarget ? 'bg-neutral-200/50 ring-1 ring-neutral-900/15 dark:bg-white/[0.05] dark:ring-white/25' : ''
                  }`}
                >
                  {/* Column header */}
                  <div className="mb-3 flex items-center justify-between px-1">
                    <div className="flex items-center gap-2">
                      {col.key === 'inbox' ? (
                        <CircleDashed className="h-3.5 w-3.5 text-neutral-400" />
                      ) : (
                        <span className={`h-2 w-2 rounded-full ${col.dotClass}`} aria-hidden="true" />
                      )}
                      <span className="text-[12.5px] font-medium text-neutral-700 dark:text-neutral-200">{col.title}</span>
                      {items.length > 0 && (
                        <span className="text-[11.5px] tabular-nums text-neutral-400 dark:text-neutral-500">
                          {items.length}
                        </span>
                      )}
                    </div>
                    {col.key === 'inbox' && (
                      <button
                        type="button"
                        onClick={openNewTaskModal}
                        title="Add task to Inbox (C)"
                        aria-label="Add task to Inbox"
                        className="rounded-md p-1 text-neutral-400 transition-colors hover:bg-neutral-200/70 hover:text-neutral-800 dark:hover:bg-white/10 dark:hover:text-neutral-200"
                      >
                        <Plus className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>

                  {items.length === 0 ? (
                    <div className="flex min-h-[120px] items-center justify-center rounded-xl border border-dashed border-neutral-200/70 px-3 text-center text-xs text-neutral-400/80 dark:border-white/[0.07] dark:text-neutral-600">
                      {col.emptyText}
                    </div>
                  ) : (
                    <div className="flex flex-col gap-2">
                      {items.map((item) => {
                        const gate = item.pendingGate ?? null;
                        const gateAgent = gate ? (agentMap.get(gate.agentId ?? 'host') ?? null) : null;
                        const gateAgentName = gateAgent?.name ?? (gate?.agentId || 'Host');
                        const gateAgentColor = gateAgent?.color ?? '#2563eb';
                        const sourceTitle = item.title || (item.kind === 'session' ? 'Routine task' : 'Untitled task');
                        const linkedCount = item.linkedPageIds?.length ?? 0;
                        const spaceLabel = scope === 'all' && item.spaceSlug ? (spaceNameMap.get(item.spaceSlug) ?? item.spaceSlug) : null;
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
                            draggable={col.key !== 'running'}
                            onDragStart={(e) => {
                              e.dataTransfer.effectAllowed = 'move';
                              e.dataTransfer.setData('text/plain', item.conversationId);
                              const rect = e.currentTarget.getBoundingClientRect();
                              const panelWidth = 264;
                              const panelHeight = 256;
                              const anchorLeft = Math.min(rect.right + 16, window.innerWidth - panelWidth - 16);
                              const idealTop = rect.top + rect.height / 2 - panelHeight / 2;
                              const anchorTop = Math.max(64, Math.min(idealTop, window.innerHeight - panelHeight - 16));
                              draggingRef.current = { id: item.conversationId, from: col.key };
                              setDraggingItem({ id: item.conversationId, from: col.key, anchorLeft, anchorTop });
                            }}
                            onDragEnd={clearDragState}
                            onClick={handleCardClick}
                            role="button"
                            tabIndex={0}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' || e.key === ' ') {
                                e.preventDefault();
                                handleCardClick();
                              }
                            }}
                            className={`group cursor-pointer rounded-xl bg-white px-3.5 py-3 shadow-[0_1px_2px_rgba(0,0,0,0.03)] ring-1 transition-all duration-150 hover:shadow-[0_4px_12px_rgba(0,0,0,0.06)] dark:bg-neutral-900/90 ${
                              draggingItem?.id === item.conversationId ? 'opacity-35' : ''
                            } ${
                              gate
                                ? 'ring-amber-400/60 hover:ring-amber-500/80 dark:ring-amber-500/40 dark:hover:ring-amber-400/70'
                                : 'ring-black/[0.06] hover:ring-black/[0.14] dark:ring-white/[0.08] dark:hover:ring-white/[0.18]'
                            }`}
                          >
                            {gate && (
                              <div className="mb-1.5 flex items-center gap-2 text-[11px]">
                                <span className="inline-flex shrink-0 items-center gap-1 font-semibold text-amber-600 dark:text-amber-400">
                                  <Sparkles className="h-3 w-3" />
                                  Approval
                                </span>
                                <span className="inline-flex min-w-0 items-center gap-1 truncate text-neutral-500 dark:text-neutral-400">
                                  <span
                                    className="h-1.5 w-1.5 shrink-0 rounded-full"
                                    style={{ backgroundColor: gateAgentColor }}
                                    aria-hidden="true"
                                  />
                                  <span className="truncate">{gateAgentName}</span>
                                </span>
                              </div>
                            )}

                            <div className="line-clamp-2 text-[13.5px] font-medium leading-[1.45] text-neutral-900 dark:text-neutral-100">
                              {gate ? gate.title : (item.title || 'Untitled task')}
                            </div>

                            {gate?.summary && (
                              <p className="mt-1 line-clamp-2 text-[12px] leading-snug text-neutral-500 dark:text-neutral-400">
                                {gate.summary.replace(/[#>*_`]/g, '').trim()}
                              </p>
                            )}

                            {item.deliveryLinks && item.deliveryLinks.length > 0 && (
                              <div className="mt-2 flex flex-wrap items-center gap-1">
                                {item.deliveryLinks.slice(0, 3).map((link, idx) => {
                                  const dotClass =
                                    link.kind === 'pr'
                                      ? link.status === 'merged'
                                        ? 'bg-purple-500'
                                        : 'bg-violet-500'
                                      : link.kind === 'issue'
                                        ? link.status === 'closed'
                                          ? 'bg-neutral-400'
                                          : 'bg-emerald-500'
                                        : link.status === 'running'
                                          ? 'animate-pulse bg-blue-500'
                                          : 'bg-sky-400';
                                  return (
                                    <span
                                      key={`${link.kind}-${link.refId || link.label}-${idx}`}
                                      title={link.refId || link.url || link.label}
                                      className="inline-flex max-w-[130px] items-center gap-1 truncate rounded-md bg-neutral-100/90 px-1.5 py-0.5 font-mono text-[10.5px] font-medium text-neutral-600 dark:bg-white/[0.06] dark:text-neutral-300"
                                    >
                                      <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${dotClass}`} />
                                      <span className="truncate">{link.label}</span>
                                    </span>
                                  );
                                })}
                                {item.deliveryLinks.length > 3 && (
                                  <span className="text-[10px] text-neutral-400">+{item.deliveryLinks.length - 3}</span>
                                )}
                              </div>
                            )}

                            <div className="mt-2.5 flex items-center justify-between gap-2 text-[11px] text-neutral-400 dark:text-neutral-500">
                              <div className="flex min-w-0 items-center gap-1.5">
                                {spaceLabel && (
                                  <span className="truncate rounded-md bg-neutral-100 px-1.5 py-0.5 text-[10.5px] font-medium text-neutral-600 dark:bg-white/[0.07] dark:text-neutral-300">
                                    {spaceLabel}
                                  </span>
                                )}
                                {linkedCount > 0 && !gate && (
                                  <span className="inline-flex shrink-0 items-center gap-1 text-[11px] text-neutral-400 dark:text-neutral-500">
                                    <FileText className="h-3 w-3" />
                                    {linkedCount}
                                  </span>
                                )}
                                {gate && <span className="truncate">From: {sourceTitle}</span>}
                              </div>
                              <span className="shrink-0 tabular-nums">{formatRelative(item.updatedAt)}</span>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}

            {/* Waiting column — only shown when there are waiting items (or expanded); dragging uses the floating bottom dock */}
            {(grouped.waiting.length > 0 || waitingExpanded) && (
              !waitingExpanded ? (
                <button
                  type="button"
                  onClick={() => setWaitingExpanded(true)}
                  title="Expand Waiting"
                  className="flex w-11 shrink-0 flex-col items-center gap-2.5 rounded-xl border border-violet-200/80 bg-violet-50/50 py-3 text-violet-700 transition-colors hover:bg-violet-100/70 dark:border-violet-900/50 dark:bg-violet-950/20 dark:text-violet-300 dark:hover:bg-violet-950/40"
                >
                  <ChevronLeft className="h-3.5 w-3.5" />
                  <span
                    className="text-xs font-semibold tracking-wide"
                    style={{ writingMode: 'vertical-rl' }}
                  >
                    Waiting ({grouped.waiting.length})
                  </span>
                </button>
              ) : (
                <div className="flex w-[260px] shrink-0 flex-col rounded-xl border border-violet-200/70 bg-violet-50/30 p-2.5 dark:border-violet-900/40 dark:bg-violet-950/15">
                  <div className="mb-2.5 flex items-center justify-between px-1.5">
                    <span className="text-xs font-semibold text-violet-700 dark:text-violet-300">
                      Waiting ({grouped.waiting.length})
                    </span>
                    <button
                      type="button"
                      onClick={() => setWaitingExpanded(false)}
                      className="inline-flex items-center gap-0.5 text-[11px] text-neutral-400 hover:text-neutral-700 dark:hover:text-neutral-200"
                    >
                      Collapse
                      <ChevronRight className="h-3 w-3" />
                    </button>
                  </div>
                  {grouped.waiting.length === 0 ? (
                    <div className="px-2 py-6 text-center text-xs text-neutral-400">No waiting tasks</div>
                  ) : (
                    <div className="flex flex-col gap-2">
                      {grouped.waiting.map((item) => (
                        <div
                          key={item.conversationId}
                          draggable
                          onDragStart={(e) => {
                            e.dataTransfer.effectAllowed = 'move';
                            e.dataTransfer.setData('text/plain', item.conversationId);
                            const rect = e.currentTarget.getBoundingClientRect();
                            const panelWidth = 264;
                            const panelHeight = 140;
                            const anchorLeft = Math.min(rect.right + 16, window.innerWidth - panelWidth - 16);
                            const anchorTop = Math.max(64, Math.min(rect.top, window.innerHeight - panelHeight - 16));
                            draggingRef.current = { id: item.conversationId, from: 'waiting' };
                            setDraggingItem({ id: item.conversationId, from: 'waiting', anchorLeft, anchorTop });
                          }}
                          onDragEnd={clearDragState}
                          onClick={() => openThread(item.conversationId, item.spaceSlug)}
                          role="button"
                          tabIndex={0}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault();
                              openThread(item.conversationId, item.spaceSlug);
                            }
                          }}
                          className="cursor-pointer rounded-lg border border-neutral-200/80 bg-white/90 p-2.5 transition-colors hover:border-violet-300 dark:border-white/10 dark:bg-neutral-900/80"
                        >
                          <div className="mb-1 flex items-center justify-between gap-2 text-[11px] text-neutral-400">
                            {scope === 'all' && item.spaceSlug ? (
                              <span className="truncate rounded bg-neutral-100 px-1.5 py-px text-[10.5px] font-medium text-neutral-600 dark:bg-white/[0.07] dark:text-neutral-300">
                                {spaceNameMap.get(item.spaceSlug) ?? item.spaceSlug}
                              </span>
                            ) : (
                              <span>Waiting</span>
                            )}
                            <span>{formatRelative(item.updatedAt)}</span>
                          </div>
                          <div className="line-clamp-2 text-[13px] font-medium text-neutral-800 dark:text-neutral-200">
                            {item.title || 'Untitled task'}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )
            )}

            {/* Done column — collapsed by default on the right; also accepts drops */}
            {!doneExpanded ? (
              <button
                type="button"
                onClick={() => setDoneExpanded(true)}
                onDragEnter={(e) => {
                  const active = draggingRef.current ?? draggingItem;
                  if (!active || !canMoveToStatus(active.from, 'done')) return;
                  e.preventDefault();
                  e.dataTransfer.dropEffect = 'move';
                  if (dragOverCol !== 'done') setDragOverCol('done');
                }}
                onDragOver={(e) => {
                  const active = draggingRef.current ?? draggingItem;
                  if (!active || !canMoveToStatus(active.from, 'done')) return;
                  e.preventDefault();
                  e.dataTransfer.dropEffect = 'move';
                  if (dragOverCol !== 'done') setDragOverCol('done');
                }}
                onDragLeave={(e) => {
                  if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
                  if (dragOverCol === 'done') setDragOverCol(null);
                }}
                onDrop={(e) => {
                  const active = draggingRef.current ?? draggingItem;
                  if (!active || !canMoveToStatus(active.from, 'done')) return;
                  e.preventDefault();
                  e.stopPropagation();
                  handleDropToColumn('done');
                }}
                title="Expand Done"
                className={`flex w-11 shrink-0 flex-col items-center gap-2.5 rounded-xl border border-neutral-200/80 bg-neutral-100/80 py-3 text-neutral-500 transition-colors hover:bg-neutral-200/70 hover:text-neutral-800 dark:border-white/10 dark:bg-white/[0.03] dark:text-neutral-400 dark:hover:bg-white/[0.07] ${
                  draggingItem && dragOverCol === 'done' ? 'ring-2 ring-neutral-900/30 dark:ring-white/40' : ''
                }`}
              >
                <ChevronLeft className="pointer-events-none h-3.5 w-3.5" />
                <span
                  className="pointer-events-none text-xs font-semibold tracking-wide"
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

      {/* Contextual right-side drop zone — two generous stacked drop areas right beside the dragged card */}
      {draggingItem && (canMoveToStatus(draggingItem.from, 'waiting') || canMoveToStatus(draggingItem.from, 'done')) && (
        <div
          style={{ left: draggingItem.anchorLeft, top: draggingItem.anchorTop }}
          className="fixed z-40 flex w-[264px] flex-col gap-2.5 rounded-2xl border border-neutral-200/90 bg-white/95 p-3 shadow-2xl backdrop-blur dark:border-white/15 dark:bg-neutral-900/95"
        >
          {canMoveToStatus(draggingItem.from, 'waiting') && (
            <div
              data-testid="drop-waiting"
              onDragEnter={(e) => {
                e.preventDefault();
                e.dataTransfer.dropEffect = 'move';
                if (dragOverCol !== 'waiting') setDragOverCol('waiting');
              }}
              onDragOver={(e) => {
                e.preventDefault();
                e.dataTransfer.dropEffect = 'move';
                if (dragOverCol !== 'waiting') setDragOverCol('waiting');
              }}
              onDragLeave={(e) => {
                if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
                if (dragOverCol === 'waiting') setDragOverCol(null);
              }}
              onDrop={(e) => {
                e.preventDefault();
                e.stopPropagation();
                handleDropToColumn('waiting');
              }}
              className={`flex h-[108px] flex-col items-center justify-center gap-1.5 rounded-xl border-2 px-4 text-center transition-all ${
                dragOverCol === 'waiting'
                  ? 'scale-[1.02] border-solid border-violet-500 bg-violet-100 text-violet-900 shadow-md dark:border-violet-400 dark:bg-violet-950/80 dark:text-violet-100'
                  : 'border-dashed border-violet-300 bg-violet-50/70 text-violet-700 dark:border-violet-700/70 dark:bg-violet-950/30 dark:text-violet-300'
              }`}
            >
              <Clock className="pointer-events-none h-5 w-5 shrink-0" />
              <span className="pointer-events-none text-[13px] font-semibold">Move to Waiting</span>
              <span className="pointer-events-none text-[11px] opacity-75">Pause and come back later</span>
            </div>
          )}
          {canMoveToStatus(draggingItem.from, 'done') && (
            <div
              data-testid="drop-done"
              onDragEnter={(e) => {
                e.preventDefault();
                e.dataTransfer.dropEffect = 'move';
                if (dragOverCol !== 'done') setDragOverCol('done');
              }}
              onDragOver={(e) => {
                e.preventDefault();
                e.dataTransfer.dropEffect = 'move';
                if (dragOverCol !== 'done') setDragOverCol('done');
              }}
              onDragLeave={(e) => {
                if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
                if (dragOverCol === 'done') setDragOverCol(null);
              }}
              onDrop={(e) => {
                e.preventDefault();
                e.stopPropagation();
                handleDropToColumn('done');
              }}
              className={`flex h-[108px] flex-col items-center justify-center gap-1.5 rounded-xl border-2 px-4 text-center transition-all ${
                dragOverCol === 'done'
                  ? 'scale-[1.02] border-solid border-emerald-500 bg-emerald-100 text-emerald-900 shadow-md dark:border-emerald-400 dark:bg-emerald-950/80 dark:text-emerald-100'
                  : 'border-dashed border-neutral-300 bg-neutral-50 text-neutral-700 dark:border-white/20 dark:bg-white/[0.04] dark:text-neutral-300'
              }`}
            >
              <Check className="pointer-events-none h-5 w-5 shrink-0" />
              <span className="pointer-events-none text-[13px] font-semibold">Mark as Done</span>
              <span className="pointer-events-none text-[11px] opacity-75">Archive completed task</span>
            </div>
          )}
        </div>
      )}

      {/* New Task Modal — Linear-style borderless editorial composer */}
      {newTaskOpen && (() => {
        const spaceOptions = spacesQuery.data?.spaces?.length
          ? spacesQuery.data.spaces
          : [{ slug: space, name: currentSpaceLabel }];
        const selectedSpaceName = spaceNameMap.get(newTaskSpace) ?? newTaskSpace ?? currentSpaceLabel;
        return (
          <div
            className="fixed inset-0 z-50 flex items-start justify-center bg-black/25 px-4 pt-[16vh] backdrop-blur-[3px] dark:bg-black/50"
            onClick={() => setNewTaskOpen(false)}
          >
            <div
              className="w-full max-w-[540px] overflow-visible rounded-2xl bg-white shadow-[0_24px_64px_-16px_rgba(0,0,0,0.22)] ring-1 ring-black/[0.07] dark:bg-neutral-900 dark:ring-white/12"
              onClick={(e) => {
                e.stopPropagation();
                if (spaceMenuOpen) setSpaceMenuOpen(false);
                if (agentMenuOpen) setAgentMenuOpen(false);
              }}
            >
              {/* Top breadcrumb: Space pill + Agent pill + subtle close */}
              <div className="flex items-center justify-between px-5 pt-4 pb-1">
                <div className="flex items-center gap-1.5 text-xs">
                  <div className="relative">
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setAgentMenuOpen(false);
                        setSpaceMenuOpen((v) => !v);
                      }}
                      className="inline-flex items-center gap-1.5 rounded-md bg-neutral-100/90 px-2 py-1 font-medium text-neutral-700 transition-colors hover:bg-neutral-200/70 dark:bg-white/[0.08] dark:text-neutral-200 dark:hover:bg-white/15"
                    >
                      <span className="h-1.5 w-1.5 rounded-full bg-neutral-500 dark:bg-neutral-400" />
                      <span>{selectedSpaceName}</span>
                      <ChevronDown className="h-3 w-3 text-neutral-400" />
                    </button>

                    {spaceMenuOpen && (
                      <div
                        onClick={(e) => e.stopPropagation()}
                        className="absolute top-full left-0 z-50 mt-1.5 min-w-[160px] rounded-xl border border-neutral-200/90 bg-white p-1 shadow-lg dark:border-white/15 dark:bg-neutral-900"
                      >
                        {spaceOptions.map((s) => {
                          const active = s.slug === newTaskSpace;
                          return (
                            <button
                              key={s.slug}
                              type="button"
                              onClick={() => {
                                setNewTaskSpace(s.slug);
                                setSpaceMenuOpen(false);
                              }}
                              className={`flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors ${
                                active
                                  ? 'bg-neutral-100 font-medium text-neutral-950 dark:bg-white/10 dark:text-white'
                                  : 'text-neutral-600 hover:bg-neutral-50 hover:text-neutral-900 dark:text-neutral-300 dark:hover:bg-white/[0.06]'
                              }`}
                            >
                              <span className="truncate">{s.name}</span>
                              {active && <Check className="h-3 w-3 shrink-0 text-neutral-500" />}
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>

                  <span className="text-neutral-300 dark:text-neutral-600">/</span>

                  {(() => {
                    const agentList = agentsQuery.data?.items ?? [];
                    const selectedAgent = agentMap.get(newTaskAgentId);
                    const agentLabel = selectedAgent?.name ?? 'Host';
                    const agentColor = selectedAgent?.color ?? '#2563eb';
                    return (
                      <div className="relative">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setSpaceMenuOpen(false);
                            setAgentMenuOpen((v) => !v);
                          }}
                          className="inline-flex items-center gap-1.5 rounded-md bg-neutral-100/90 px-2 py-1 font-medium text-neutral-700 transition-colors hover:bg-neutral-200/70 dark:bg-white/[0.08] dark:text-neutral-200 dark:hover:bg-white/15"
                        >
                          <span className="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: agentColor }} />
                          <span className="max-w-[150px] truncate">{agentLabel}</span>
                          {selectedAgent?.runtime === 'external' && (
                            <span className="rounded bg-black/[0.06] px-1 py-px text-[9.5px] font-normal text-neutral-500 dark:bg-white/10 dark:text-neutral-400">
                              Ext
                            </span>
                          )}
                          <ChevronDown className="h-3 w-3 text-neutral-400" />
                        </button>

                        {agentMenuOpen && (
                          <div
                            onClick={(e) => e.stopPropagation()}
                            className="absolute top-full left-0 z-50 mt-1.5 min-w-[190px] rounded-xl border border-neutral-200/90 bg-white p-1 shadow-lg dark:border-white/15 dark:bg-neutral-900"
                          >
                            {agentList.map((a) => {
                              const active = a.id === newTaskAgentId;
                              return (
                                <button
                                  key={a.id}
                                  type="button"
                                  onClick={() => {
                                    setNewTaskAgentId(a.id);
                                    setAgentMenuOpen(false);
                                  }}
                                  className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors ${
                                    active
                                      ? 'bg-neutral-100 font-medium text-neutral-950 dark:bg-white/10 dark:text-white'
                                      : 'text-neutral-600 hover:bg-neutral-50 hover:text-neutral-900 dark:text-neutral-300 dark:hover:bg-white/[0.06]'
                                  }`}
                                >
                                  <span className="flex min-w-0 items-center gap-1.5">
                                    <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ backgroundColor: a.color }} />
                                    <span className="truncate">{a.name}</span>
                                    {a.runtime === 'external' && (
                                      <span className="shrink-0 rounded bg-black/[0.05] px-1 py-px text-[9.5px] text-neutral-400 dark:bg-white/10">
                                        Ext
                                      </span>
                                    )}
                                  </span>
                                  {active && <Check className="h-3 w-3 shrink-0 text-neutral-500" />}
                                </button>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    );
                  })()}
                </div>

                <button
                  type="button"
                  onClick={() => setNewTaskOpen(false)}
                  aria-label="Close"
                  className="rounded-lg p-1 text-neutral-400 transition-colors hover:bg-neutral-100 hover:text-neutral-700 dark:hover:bg-white/10 dark:hover:text-neutral-200"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>

              {/* Borderless editorial inputs */}
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  submitNewTask('inbox');
                }}
              >
                <div className="px-5 pt-2 pb-4">
                  <input
                    ref={newTaskTitleRef}
                    type="text"
                    value={newTaskTitle}
                    onChange={(e) => setNewTaskTitle(e.target.value)}
                    onKeyDown={(e) => {
                      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                        e.preventDefault();
                        submitNewTask('discuss');
                      }
                    }}
                    placeholder="Task title…"
                    className="w-full bg-transparent text-[17px] font-semibold tracking-tight text-neutral-950 outline-none placeholder:font-normal placeholder:text-neutral-300 dark:text-white dark:placeholder:text-neutral-600"
                    required
                  />
                  <textarea
                    rows={3}
                    value={newTaskNotes}
                    onChange={(e) => setNewTaskNotes(e.target.value)}
                    onKeyDown={(e) => {
                      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                        e.preventDefault();
                        submitNewTask('discuss');
                      }
                    }}
                    placeholder="Add context, notes, or an initial prompt…"
                    className="mt-2 w-full resize-none bg-transparent text-[13.5px] leading-relaxed text-neutral-600 outline-none placeholder:text-neutral-400/80 dark:text-neutral-300 dark:placeholder:text-neutral-600"
                  />
                </div>

                {/* Bottom action bar */}
                <div className="flex items-center justify-between border-t border-neutral-100 px-5 py-3 dark:border-white/[0.08]">
                  <span className="text-[11px] text-neutral-400 dark:text-neutral-500">
                    Enter to save · ⌘↵ to start with AI
                  </span>
                  <div className="flex items-center gap-2">
                    <button
                      type="submit"
                      disabled={!newTaskTitle.trim() || createTask.isPending}
                      className="rounded-lg px-3 py-1.5 text-xs font-medium text-neutral-600 transition-colors hover:bg-neutral-100 hover:text-neutral-950 disabled:opacity-35 dark:text-neutral-300 dark:hover:bg-white/10 dark:hover:text-white"
                    >
                      Save to Inbox
                    </button>
                    <button
                      type="button"
                      disabled={!newTaskTitle.trim() || createTask.isPending}
                      onClick={() => submitNewTask('discuss')}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-neutral-900 px-3.5 py-1.5 text-xs font-medium text-white shadow-xs transition-colors hover:bg-neutral-700 disabled:opacity-35 dark:bg-white dark:text-neutral-950 dark:hover:bg-neutral-200"
                    >
                      <Sparkles className="h-3 w-3" />
                      Start with AI
                    </button>
                  </div>
                </div>
              </form>
            </div>
          </div>
        );
      })()}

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
