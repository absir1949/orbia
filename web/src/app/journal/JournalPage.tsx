import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowUpRight, CalendarDays, PanelLeftClose, PanelLeftOpen, Plus } from 'lucide-react';
import type { JournalDayStream, JournalNode } from '@shared/contracts';
import { localJournalDate } from '@shared/journal';
import { api } from '../api';
import { useCustomHeader } from '../Shell';
import { useLocalStorage } from '../hooks';
import { NotificationsBell } from '../header/NotificationsBell';
import { HEADER_ICON_BUTTON } from '../header/PageActionsMenu';
import { useToast } from '../ui/Toast';
import { useToday } from './useToday';
import { JournalCalendar } from './JournalCalendar';
import { JournalNodeRow } from './JournalNodeRow';
import {
  buildChildrenMap,
  flattenVisibleRows,
  generateNodeId,
  getNodeAncestors,
  isDescendantOrSelf,
  nextTodoStatus,
  type VisibleOutlineRow,
} from './outlineTree';

type FocusState =
  | { kind: 'stream' }
  | { kind: 'day'; date: string }
  | { kind: 'node'; date: string; nodeId: string };

const SAVE_DEBOUNCE_MS = 350;

/**
 * Global Daily Journal (`/s/:space/journal`): Lody Today-inspired native
 * outliner backed by PostgreSQL (`journal_nodes`), featuring a continuous
 * vertical day stream, folding, zoom-in breadcrumbs, drag-and-drop reordering,
 * todo cycling, and live inline Task pills.
 */
