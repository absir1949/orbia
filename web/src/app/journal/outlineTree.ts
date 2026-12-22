/**
 * Pure tree utilities for the PostgreSQL-backed Journal Outliner.
 * Keeps sibling ordering, visible flattening, ancestor breadcrumbs,
 * subtree checks, and Task payload extraction 100% deterministic and testable.
 */
import type { JournalNode } from '@shared/contracts';

export interface VisibleOutlineRow {
  node: JournalNode;
  depth: number;
  hasChildren: boolean;
  /** Sibling index within its parent's children list. */
  siblingIndex: number;
  siblings: JournalNode[];
}

export function sortNodes(nodes: readonly JournalNode[]): JournalNode[] {
  return [...nodes].sort((a, b) => {
    if (a.position !== b.position) return a.position - b.position;
    return a.createdAt.localeCompare(b.createdAt);
  });
}

/** Builds a parentId -> sorted children map for a single day's nodes. */
export function buildChildrenMap(nodes: readonly JournalNode[]): Map<string | null, JournalNode[]> {
  const byId = new Set(nodes.map((n) => n.id));
  const map = new Map<string | null, JournalNode[]>();
  for (const node of nodes) {
    // Orphan safety: if parentId isn't in this day's list, treat as root.
    const key = node.parentId && byId.has(node.parentId) ? node.parentId : null;
    const list = map.get(key);
    if (list) list.push(node);
    else map.set(key, [node]);
  }
  for (const [key, list] of map) {
    map.set(key, sortNodes(list));
  }
  return map;
}

/**
 * Flattens a day's tree into visible rows in depth-first order.
 * If `zoomRootId` is provided, only descendants of `zoomRootId` are flattened
 * starting at depth 0 (the zoom root itself is rendered as the page heading).
 */
export function flattenVisibleRows(
  nodes: readonly JournalNode[],
  zoomRootId: string | null = null,
): VisibleOutlineRow[] {
  const childrenMap = buildChildrenMap(nodes);
  const out: VisibleOutlineRow[] = [];

  const visit = (parentId: string | null, depth: number) => {
    const siblings = childrenMap.get(parentId) ?? [];
    for (let i = 0; i < siblings.length; i++) {
      const node = siblings[i];
      const kids = childrenMap.get(node.id) ?? [];
      const hasChildren = kids.length > 0;
      out.push({ node, depth, hasChildren, siblingIndex: i, siblings });
      if (hasChildren && !node.collapsed) {
        visit(node.id, depth + 1);
      }
    }
  };

  visit(zoomRootId, 0);
  return out;
}

/** Returns ancestor chain from outermost root down to `targetId` (inclusive). */
export function getNodeAncestors(nodes: readonly JournalNode[], targetId: string): JournalNode[] {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const chain: JournalNode[] = [];
  const seen = new Set<string>();
  let cur = byId.get(targetId);
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    chain.push(cur);
    cur = cur.parentId ? byId.get(cur.parentId) : undefined;
  }
  chain.reverse();
  return chain;
}

/** Returns true if `candidateDescendantId` is equal to `ancestorId` or nested inside it. */
export function isDescendantOrSelf(
  nodes: readonly JournalNode[],
  ancestorId: string,
  candidateDescendantId: string,
): boolean {
  if (ancestorId === candidateDescendantId) return true;
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const seen = new Set<string>();
  let cur = byId.get(candidateDescendantId);
  while (cur && cur.parentId && !seen.has(cur.id)) {
    if (cur.parentId === ancestorId) return true;
    seen.add(cur.id);
    cur = byId.get(cur.parentId);
  }
  return false;
}

/** Formats a node's descendants as indented Markdown for Convert to Task. */
export function formatSubtreeMarkdown(nodes: readonly JournalNode[], rootId: string): string {
  const childrenMap = buildChildrenMap(nodes);
  const lines: string[] = [];

  const walk = (parentId: string, depth: number) => {
    const kids = childrenMap.get(parentId) ?? [];
    for (const child of kids) {
      const prefix = '  '.repeat(depth);
      const todoPrefix =
        child.todoStatus === 'done' ? '[x] ' : child.todoStatus === 'todo' ? '[ ] ' : '';
      lines.push(`${prefix}- ${todoPrefix}${child.content.trim()}`);
      walk(child.id, depth + 1);
    }
  };

  walk(rootId, 0);
  return lines.join('\n').trim();
}

/** Cycles todo state matching Lody Today: plain → todo → done → plain. */
export function nextTodoStatus(current: JournalNode['todoStatus']): JournalNode['todoStatus'] {
  if (current === null) return 'todo';
  if (current === 'todo') return 'done';
  return null;
}

/** Generates a client-side UUID v4 for instant optimistic node creation. */
export function generateNodeId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}
