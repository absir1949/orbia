// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router';
import { ToastProvider } from '../ui/Toast';
import { DeskPage } from './DeskPage';

const { listAllDeskItems, listSpaceDeskItems, createDeskItem, updateAssistantConversation } = vi.hoisted(() => ({
  listAllDeskItems: vi.fn(),
  listSpaceDeskItems: vi.fn(),
  createDeskItem: vi.fn(),
  updateAssistantConversation: vi.fn(),
}));

vi.mock('../api', () => ({
  api: {
    listAllDeskItems,
    listSpaceDeskItems,
    createDeskItem,
    updateAssistantConversation,
  },
}));

function renderDesk() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <MemoryRouter initialEntries={['/s/orbia/tasks']}>
          <Routes>
            <Route path="/s/:space/tasks" element={<DeskPage />} />
          </Routes>
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

describe('DeskPage', () => {
  afterEach(() => {
    cleanup();
    window.localStorage.clear();
    listAllDeskItems.mockReset();
    listSpaceDeskItems.mockReset();
    createDeskItem.mockReset();
    updateAssistantConversation.mockReset();
  });

  it('groups threads into Inbox, Needs You, To Review, Running and keeps Done collapsed until expanded', async () => {
    const now = new Date().toISOString();
    listAllDeskItems.mockResolvedValue({
      items: [
        { conversationId: 'c0', title: 'Update early-bird date', model: 'auto', spaceSlug: 'orbia', kind: 'discussion', deskStatus: 'inbox', linkedPageIds: [], createdAt: now, updatedAt: now },
        { conversationId: 'c1', title: 'Clarify pricing', model: 'auto', spaceSlug: 'orbia', kind: 'discussion', deskStatus: 'needs_you', linkedPageIds: [], createdAt: now, updatedAt: now },
        { conversationId: 'c2', title: 'Review PR #5', model: 'auto', spaceSlug: '1step', kind: 'session', deskStatus: 'to_review', linkedPageIds: ['p1'], createdAt: now, updatedAt: now },
        { conversationId: 'c3', title: 'Finished spec', model: 'auto', spaceSlug: 'orbia', kind: 'discussion', deskStatus: 'done', linkedPageIds: [], createdAt: now, updatedAt: now },
      ],
    });
    listSpaceDeskItems.mockResolvedValue({
      items: [
        { conversationId: 'c0', title: 'Update early-bird date', model: 'auto', spaceSlug: 'orbia', kind: 'discussion', deskStatus: 'inbox', linkedPageIds: [], createdAt: now, updatedAt: now },
        { conversationId: 'c1', title: 'Clarify pricing', model: 'auto', spaceSlug: 'orbia', kind: 'discussion', deskStatus: 'needs_you', linkedPageIds: [], createdAt: now, updatedAt: now },
      ],
    });

    renderDesk();

    await waitFor(() => expect(screen.getByText('Update early-bird date')).toBeTruthy());
    expect(screen.getByText('Clarify pricing')).toBeTruthy();
    expect(screen.getByText('Review PR #5')).toBeTruthy();
    // Done column starts collapsed so completed items do not clutter the desk.
    expect(screen.queryByText('Finished spec')).toBeNull();

    fireEvent.click(screen.getByTitle('Expand Done'));
    await waitFor(() => expect(screen.getByText('Finished spec')).toBeTruthy());

    // Switching from All to current space filters out other spaces' cards.
    fireEvent.click(screen.getByRole('button', { name: 'orbia' }));
    await waitFor(() => expect(screen.queryByText('Review PR #5')).toBeNull());
  });

  it('captures a new Inbox task through the New Task modal without starting a chat run', async () => {
    listAllDeskItems.mockResolvedValue({ items: [] });
    createDeskItem.mockResolvedValue({
      conversationId: 'new-1',
      title: 'Trim chapter 10',
      model: 'auto',
      spaceSlug: 'orbia',
      kind: 'discussion',
      deskStatus: 'inbox',
      linkedPageIds: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    renderDesk();

    fireEvent.click(await screen.findByRole('button', { name: 'New Task' }));
    const input = await screen.findByPlaceholderText('Task title…');
    fireEvent.change(input, { target: { value: 'Trim chapter 10' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save to Inbox' }));

    await waitFor(() =>
      expect(createDeskItem).toHaveBeenCalledWith({
        title: 'Trim chapter 10',
        space: 'orbia',
        deskStatus: 'inbox',
      }),
    );
  });

  it('moves a Needs You card to Waiting or Done when dropped onto the contextual drop zones', async () => {
    const now = new Date().toISOString();
    listAllDeskItems.mockResolvedValue({
      items: [
        { conversationId: 'c1', title: 'Clarify pricing', model: 'auto', spaceSlug: 'orbia', kind: 'discussion', deskStatus: 'needs_you', linkedPageIds: [], createdAt: now, updatedAt: now },
      ],
    });
    updateAssistantConversation.mockResolvedValue({ conversationId: 'c1', deskStatus: 'waiting' });

    renderDesk();

    const card = (await screen.findByText('Clarify pricing')).closest('[draggable="true"]')!;
    const dataTransfer = {
      effectAllowed: 'none',
      dropEffect: 'none',
      setData: vi.fn(),
      getData: vi.fn(() => 'c1'),
    };

    fireEvent.dragStart(card, { dataTransfer });
    const waitingZone = await screen.findByTestId('drop-waiting');
    fireEvent.dragEnter(waitingZone, { dataTransfer });
    fireEvent.dragOver(waitingZone, { dataTransfer });
    fireEvent.drop(waitingZone, { dataTransfer });

    await waitFor(() =>
      expect(updateAssistantConversation).toHaveBeenCalledWith('c1', { deskStatus: 'waiting' }),
    );

    fireEvent.dragStart(card, { dataTransfer });
    const doneZone = await screen.findByTestId('drop-done');
    fireEvent.dragEnter(doneZone, { dataTransfer });
    fireEvent.dragOver(doneZone, { dataTransfer });
    fireEvent.drop(doneZone, { dataTransfer });

    await waitFor(() =>
      expect(updateAssistantConversation).toHaveBeenCalledWith('c1', { deskStatus: 'done' }),
    );
  });
});
