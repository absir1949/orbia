import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  ArrowUpRight,
  CalendarArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  Focus,
  ListTodo,
  MoreHorizontal,
  Trash2,
} from 'lucide-react';
import type { DeskStatus, JournalNode } from '@shared/contracts';
import type { VisibleOutlineRow } from './outlineTree';

const TASK_STATUS_STYLE: Record<DeskStatus, { dot: string; label: string }> = {
  inbox: { dot: 'bg-neutral-400', label: 'Inbox' },
  needs_you: { dot: 'bg-amber-500', label: 'Needs You' },
  to_review: { dot: 'bg-blue-500', label: 'To Review' },
  running: { dot: 'bg-emerald-500 animate-pulse', label: 'Running' },
  waiting: { dot: 'bg-violet-500', label: 'Waiting' },
  done: { dot: 'bg-neutral-300 dark:bg-neutral-600', label: 'Done' },
};

export interface JournalNodeRowProps {
  row: VisibleOutlineRow;
  isToday: boolean;
  isFocusedTarget: boolean;
  focusCaretOffset?: number | 'end';
  dragOverPosition: 'before' | 'after' | null;
  onFocusHandled: () => void;
  onRegisterInput: (id: string, el: HTMLTextAreaElement | null) => void;
  onChangeContent: (node: JournalNode, content: string) => void;
  onBlurContent: (node: JournalNode) => void;
  onToggleFold: (node: JournalNode) => void;
  onToggleTodo: (node: JournalNode) => void;
  onZoomIn: (node: JournalNode) => void;
  onConvertToTask: (node: JournalNode) => void;
  onOpenTask: (taskId: string, spaceSlug: string | null) => void;
  onMoveToToday: (node: JournalNode) => void;
  onDelete: (node: JournalNode) => void;
  onKeyDown: (e: React.KeyboardEvent<HTMLTextAreaElement>, row: VisibleOutlineRow) => void;
  onDragStartNode: (node: JournalNode, e: React.DragEvent) => void;
  onDragOverNode: (node: JournalNode, position: 'before' | 'after', e: React.DragEvent) => void;
  onDragLeaveNode: (node: JournalNode) => void;
  onDropOnNode: (node: JournalNode, position: 'before' | 'after', e: React.DragEvent) => void;
  onDragEndNode: () => void;
}

const INDENT_PX = 24;

