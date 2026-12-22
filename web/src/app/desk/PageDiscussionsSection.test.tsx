// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import { PageDiscussionsSection } from './PageDiscussionsSection';

const listPageDiscussions = vi.fn();
vi.mock('../api', () => ({
  api: {
    listPageDiscussions: (...args: unknown[]) => listPageDiscussions(...args),
  },
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  localStorage.clear();
});

function LocationProbe() {
  const loc = useLocation();
  return <div data-testid="location">{loc.pathname + loc.search}</div>;
}

function renderSection() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/s/orbia/p/doc-1']}>
        <Routes>
          <Route
            path="/s/:space/p/:id"
            element={<PageDiscussionsSection space="orbia" pageId="doc-1" variant="docked" />}
          />
          <Route path="/s/:space/tasks/:conversationId" element={<div />} />
        </Routes>
        <LocationProbe />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('PageDiscussionsSection', () => {
  it('lists linked discussions and navigates to a selected discussion', async () => {
    listPageDiscussions.mockResolvedValue({
      items: [
        {
          conversationId: 'conv-42',
          title: 'Product philosophy review',
          model: 'auto',
          spaceSlug: 'orbia',
          kind: 'discussion',
          deskStatus: 'needs_you',
          linkedPageIds: ['doc-1'],
          createdAt: '2026-12-16T10:00:00Z',
          updatedAt: '2026-12-16T10:05:00Z',
          activeRunId: null,
        },
      ],
    });

    renderSection();

    const item = await screen.findByText('Product philosophy review');
    expect(listPageDiscussions).toHaveBeenCalledWith('orbia', 'doc-1');

    fireEvent.click(item);
    await waitFor(() => {
      expect(screen.getByTestId('location').textContent).toBe('/s/orbia/tasks/conv-42');
    });
  });

  it('starts a new discussion pre-linked to the current page', async () => {
    listPageDiscussions.mockResolvedValue({ items: [] });

    renderSection();
    await screen.findByText('No discussions linked yet.');

    fireEvent.click(screen.getByRole('button', { name: 'Discuss' }));
    await waitFor(() => {
      expect(screen.getByTestId('location').textContent).toBe('/s/orbia/tasks/new?doc=doc-1');
    });
  });
});
