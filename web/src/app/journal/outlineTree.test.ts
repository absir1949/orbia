import { describe, expect, it } from 'vitest';
import type { JournalNode } from '@shared/contracts';
import {
  flattenVisibleRows,
  formatSubtreeMarkdown,
  getNodeAncestors,
  isDescendantOrSelf,
  nextTodoStatus,
} from './outlineTree';

function makeNode(overrides: Partial<JournalNode> & { id: string }): JournalNode {
  return {
    date: '2026-12-22',
    parentId: null,
    position: 1000,
    content: '',
    todoStatus: null,
    collapsed: false,
    taskId: null,
    linkedTask: null,
    createdAt: '2026-12-22T00:00:00.000Z',
    updatedAt: '2026-12-22T00:00:00.000Z',
    ...overrides,
  };
}

describe('outlineTree', () => {
  const nodes: JournalNode[] = [
    makeNode({ id: 'n1', content: 'Ship journal', position: 1000 }),
    makeNode({ id: 'n2', parentId: 'n1', content: 'Add DB table', position: 1000, todoStatus: 'done' }),
    makeNode({ id: 'n3', parentId: 'n1', content: 'Add UI', position: 2000, todoStatus: 'todo' }),
    makeNode({ id: 'n4', parentId: 'n3', content: 'Zoom breadcrumbs', position: 1000 }),
    makeNode({ id: 'n5', content: 'Second root', position: 2000 }),
  ];

  it('flattens tree in depth-first order and skips descendants of collapsed nodes', () => {
    const visible = flattenVisibleRows(nodes);
    expect(visible.map((r) => [r.node.id, r.depth, r.hasChildren])).toEqual([
      ['n1', 0, true],
      ['n2', 1, false],
      ['n3', 1, true],
      ['n4', 2, false],
      ['n5', 0, false],
    ]);

    const collapsed = nodes.map((n) => (n.id === 'n1' ? { ...n, collapsed: true } : n));
    expect(flattenVisibleRows(collapsed).map((r) => r.node.id)).toEqual(['n1', 'n5']);
  });

  it('flattens zoomed subtree starting at depth 0', () => {
    const zoomed = flattenVisibleRows(nodes, 'n1');
    expect(zoomed.map((r) => [r.node.id, r.depth])).toEqual([
      ['n2', 0],
      ['n3', 0],
      ['n4', 1],
    ]);
  });

  it('computes ancestor chain, descendant checks, and task markdown', () => {
    expect(getNodeAncestors(nodes, 'n4').map((n) => n.id)).toEqual(['n1', 'n3', 'n4']);
    expect(isDescendantOrSelf(nodes, 'n1', 'n4')).toBe(true);
    expect(isDescendantOrSelf(nodes, 'n3', 'n5')).toBe(false);
    expect(formatSubtreeMarkdown(nodes, 'n1')).toBe(
      '- [x] Add DB table\n- [ ] Add UI\n  - Zoom breadcrumbs',
    );
    expect(nextTodoStatus(null)).toBe('todo');
    expect(nextTodoStatus('todo')).toBe('done');
    expect(nextTodoStatus('done')).toBeNull();
  });
});