export function JournalNodeRow({
  row,
  isToday,
  isFocusedTarget,
  focusCaretOffset,
  dragOverPosition,
  onFocusHandled,
  onRegisterInput,
  onChangeContent,
  onBlurContent,
  onToggleFold,
  onToggleTodo,
  onZoomIn,
  onConvertToTask,
  onOpenTask,
  onMoveToToday,
  onDelete,
  onKeyDown,
  onDragStartNode,
  onDragOverNode,
  onDragLeaveNode,
  onDropOnNode,
  onDragEndNode,
}: JournalNodeRowProps) {
  const { node, depth, hasChildren } = row;
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);

  // Auto-resize textarea height to fit wrapped lines smoothly.
  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = '0px';
    el.style.height = `${Math.max(24, el.scrollHeight)}px`;
  }, [node.content]);

  // Move focus + caret here when requested by keyboard navigation or creation.
  useEffect(() => {
    if (!isFocusedTarget) return;
    const el = textareaRef.current;
    if (!el) return;
    el.focus();
    const pos =
      focusCaretOffset === 'end' || focusCaretOffset === undefined
        ? el.value.length
        : Math.max(0, Math.min(el.value.length, focusCaretOffset));
    el.setSelectionRange(pos, pos);
    onFocusHandled();
  }, [isFocusedTarget, focusCaretOffset, onFocusHandled]);

  // Close action menu on outside click.
  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    return () => document.removeEventListener('mousedown', onPointerDown);
  }, [menuOpen]);

  const isDone = node.todoStatus === 'done';
  const taskMeta = node.linkedTask ? TASK_STATUS_STYLE[node.linkedTask.deskStatus] : null;

  const handleRowDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    const rect = e.currentTarget.getBoundingClientRect();
    const position: 'before' | 'after' = e.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
    onDragOverNode(node, position, e);
  };

  const handleRowDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    const rect = e.currentTarget.getBoundingClientRect();
    const position: 'before' | 'after' = e.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
    onDropOnNode(node, position, e);
  };

  return (
    <div
      data-journal-node-id={node.id}
      onDragEnter={handleRowDragOver}
      onDragOver={handleRowDragOver}
      onDragLeave={(e) => {
        if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
        onDragLeaveNode(node);
      }}
      onDrop={handleRowDrop}
      style={{ paddingLeft: `${depth * INDENT_PX}px` }}
      className="group relative flex items-start py-[3px]"
    >
      {/* Subtle vertical indent guides for each ancestor level (Lody Today style) */}
      {depth > 0 &&
        Array.from({ length: depth }).map((_, level) => (
          <span
            key={level}
            aria-hidden="true"
            style={{ left: `${level * INDENT_PX + 7}px` }}
            className="pointer-events-none absolute top-0 bottom-0 w-px bg-neutral-200/70 dark:bg-white/[0.08]"
          />
        ))}

      {/* Drag insertion line */}
      {dragOverPosition && (
        <div
          aria-hidden="true"
          style={{ left: `${depth * INDENT_PX}px` }}
          className={`pointer-events-none absolute right-0 z-20 h-[2px] rounded-full bg-blue-500 ${
            dragOverPosition === 'before' ? '-top-[1px]' : '-bottom-[1px]'
          }`}
        />
      )}

      {/* Fold chevron — hangs 17px left of the bullet dot so the dot aligns with the date heading */}
      <div className="relative flex h-[24px] w-[16px] shrink-0 items-center justify-center">
        {hasChildren && (
          <button
            type="button"
            tabIndex={-1}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => onToggleFold(node)}
            aria-label={node.collapsed ? 'Expand node' : 'Collapse node'}
            aria-expanded={!node.collapsed}
            title={node.collapsed ? 'Expand (⌘↓)' : 'Collapse (⌘↑)'}
            className={`absolute -left-[17px] flex h-4 w-4 items-center justify-center rounded text-neutral-400 transition-opacity hover:bg-neutral-200/70 hover:text-neutral-700 dark:text-neutral-500 dark:hover:bg-white/10 dark:hover:text-neutral-200 ${
              node.collapsed ? 'opacity-90' : 'opacity-0 group-hover:opacity-80 focus:opacity-100'
            }`}
          >
            {node.collapsed ? <ChevronRight className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
          </button>
        )}

        {/* Clickable & draggable bullet dot */}
        <button
          type="button"
          tabIndex={-1}
          draggable
          onDragStart={(e) => onDragStartNode(node, e)}
          onDragEnd={onDragEndNode}
          onClick={() => onZoomIn(node)}
          aria-label="Focus on this node"
          title="Click to focus · Drag to reorder"
          className={`flex h-4 w-4 cursor-grab items-center justify-center rounded-full transition-colors active:cursor-grabbing ${
            node.collapsed
              ? 'bg-neutral-900/10 ring-1 ring-neutral-900/20 dark:bg-white/15 dark:ring-white/25'
              : 'hover:bg-neutral-900/10 dark:hover:bg-white/15'
          }`}
        >
          <span
            className={`h-[5px] w-[5px] rounded-full transition-colors ${
              node.collapsed
                ? 'bg-neutral-800 dark:bg-neutral-100'
                : 'bg-neutral-400 group-hover:bg-neutral-700 dark:bg-neutral-500 dark:group-hover:bg-neutral-200'
            }`}
          />
        </button>
      </div>

      {/* Optional todo checkbox */}
      {node.todoStatus !== null && (
        <button
          type="button"
          tabIndex={-1}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => onToggleTodo(node)}
          aria-label={isDone ? 'Mark as incomplete' : 'Mark as complete'}
          className={`mt-[4px] mr-2 ml-1 flex h-[15px] w-[15px] shrink-0 items-center justify-center rounded-[4px] border transition-colors ${
            isDone
              ? 'border-neutral-400 bg-neutral-400 text-white dark:border-neutral-500 dark:bg-neutral-500 dark:text-neutral-950'
              : 'border-neutral-300 bg-white hover:border-neutral-500 dark:border-neutral-600 dark:bg-transparent dark:hover:border-neutral-400'
          }`}
        >
          {isDone && <Check className="h-2.5 w-2.5 stroke-[3]" />}
        </button>
      )}

      {/* Node text + inline live Task pill */}
      <div className="ml-1.5 flex min-w-0 flex-1 flex-col">
        <textarea
          ref={(el) => {
            textareaRef.current = el;
            onRegisterInput(node.id, el);
          }}
          rows={1}
          value={node.content}
          placeholder={depth === 0 && !node.linkedTask ? 'Write a note…' : ''}
          onChange={(e) => onChangeContent(node, e.target.value)}
          onBlur={() => onBlurContent(node)}
          onKeyDown={(e) => onKeyDown(e, row)}
          className={`w-full resize-none overflow-hidden border-none bg-transparent py-0 text-[15px] leading-[24px] outline-none placeholder:text-neutral-300 dark:placeholder:text-neutral-700 ${
            isDone
              ? 'text-neutral-400 line-through dark:text-neutral-500'
              : 'text-neutral-800 dark:text-neutral-100'
          }`}
        />

        {node.linkedTask && taskMeta && (
          <div className="mt-1 mb-0.5 flex items-center">
            <button
              type="button"
              onClick={() => onOpenTask(node.linkedTask!.conversationId, node.linkedTask!.spaceSlug)}
              className="inline-flex max-w-full items-center gap-1.5 rounded-md bg-neutral-100/90 px-2 py-0.5 text-[12px] font-medium text-neutral-700 transition-colors hover:bg-neutral-200/80 dark:bg-white/[0.07] dark:text-neutral-200 dark:hover:bg-white/[0.12]"
            >
              <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${taskMeta.dot}`} />
              <span className="truncate">{node.linkedTask.title}</span>
              <span className="shrink-0 text-[11px] text-neutral-400 dark:text-neutral-500">
                {taskMeta.label}
              </span>
              <ArrowUpRight className="h-3 w-3 shrink-0 text-neutral-400" />
            </button>
          </div>
        )}
      </div>

      {/* Subtle hover node menu (`⋯`) */}
      <div ref={menuRef} className="relative ml-1 flex h-[24px] shrink-0 items-center">
        <button
          type="button"
          tabIndex={-1}
          onClick={() => setMenuOpen((v) => !v)}
          aria-label="Node actions"
          className={`flex h-6 w-6 items-center justify-center rounded-md text-neutral-400 transition-opacity hover:bg-neutral-100 hover:text-neutral-700 dark:hover:bg-white/10 dark:hover:text-neutral-200 ${
            menuOpen ? 'opacity-100' : 'opacity-0 group-hover:opacity-100 focus:opacity-100'
          }`}
        >
          <MoreHorizontal className="h-3.5 w-3.5" />
        </button>

        {menuOpen && (
          <div className="absolute top-full right-0 z-40 mt-1 w-44 rounded-xl border border-neutral-200/90 bg-white p-1 text-xs shadow-lg dark:border-white/15 dark:bg-neutral-900">
            <button
              type="button"
              onClick={() => {
                setMenuOpen(false);
                onZoomIn(node);
              }}
              className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-neutral-700 hover:bg-neutral-100 dark:text-neutral-200 dark:hover:bg-white/10"
            >
              <Focus className="h-3.5 w-3.5 text-neutral-400" />
              <span>Focus on node</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setMenuOpen(false);
                onToggleTodo(node);
              }}
              className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-neutral-700 hover:bg-neutral-100 dark:text-neutral-200 dark:hover:bg-white/10"
            >
              <ListTodo className="h-3.5 w-3.5 text-neutral-400" />
              <span>Toggle todo</span>
            </button>
            {!node.linkedTask && (
              <button
                type="button"
                onClick={() => {
                  setMenuOpen(false);
                  onConvertToTask(node);
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-neutral-700 hover:bg-neutral-100 dark:text-neutral-200 dark:hover:bg-white/10"
              >
                <ArrowUpRight className="h-3.5 w-3.5 text-neutral-400" />
                <span>Convert to Task</span>
              </button>
            )}
            {!isToday && (
              <button
                type="button"
                onClick={() => {
                  setMenuOpen(false);
                  onMoveToToday(node);
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-neutral-700 hover:bg-neutral-100 dark:text-neutral-200 dark:hover:bg-white/10"
              >
                <CalendarArrowUp className="h-3.5 w-3.5 text-neutral-400" />
                <span>Move to Today</span>
              </button>
            )}
            <div className="my-1 h-px bg-neutral-100 dark:bg-white/10" />
            <button
              type="button"
              onClick={() => {
                setMenuOpen(false);
                onDelete(node);
              }}
              className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-red-600 hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-950/40"
            >
              <Trash2 className="h-3.5 w-3.5" />
              <span>Delete</span>
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
