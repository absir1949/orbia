// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router';
import { localJournalDate, shiftJournalDate } from '@shared/journal';
import type { JournalNode } from '@shared/contracts';
import { ToastProvider } from '../ui/Toast';
import { JournalPage } from './JournalPage';

const {
  getJournalStream,
  createJournalNode,
  updateJournalNode,
  moveJournalNode,
  deleteJournalNode,
  createDeskItem,
  todayRef,
} = vi.hoisted(() => ({
  getJournalStream: vi.fn(),
  createJournalNode: vi.fn(),
  updateJournalNode: vi.fn(),
  moveJournalNode: vi.fn(),
  deleteJournalNode: vi.fn(),
  createDeskItem: vi.fn(),
  todayRef: { current: '' },
}));

vi.mock('./useToday', () => ({
  useToday: () => todayRef.current,
}));

vi.mock('../api', () => ({
  api: {
    listSpaces: vi.fn(async () => ({ spaces: [{ slug: 'home', name: 'Home' }] })),
    getJournalStream,
    createJournalNode,
    updateJournalNode,
    moveJournalNode,
    deleteJournalNode,
    createDeskItem,
  },
}));

function makeNode(overrides: Partial<JournalNode> & { id: string; date: string }): JournalNode {
  return {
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

function renderJournal() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <MemoryRouter initialEntries={['/s/home/journal']}>
          <Routes>
            <Route path="/s/:space/journal" element={<JournalPage />} />
          </Routes>
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

describe('JournalPage native outliner', () => {
  beforeEach(() => {
    todayRef.current = localJournalDate();
  });

  afterEach(() => {
    cleanup();
    window.localStorage.clear();
    getJournalStream.mockReset();
    createJournalNode.mockReset();
    updateJournalNode.mockReset();
    moveJournalNode.mockReset();
    deleteJournalNode.mockReset();
    createDeskItem.mockReset();
  });

  it('renders continuous day stream, folds children, zooms into a node, and converts a node to a Task', async () => {
    const today = todayRef.current;
    const yesterday = shiftJournalDate(today, -1);

    const parent = makeNode({ id: 'n-parent', date: today, content: 'Plan Q1 launch', position: 1000 });
    const child = makeNode({ id: 'n-child', date: today, parentId: 'n-parent', content: 'Draft blog post', position: 1000 });
    const past = makeNode({ id: 'n-past', date: yesterday, content: 'Yesterday note', position: 1000 });

    getJournalStream.mockResolvedValue({
      dates: [today, yesterday],
      days: [
        { date: today, nodes: [parent, child] },
        { date: yesterday, nodes: [past] },
      ],
    });
    updateJournalNode.mockImplementation(async (id: string, body: Partial<JournalNode>) => ({
      ...(id === 'n-parent' ? parent : child),
      ...body,
      linkedTask: body.taskId
        ? { conversationId: body.taskId, title: 'Plan Q1 launch', deskStatus: 'inbox', spaceSlug: 'home' }
        : null,
    }));
    createDeskItem.mockResolvedValue({
      conversationId: 'task-1',
      title: 'Plan Q1 launch',
      spaceSlug: 'home',
      deskStatus: 'inbox',
    });

    renderJournal();

    // Continuous day stream shows Today and Yesterday together.
    await waitFor(() => expect(screen.getByDisplayValue('Plan Q1 launch')).toBeTruthy());
    expect(screen.getByDisplayValue('Draft blog post')).toBeTruthy();
    expect(screen.getByDisplayValue('Yesterday note')).toBeTruthy();

    // Collapse parent hides its child.
    fireEvent.click(screen.getByRole('button', { name: 'Collapse node' }));
    await waitFor(() => expect(screen.queryByDisplayValue('Draft blog post')).toBeNull());
    expect(updateJournalNode).toHaveBeenCalledWith('n-parent', { collapsed: true });

    // Expand parent shows child again.
    fireEvent.click(screen.getByRole('button', { name: 'Expand node' }));
    await waitFor(() => expect(screen.getByDisplayValue('Draft blog post')).toBeTruthy());

    // Click bullet dot to zoom into parent node.
    const focusBtns = screen.getAllByRole('button', { name: 'Focus on this node' });
    fireEvent.click(focusBtns[0]);
    await waitFor(() => expect(screen.queryByDisplayValue('Yesterday note')).toBeNull());
    expect(screen.getByRole('button', { name: 'Back to Today' })).toBeTruthy();

    // Convert zoomed node to a Task.
    fireEvent.click(screen.getByRole('button', { name: 'Convert to Task' }));
    await waitFor(() =>
      expect(createDeskItem).toHaveBeenCalledWith({
        title: 'Plan Q1 launch',
        space: 'home',
        deskStatus: 'inbox',
      }),
    );
    expect(updateJournalNode).toHaveBeenCalledWith('n-parent', { taskId: 'task-1' });
  });
});