export function JournalPage() {
  const { space: routeSpace = '' } = useParams();
  const location = useLocation();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const toast = useToast();
  const chrome = useCustomHeader();

  const today = useToday();
  const [anchorDate, setAnchorDate] = useState<string>(today);
  const [focus, setFocus] = useState<FocusState>({ kind: 'stream' });
  const [calendarOpen, setCalendarOpen] = useLocalStorage<boolean>('orbia:journal-calendar', true);

  // Local optimistic mirror of days keyed by date -> JournalNode[].
  const [days, setDays] = useState<JournalDayStream[]>([]);
  const [calendarDates, setCalendarDates] = useState<string[]>([]);
  const [focusTarget, setFocusTarget] = useState<{ id: string; offset?: number | 'end' } | null>(null);
  const [dragOver, setDragOver] = useState<{ nodeId: string; position: 'before' | 'after' } | null>(null);

  const draggingNodeRef = useRef<JournalNode | null>(null);
  const inputRefs = useRef<Map<string, HTMLTextAreaElement>>(new Map());
  const saveTimers = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const pendingContent = useRef<Map<string, string>>(new Map());
  const persistedIds = useRef<Set<string>>(new Set());

  // Resolve primary space for Convert-to-Task destination.
  const { data: spacesData } = useQuery({
    queryKey: ['spaces'],
    queryFn: api.listSpaces,
    staleTime: 60_000,
  });
  const defaultTaskSpace = useMemo(() => {
    if (routeSpace) return routeSpace;
    const spaces = spacesData?.spaces ?? [];
    if (spaces.some((s) => s.slug === 'home')) return 'home';
    return spaces[0]?.slug ?? 'home';
  }, [routeSpace, spacesData]);

  // Cmd/Ctrl+J or sidebar Journal click snaps back to Today in stream mode.
  const jumpToToday = (location.state as { jumpToToday?: number } | null)?.jumpToToday;
  useEffect(() => {
    if (!jumpToToday) return;
    const nowDate = localJournalDate();
    setAnchorDate(nowDate);
    setFocus({ kind: 'stream' });
  }, [jumpToToday]);

  const streamQuery = useQuery({
    queryKey: ['journal-stream', anchorDate],
    queryFn: () => api.getJournalStream({ from: anchorDate, limit: 14 }),
    staleTime: 10_000,
  });

  // Hydrate local optimistic state whenever server data arrives.
  useEffect(() => {
    if (!streamQuery.data) return;
    const nextPersisted = new Set<string>();
    const hydratedDays = streamQuery.data.days.map((day) => {
      for (const n of day.nodes) nextPersisted.add(n.id);
      // Always ensure the top anchored day (Today or selected date) has at least 1 editable row.
      if (day.date === anchorDate && day.nodes.length === 0) {
        const draftId = generateNodeId();
        const now = new Date().toISOString();
        return {
          date: day.date,
          nodes: [
            {
              id: draftId,
              date: day.date,
              parentId: null,
              position: 1000,
              content: '',
              todoStatus: null,
              collapsed: false,
              taskId: null,
              linkedTask: null,
              createdAt: now,
              updatedAt: now,
            },
          ],
        };
      }
      return day;
    });
    persistedIds.current = nextPersisted;
    setDays(hydratedDays);
    setCalendarDates(streamQuery.data.dates);
  }, [streamQuery.data, anchorDate]);

  // Cleanup pending debounce timers on unmount.
  useEffect(() => {
    return () => {
      for (const timer of saveTimers.current.values()) clearTimeout(timer);
      saveTimers.current.clear();
    };
  }, []);

  // Escape exits zoom focus one level at a time.
  useEffect(() => {
    if (focus.kind === 'stream') return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (focus.kind === 'node') {
        const day = days.find((d) => d.date === focus.date);
        const node = day?.nodes.find((n) => n.id === focus.nodeId);
        if (node?.parentId) {
          setFocus({ kind: 'node', date: focus.date, nodeId: node.parentId });
        } else {
          setFocus({ kind: 'stream' });
        }
      } else {
        setFocus({ kind: 'stream' });
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [focus, days]);

  const registerInput = useCallback((id: string, el: HTMLTextAreaElement | null) => {
    if (el) inputRefs.current.set(id, el);
    else inputRefs.current.delete(id);
  }, []);

  const updateDayNodes = useCallback((date: string, updater: (nodes: JournalNode[]) => JournalNode[]) => {
    setDays((prev) => prev.map((d) => (d.date === date ? { ...d, nodes: updater(d.nodes) } : d)));
  }, []);

  const ensurePersisted = useCallback(async (node: JournalNode): Promise<JournalNode> => {
    if (persistedIds.current.has(node.id)) return node;
    persistedIds.current.add(node.id);
    try {
      const created = await api.createJournalNode({
        id: node.id,
        date: node.date,
        parentId: node.parentId,
        content: node.content,
        todoStatus: node.todoStatus,
      });
      setCalendarDates((prev) => (prev.includes(node.date) ? prev : [node.date, ...prev].sort().reverse()));
      return created;
    } catch (err) {
      persistedIds.current.delete(node.id);
      throw err;
    }
  }, []);

  const flushContent = useCallback(
    async (node: JournalNode) => {
      const timer = saveTimers.current.get(node.id);
      if (timer) {
        clearTimeout(timer);
        saveTimers.current.delete(node.id);
      }
      const nextText = pendingContent.current.get(node.id);
      if (nextText === undefined) return;
      pendingContent.current.delete(node.id);

      try {
        if (!persistedIds.current.has(node.id)) {
          if (nextText.trim().length === 0 && !node.todoStatus && !node.taskId) return;
          await ensurePersisted({ ...node, content: nextText });
        } else {
          await api.updateJournalNode(node.id, { content: nextText });
          if (nextText.trim().length > 0) {
            setCalendarDates((prev) => (prev.includes(node.date) ? prev : [node.date, ...prev].sort().reverse()));
          }
        }
      } catch (err) {
        toast(err instanceof Error ? err.message : 'Failed to save journal note', 'error');
      }
    },
    [ensurePersisted, toast],
  );

  const handleChangeContent = useCallback(
    (node: JournalNode, content: string) => {
      updateDayNodes(node.date, (list) => list.map((n) => (n.id === node.id ? { ...n, content } : n)));
      pendingContent.current.set(node.id, content);
      const existing = saveTimers.current.get(node.id);
      if (existing) clearTimeout(existing);
      saveTimers.current.set(
        node.id,
        setTimeout(() => {
          void flushContent({ ...node, content });
        }, SAVE_DEBOUNCE_MS),
      );
    },
    [updateDayNodes, flushContent],
  );

  const handleToggleFold = useCallback(
    async (node: JournalNode) => {
      const collapsed = !node.collapsed;
      updateDayNodes(node.date, (list) => list.map((n) => (n.id === node.id ? { ...n, collapsed } : n)));
      try {
        await ensurePersisted(node);
        await api.updateJournalNode(node.id, { collapsed });
      } catch (err) {
        toast(err instanceof Error ? err.message : 'Failed to update fold state', 'error');
      }
    },
    [updateDayNodes, ensurePersisted, toast],
  );

  const handleToggleTodo = useCallback(
    async (node: JournalNode) => {
      const next = nextTodoStatus(node.todoStatus);
      updateDayNodes(node.date, (list) => list.map((n) => (n.id === node.id ? { ...n, todoStatus: next } : n)));
      try {
        await ensurePersisted({ ...node, todoStatus: next });
        await api.updateJournalNode(node.id, { todoStatus: next });
      } catch (err) {
        toast(err instanceof Error ? err.message : 'Failed to update todo', 'error');
      }
    },
    [updateDayNodes, ensurePersisted, toast],
  );

  const handleCreateSiblingOrChild = useCallback(
    async (
      date: string,
      opts: {
        parentId: string | null;
        afterNodeId?: string | null;
        beforeNodeId?: string | null;
        content?: string;
        todoStatus?: JournalNode['todoStatus'];
      },
      focusOffset: number | 'end' = 0,
    ) => {
      const id = generateNodeId();
      const now = new Date().toISOString();

      // Compute optimistic position among siblings.
      let optimisticPos = 1000;
      const day = days.find((d) => d.date === date);
      if (day) {
        const siblings = buildChildrenMap(day.nodes).get(opts.parentId) ?? [];
        if (opts.afterNodeId) {
          const idx = siblings.findIndex((s) => s.id === opts.afterNodeId);
          if (idx !== -1) {
            optimisticPos =
              idx === siblings.length - 1
                ? siblings[idx].position + 1000
                : (siblings[idx].position + siblings[idx + 1].position) / 2;
          }
        } else if (opts.beforeNodeId) {
          const idx = siblings.findIndex((s) => s.id === opts.beforeNodeId);
          if (idx !== -1) {
            optimisticPos =
              idx === 0 ? siblings[0].position - 1000 : (siblings[idx - 1].position + siblings[idx].position) / 2;
          }
        } else if (siblings.length > 0) {
          optimisticPos = siblings[siblings.length - 1].position + 1000;
        }
      }

      const draft: JournalNode = {
        id,
        date,
        parentId: opts.parentId,
        position: optimisticPos,
        content: opts.content ?? '',
        todoStatus: opts.todoStatus ?? null,
        collapsed: false,
        taskId: null,
        linkedTask: null,
        createdAt: now,
        updatedAt: now,
      };

      updateDayNodes(date, (list) => [...list, draft]);
      setFocusTarget({ id, offset: focusOffset });
      persistedIds.current.add(id);

      try {
        const created = await api.createJournalNode({
          id,
          date,
          parentId: opts.parentId,
          afterNodeId: opts.afterNodeId,
          beforeNodeId: opts.beforeNodeId,
          content: draft.content,
          todoStatus: draft.todoStatus,
        });
        updateDayNodes(date, (list) =>
          list.map((n) => (n.id === id ? { ...created, content: pendingContent.current.get(id) ?? n.content } : n)),
        );
      } catch (err) {
        persistedIds.current.delete(id);
        toast(err instanceof Error ? err.message : 'Failed to create node', 'error');
      }
    },
    [days, updateDayNodes, toast],
  );

  const handleDeleteNode = useCallback(
    async (node: JournalNode, nextFocusId?: string) => {
      const day = days.find((d) => d.date === node.date);
      const remaining = (day?.nodes ?? []).filter((n) => !isDescendantOrSelf(day?.nodes ?? [], node.id, n.id));

      // Keep at least one empty node on the anchored day so the user can keep typing.
      if (node.date === anchorDate && remaining.length === 0) {
        const replacementId = generateNodeId();
        const now = new Date().toISOString();
        updateDayNodes(node.date, () => [
          {
            id: replacementId,
            date: node.date,
            parentId: null,
            position: 1000,
            content: '',
            todoStatus: null,
            collapsed: false,
            taskId: null,
            linkedTask: null,
            createdAt: now,
            updatedAt: now,
          },
        ]);
        setFocusTarget({ id: replacementId, offset: 0 });
      } else {
        updateDayNodes(node.date, () => remaining);
        if (nextFocusId) setFocusTarget({ id: nextFocusId, offset: 'end' });
      }

      if (focus.kind === 'node' && focus.nodeId === node.id) {
        setFocus({ kind: 'stream' });
      }

      if (persistedIds.current.has(node.id)) {
        persistedIds.current.delete(node.id);
        try {
          await api.deleteJournalNode(node.id);
        } catch (err) {
          toast(err instanceof Error ? err.message : 'Failed to delete node', 'error');
        }
      }
    },
    [days, anchorDate, focus, updateDayNodes, toast],
  );

  const handleMoveNode = useCallback(
    async (
      node: JournalNode,
      target: { date: string; parentId: string | null; afterNodeId?: string | null; beforeNodeId?: string | null },
    ) => {
      const sourceDay = days.find((d) => d.date === node.date);
      if (target.parentId && sourceDay && isDescendantOrSelf(sourceDay.nodes, node.id, target.parentId)) {
        return;
      }

      try {
        await flushContent(node);
        await ensurePersisted(node);
        await api.moveJournalNode(node.id, target);
        await queryClient.invalidateQueries({ queryKey: ['journal-stream'] });
      } catch (err) {
        toast(err instanceof Error ? err.message : 'Failed to move node', 'error');
      }
    },
    [days, flushContent, ensurePersisted, queryClient, toast],
  );

  const handleOpenTask = useCallback(
    (taskId: string, spaceSlug: string | null) => {
      const targetSpace = spaceSlug || defaultTaskSpace;
      navigate(`/s/${encodeURIComponent(targetSpace)}/tasks/${encodeURIComponent(taskId)}`);
    },
    [defaultTaskSpace, navigate],
  );

  const handleConvertToTask = useCallback(
    async (node: JournalNode) => {
      await flushContent(node);
      const title = node.content.trim() || 'Untitled task';
      try {
        await ensurePersisted(node);
        const created = await api.createDeskItem({
          title,
          space: defaultTaskSpace,
          deskStatus: 'inbox',
        });
        const updated = await api.updateJournalNode(node.id, { taskId: created.conversationId });
        updateDayNodes(node.date, (list) => list.map((n) => (n.id === node.id ? updated : n)));
        void queryClient.invalidateQueries({ queryKey: ['assistant', 'conversations'] });
        toast('Converted to Task', 'info', {
          label: 'Open in Tasks →',
          onClick: () => handleOpenTask(created.conversationId, created.spaceSlug || defaultTaskSpace),
        });
      } catch (err) {
        toast(err instanceof Error ? err.message : 'Failed to convert to task', 'error');
      }
    },
    [flushContent, ensurePersisted, defaultTaskSpace, updateDayNodes, queryClient, toast, handleOpenTask],
  );

  const handleMoveToToday = useCallback(
    async (node: JournalNode) => {
      if (node.date === today) return;
      await handleMoveNode(node, { date: today, parentId: null });
      toast('Moved to Today', 'info');
    },
    [today, handleMoveNode, toast],
  );

  // Flattened visible rows across all displayed days for smooth cross-day ArrowUp/ArrowDown navigation.
  const visibleDays = useMemo(() => {
    if (focus.kind === 'day') {
      return days.filter((d) => d.date === focus.date);
    }
    if (focus.kind === 'node') {
      return days.filter((d) => d.date === focus.date);
    }
    return days;
  }, [days, focus]);

  const flatRowsByDay = useMemo(() => {
    const map = new Map<string, VisibleOutlineRow[]>();
    for (const day of visibleDays) {
      const zoomRootId = focus.kind === 'node' && focus.date === day.date ? focus.nodeId : null;
      map.set(day.date, flattenVisibleRows(day.nodes, zoomRootId));
    }
    return map;
  }, [visibleDays, focus]);

  const allVisibleRows = useMemo(() => {
    const all: VisibleOutlineRow[] = [];
    for (const day of visibleDays) {
      all.push(...(flatRowsByDay.get(day.date) ?? []));
    }
    return all;
  }, [visibleDays, flatRowsByDay]);

  const handleNodeKeyDown = useCallback(
    async (e: React.KeyboardEvent<HTMLTextAreaElement>, row: VisibleOutlineRow) => {
      // Never intercept IME composition (Chinese / Japanese / Korean).
      if (e.nativeEvent.isComposing || e.keyCode === 229) return;

      const { node, siblingIndex, siblings } = row;
      const el = e.currentTarget;
      const selStart = el.selectionStart ?? 0;
      const selEnd = el.selectionEnd ?? 0;
      const mod = e.metaKey || e.ctrlKey;
      const day = days.find((d) => d.date === node.date);
      const dayNodes = day?.nodes ?? [];

      // Mod+Enter: cycle todo state (plain → todo → done → plain).
      if (mod && e.key === 'Enter') {
        e.preventDefault();
        void handleToggleTodo(node);
        return;
      }

      // Mod+Shift+ArrowUp / ArrowDown: swap with previous/next sibling.
      if (mod && e.shiftKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
        e.preventDefault();
        const dir = e.key === 'ArrowUp' ? -1 : 1;
        const targetIdx = siblingIndex + dir;
        if (targetIdx < 0 || targetIdx >= siblings.length) return;
        const targetSibling = siblings[targetIdx];
        await handleMoveNode(node, {
          date: node.date,
          parentId: node.parentId,
          ...(dir < 0 ? { beforeNodeId: targetSibling.id } : { afterNodeId: targetSibling.id }),
        });
        setFocusTarget({ id: node.id, offset: selStart });
        return;
      }

      // Mod+ArrowUp / ArrowDown: collapse / expand node.
      if (mod && !e.shiftKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
        if (!row.hasChildren) return;
        e.preventDefault();
        const nextCollapsed = e.key === 'ArrowUp';
        if (node.collapsed !== nextCollapsed) {
          void handleToggleFold(node);
        }
        return;
      }

      // Enter (without Shift): split node or dedent empty nested node.
      if (e.key === 'Enter' && !e.shiftKey && !mod) {
        e.preventDefault();
        await flushContent(node);
        await ensurePersisted(node);

        // Empty todo → strip checkbox first.
        if (node.content.trim().length === 0 && node.todoStatus !== null) {
          updateDayNodes(node.date, (list) => list.map((n) => (n.id === node.id ? { ...n, todoStatus: null } : n)));
          void api.updateJournalNode(node.id, { todoStatus: null });
          return;
        }

        // Empty nested node (with no next sibling) → outdent one level.
        const zoomRootId = focus.kind === 'node' ? focus.nodeId : null;
        if (node.content.trim().length === 0 && node.parentId && node.parentId !== zoomRootId) {
          const parent = dayNodes.find((n) => n.id === node.parentId);
          if (parent) {
            await handleMoveNode(node, {
              date: node.date,
              parentId: parent.parentId,
              afterNodeId: parent.id,
            });
            setFocusTarget({ id: node.id, offset: 0 });
            return;
          }
        }

        const before = node.content.slice(0, selStart);
        const after = node.content.slice(selEnd);
        if (before !== node.content) {
          updateDayNodes(node.date, (list) => list.map((n) => (n.id === node.id ? { ...n, content: before } : n)));
          void api.updateJournalNode(node.id, { content: before });
        }

        // If this node has visible expanded children and caret is at end, insert as first child.
        if (row.hasChildren && !node.collapsed && selStart === node.content.length) {
          const firstChild = buildChildrenMap(dayNodes).get(node.id)?.[0];
          await handleCreateSiblingOrChild(
            node.date,
            {
              parentId: node.id,
              beforeNodeId: firstChild?.id ?? null,
              content: after,
              todoStatus: node.todoStatus ? 'todo' : null,
            },
            0,
          );
          return;
        }

        await handleCreateSiblingOrChild(
          node.date,
          {
            parentId: node.parentId,
            afterNodeId: node.id,
            content: after,
            todoStatus: node.todoStatus ? 'todo' : null,
          },
          0,
        );
        return;
      }

      // Tab / Shift+Tab: indent under previous sibling or outdent to parent's sibling.
      if (e.key === 'Tab') {
        e.preventDefault();
        await flushContent(node);
        await ensurePersisted(node);

        if (!e.shiftKey) {
          if (siblingIndex === 0) return;
          const prevSibling = siblings[siblingIndex - 1];
          await ensurePersisted(prevSibling);
          if (prevSibling.collapsed) {
            void api.updateJournalNode(prevSibling.id, { collapsed: false });
          }
          await handleMoveNode(node, { date: node.date, parentId: prevSibling.id });
          setFocusTarget({ id: node.id, offset: selStart });
        } else {
          const zoomRootId = focus.kind === 'node' ? focus.nodeId : null;
          if (!node.parentId || node.parentId === zoomRootId) return;
          const parent = dayNodes.find((n) => n.id === node.parentId);
          if (!parent) return;
          await handleMoveNode(node, {
            date: node.date,
            parentId: parent.parentId,
            afterNodeId: parent.id,
          });
          setFocusTarget({ id: node.id, offset: selStart });
        }
        return;
      }

      // Backspace at start of node: strip todo first, otherwise merge into previous visible node.
      if (e.key === 'Backspace' && selStart === 0 && selEnd === 0) {
        if (node.todoStatus !== null) {
          e.preventDefault();
          updateDayNodes(node.date, (list) => list.map((n) => (n.id === node.id ? { ...n, todoStatus: null } : n)));
          if (persistedIds.current.has(node.id)) {
            void api.updateJournalNode(node.id, { todoStatus: null });
          }
          return;
        }

        const dayRows = flatRowsByDay.get(node.date) ?? [];
        const rowIdx = dayRows.findIndex((r) => r.node.id === node.id);
        if (rowIdx <= 0) return;

        e.preventDefault();
        const prevNode = dayRows[rowIdx - 1].node;
        const mergeOffset = prevNode.content.length;
        const mergedText = `${prevNode.content}${node.content}`;

        // Only merge cleanly when current node has no children (otherwise prevent accidental subtree deletion).
        if (row.hasChildren) {
          setFocusTarget({ id: prevNode.id, offset: 'end' });
          return;
        }

        updateDayNodes(node.date, (list) =>
          list
            .filter((n) => n.id !== node.id)
            .map((n) => (n.id === prevNode.id ? { ...n, content: mergedText } : n)),
        );
        setFocusTarget({ id: prevNode.id, offset: mergeOffset });

        try {
          await ensurePersisted({ ...prevNode, content: mergedText });
          await api.updateJournalNode(prevNode.id, { content: mergedText });
          if (persistedIds.current.has(node.id)) {
            persistedIds.current.delete(node.id);
            await api.deleteJournalNode(node.id);
          }
        } catch (err) {
          toast(err instanceof Error ? err.message : 'Failed to merge nodes', 'error');
        }
        return;
      }

      // ArrowUp / ArrowDown across visible nodes (when on first/last line of textarea).
      if (e.key === 'ArrowUp' && !mod && !e.shiftKey) {
        const beforeCaret = node.content.slice(0, selStart);
        if (!beforeCaret.includes('\n')) {
          const idx = allVisibleRows.findIndex((r) => r.node.id === node.id);
          if (idx > 0) {
            e.preventDefault();
            setFocusTarget({ id: allVisibleRows[idx - 1].node.id, offset: 'end' });
          }
        }
        return;
      }

      if (e.key === 'ArrowDown' && !mod && !e.shiftKey) {
        const afterCaret = node.content.slice(selEnd);
        if (!afterCaret.includes('\n')) {
          const idx = allVisibleRows.findIndex((r) => r.node.id === node.id);
          if (idx !== -1 && idx < allVisibleRows.length - 1) {
            e.preventDefault();
            setFocusTarget({ id: allVisibleRows[idx + 1].node.id, offset: 0 });
          }
        }
      }
    },
    [
      days,
      focus,
      flatRowsByDay,
      allVisibleRows,
      flushContent,
      ensurePersisted,
      updateDayNodes,
      handleToggleTodo,
      handleToggleFold,
      handleMoveNode,
      handleCreateSiblingOrChild,
      toast,
    ],
  );

  // Zoomed node metadata & breadcrumb chain.
  const zoomedContext = useMemo(() => {
    if (focus.kind !== 'node') return null;
    const day = days.find((d) => d.date === focus.date);
    if (!day) return null;
    const ancestors = getNodeAncestors(day.nodes, focus.nodeId);
    const rootNode = ancestors[ancestors.length - 1];
    if (!rootNode) return null;
    return { date: focus.date, ancestors, rootNode };
  }, [focus, days]);

  const existingDatesSet = useMemo(() => new Set(calendarDates), [calendarDates]);

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col bg-white dark:bg-neutral-950">
      {/* Ultra-clean single-row header (matches Tasks & Agent pages) */}
      <header className="relative z-30 flex h-12 shrink-0 items-center justify-between gap-3 border-b border-neutral-200/80 bg-white/95 px-2.5 backdrop-blur dark:border-white/10 dark:bg-neutral-950/95">
        <div className="flex min-w-0 items-center gap-1.5">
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

          <button
            type="button"
            onClick={() => {
              setAnchorDate(today);
              setFocus({ kind: 'stream' });
            }}
            className="shrink-0 rounded-md px-1.5 py-1 text-[14px] font-semibold tracking-tight text-neutral-900 transition-colors hover:bg-neutral-100 dark:text-neutral-100 dark:hover:bg-white/10"
          >
            Journal
          </button>

          {/* Breadcrumb when zoomed into a day or node */}
          {focus.kind === 'day' && (
            <>
              <span className="text-neutral-300 dark:text-neutral-700">›</span>
              <span className="truncate text-[13px] font-medium text-neutral-600 dark:text-neutral-300">
                {focus.date}
              </span>
            </>
          )}

          {zoomedContext && (
            <>
              <span className="text-neutral-300 dark:text-neutral-700">›</span>
              <button
                type="button"
                onClick={() => setFocus({ kind: 'day', date: zoomedContext.date })}
                className="shrink-0 rounded-md px-1.5 py-0.5 text-[12.5px] text-neutral-500 transition-colors hover:bg-neutral-100 hover:text-neutral-900 dark:text-neutral-400 dark:hover:bg-white/10 dark:hover:text-neutral-100"
              >
                {zoomedContext.date}
              </button>
              {zoomedContext.ancestors.map((anc, idx) => {
                const isLast = idx === zoomedContext.ancestors.length - 1;
                const label = anc.content.trim() || 'Untitled';
                return (
                  <span key={anc.id} className="flex min-w-0 items-center gap-1.5">
                    <span className="text-neutral-300 dark:text-neutral-700">›</span>
                    {isLast ? (
                      <span className="max-w-[200px] truncate text-[12.5px] font-medium text-neutral-800 dark:text-neutral-200">
                        {label}
                      </span>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setFocus({ kind: 'node', date: zoomedContext.date, nodeId: anc.id })}
                        className="max-w-[140px] truncate rounded-md px-1.5 py-0.5 text-[12.5px] text-neutral-500 transition-colors hover:bg-neutral-100 hover:text-neutral-900 dark:text-neutral-400 dark:hover:bg-white/10"
                      >
                        {label}
                      </button>
                    )}
                  </span>
                );
              })}
            </>
          )}

          {(anchorDate !== today || focus.kind !== 'stream') && (
            <button
              type="button"
              onClick={() => {
                setAnchorDate(today);
                setFocus({ kind: 'stream' });
              }}
              className="ml-1.5 shrink-0 rounded-md bg-neutral-100 px-2 py-0.5 text-[11.5px] font-medium text-neutral-600 transition-colors hover:bg-neutral-200/80 hover:text-neutral-900 dark:bg-white/[0.08] dark:text-neutral-300 dark:hover:bg-white/15"
            >
              Back to Today
            </button>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={() => setCalendarOpen((v) => !v)}
            aria-label={calendarOpen ? 'Hide calendar' : 'Show calendar'}
            title={calendarOpen ? 'Hide calendar' : 'Show calendar'}
            className={`${HEADER_ICON_BUTTON} hidden lg:inline-flex ${
              calendarOpen ? 'bg-neutral-100 text-neutral-900 dark:bg-white/10 dark:text-white' : ''
            }`}
          >
            <CalendarDays size={15} />
          </button>
          {chrome && <NotificationsBell />}
        </div>
      </header>

      {/* Main Outliner Stream + Collapsible Calendar Rail */}
      <div className="flex min-h-0 flex-1">
        <div className="min-w-0 flex-1 overflow-y-auto px-6 py-8 sm:px-10">
          <div className="mx-auto w-full max-w-[720px] pb-40 pl-4">
            {streamQuery.isLoading && days.length === 0 ? (
              <div className="py-12 text-sm text-neutral-400">Loading Journal…</div>
            ) : zoomedContext ? (
              /* Focused Node View — node text as editable title, children starting at depth 0 */
              <div>
                <div className="mb-5 flex items-start justify-between gap-3">
                  <textarea
                    rows={1}
                    value={zoomedContext.rootNode.content}
                    placeholder="Untitled node"
                    onChange={(e) => handleChangeContent(zoomedContext.rootNode, e.target.value)}
                    onBlur={() => void flushContent(zoomedContext.rootNode)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                        e.preventDefault();
                        const firstChild = buildChildrenMap(
                          days.find((d) => d.date === zoomedContext.date)?.nodes ?? [],
                        ).get(zoomedContext.rootNode.id)?.[0];
                        void handleCreateSiblingOrChild(
                          zoomedContext.date,
                          {
                            parentId: zoomedContext.rootNode.id,
                            beforeNodeId: firstChild?.id ?? null,
                          },
                          0,
                        );
                      }
                    }}
                    className="w-full resize-none border-none bg-transparent text-[26px] font-bold tracking-tight text-neutral-900 outline-none placeholder:text-neutral-300 dark:text-neutral-100 dark:placeholder:text-neutral-700"
                  />
                  {zoomedContext.rootNode.linkedTask ? (
                    <button
                      type="button"
                      onClick={() =>
                        handleOpenTask(
                          zoomedContext.rootNode.linkedTask!.conversationId,
                          zoomedContext.rootNode.linkedTask!.spaceSlug,
                        )
                      }
                      className="mt-1.5 inline-flex shrink-0 items-center gap-1.5 rounded-md bg-neutral-100 px-2.5 py-1 text-xs font-medium text-neutral-700 transition-colors hover:bg-neutral-200/80 dark:bg-white/[0.08] dark:text-neutral-200 dark:hover:bg-white/15"
                    >
                      <span className="h-1.5 w-1.5 rounded-full bg-amber-500" />
                      <span>Open Task</span>
                      <ArrowUpRight className="h-3.5 w-3.5 text-neutral-400" />
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => void handleConvertToTask(zoomedContext.rootNode)}
                      className="mt-1.5 inline-flex shrink-0 items-center gap-1 rounded-md border border-neutral-200 px-2.5 py-1 text-xs font-medium text-neutral-600 transition-colors hover:bg-neutral-100 hover:text-neutral-900 dark:border-white/10 dark:text-neutral-300 dark:hover:bg-white/10"
                    >
                      <ArrowUpRight className="h-3.5 w-3.5" />
                      <span>Convert to Task</span>
                    </button>
                  )}
                </div>

                <div className="flex flex-col">
                  {(flatRowsByDay.get(zoomedContext.date) ?? []).length === 0 ? (
                    <button
                      type="button"
                      onClick={() =>
                        void handleCreateSiblingOrChild(zoomedContext.date, {
                          parentId: zoomedContext.rootNode.id,
                        })
                      }
                      className="inline-flex items-center gap-1.5 py-1 text-sm text-neutral-400 transition-colors hover:text-neutral-700 dark:hover:text-neutral-200"
                    >
                      <Plus className="h-3.5 w-3.5" />
                      <span>Add child item…</span>
                    </button>
                  ) : (
                    (flatRowsByDay.get(zoomedContext.date) ?? []).map((row) => (
                      <JournalNodeRow
                        key={row.node.id}
                        row={row}
                        isToday={zoomedContext.date === today}
                        isFocusedTarget={focusTarget?.id === row.node.id}
                        focusCaretOffset={focusTarget?.id === row.node.id ? focusTarget.offset : undefined}
                        dragOverPosition={dragOver?.nodeId === row.node.id ? dragOver.position : null}
                        onFocusHandled={() => setFocusTarget(null)}
                        onRegisterInput={registerInput}
                        onChangeContent={handleChangeContent}
                        onBlurContent={(n) => void flushContent(n)}
                        onToggleFold={(n) => void handleToggleFold(n)}
                        onToggleTodo={(n) => void handleToggleTodo(n)}
                        onZoomIn={(n) => setFocus({ kind: 'node', date: n.date, nodeId: n.id })}
                        onConvertToTask={(n) => void handleConvertToTask(n)}
                        onOpenTask={handleOpenTask}
                        onMoveToToday={(n) => void handleMoveToToday(n)}
                        onDelete={(n) => void handleDeleteNode(n)}
                        onKeyDown={(e, r) => void handleNodeKeyDown(e, r)}
                        onDragStartNode={(n, e) => {
                          e.dataTransfer.effectAllowed = 'move';
                          e.dataTransfer.setData('text/plain', n.id);
                          draggingNodeRef.current = n;
                        }}
                        onDragOverNode={(targetNode, position) => {
                          if (!draggingNodeRef.current || draggingNodeRef.current.id === targetNode.id) return;
                          setDragOver({ nodeId: targetNode.id, position });
                        }}
                        onDragLeaveNode={(targetNode) => {
                          setDragOver((prev) => (prev?.nodeId === targetNode.id ? null : prev));
                        }}
                        onDropOnNode={(targetNode, position) => {
                          const dragged = draggingNodeRef.current;
                          draggingNodeRef.current = null;
                          setDragOver(null);
                          if (!dragged || dragged.id === targetNode.id) return;
                          void handleMoveNode(dragged, {
                            date: targetNode.date,
                            parentId: targetNode.parentId,
                            ...(position === 'before'
                              ? { beforeNodeId: targetNode.id }
                              : { afterNodeId: targetNode.id }),
                          });
                        }}
                        onDragEndNode={() => {
                          draggingNodeRef.current = null;
                          setDragOver(null);
                        }}
                      />
                    ))
                  )}
                </div>
              </div>
            ) : (
              /* Continuous Vertical Day Stream (Today on top, past non-empty days below) */
              <div className="flex flex-col gap-12">
                {visibleDays.map((day) => {
                  const rows = flatRowsByDay.get(day.date) ?? [];
                  const isToday = day.date === today;

                  return (
                    <section key={day.date} data-journal-day={day.date}>
                      {/* Date heading — aligned with bullet dot left edge; click to focus that day */}
                      <div className="mb-3 flex items-baseline">
                        <button
                          type="button"
                          onClick={() =>
                            setFocus(focus.kind === 'day' ? { kind: 'stream' } : { kind: 'day', date: day.date })
                          }
                          className="text-left text-[24px] font-bold tracking-tight text-neutral-900 transition-opacity hover:opacity-75 dark:text-neutral-100"
                        >
                          {day.date}
                        </button>
                      </div>

                      <div className="flex flex-col">
                        {rows.map((row) => (
                          <JournalNodeRow
                            key={row.node.id}
                            row={row}
                            isToday={isToday}
                            isFocusedTarget={focusTarget?.id === row.node.id}
                            focusCaretOffset={focusTarget?.id === row.node.id ? focusTarget.offset : undefined}
                            dragOverPosition={dragOver?.nodeId === row.node.id ? dragOver.position : null}
                            onFocusHandled={() => setFocusTarget(null)}
                            onRegisterInput={registerInput}
                            onChangeContent={handleChangeContent}
                            onBlurContent={(n) => void flushContent(n)}
                            onToggleFold={(n) => void handleToggleFold(n)}
                            onToggleTodo={(n) => void handleToggleTodo(n)}
                            onZoomIn={(n) => setFocus({ kind: 'node', date: n.date, nodeId: n.id })}
                            onConvertToTask={(n) => void handleConvertToTask(n)}
                            onOpenTask={handleOpenTask}
                            onMoveToToday={(n) => void handleMoveToToday(n)}
                            onDelete={(n) => void handleDeleteNode(n)}
                            onKeyDown={(e, r) => void handleNodeKeyDown(e, r)}
                            onDragStartNode={(n, e) => {
                              e.dataTransfer.effectAllowed = 'move';
                              e.dataTransfer.setData('text/plain', n.id);
                              draggingNodeRef.current = n;
                            }}
                            onDragOverNode={(targetNode, position) => {
                              if (!draggingNodeRef.current || draggingNodeRef.current.id === targetNode.id) return;
                              setDragOver({ nodeId: targetNode.id, position });
                            }}
                            onDragLeaveNode={(targetNode) => {
                              setDragOver((prev) => (prev?.nodeId === targetNode.id ? null : prev));
                            }}
                            onDropOnNode={(targetNode, position) => {
                              const dragged = draggingNodeRef.current;
                              draggingNodeRef.current = null;
                              setDragOver(null);
                              if (!dragged || dragged.id === targetNode.id) return;
                              void handleMoveNode(dragged, {
                                date: targetNode.date,
                                parentId: targetNode.parentId,
                                ...(position === 'before'
                                  ? { beforeNodeId: targetNode.id }
                                  : { afterNodeId: targetNode.id }),
                              });
                            }}
                            onDragEndNode={() => {
                              draggingNodeRef.current = null;
                              setDragOver(null);
                            }}
                          />
                        ))}
                      </div>
                    </section>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        {/* Collapsible Right-Hand Calendar Rail */}
        {calendarOpen && (
          <aside className="hidden w-[256px] shrink-0 border-l border-neutral-200/80 px-3 py-3 lg:block dark:border-white/10">
            <div className="mb-2 px-1 text-[11px] font-medium uppercase tracking-wider text-neutral-400 dark:text-neutral-500">
              Calendar
            </div>
            <JournalCalendar
              existingDates={existingDatesSet}
              selectedDate={anchorDate}
              today={today}
              onSelectDate={(date) => {
                setAnchorDate(date);
                setFocus({ kind: 'stream' });
              }}
            />
          </aside>
        )}
      </div>
    </div>
  );
}
