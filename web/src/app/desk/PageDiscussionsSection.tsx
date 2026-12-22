import { useQuery } from '@tanstack/react-query';
import { useNavigate } from 'react-router';
import { MessageSquare, Plus } from 'lucide-react';
import type { DeskStatus } from '@shared/contracts';
import { api } from '../api';
import { useLocalStorage } from '../hooks';
import { PanelSection } from '../outline/PanelSection';

const STATUS_DOT: Record<DeskStatus, string> = {
  inbox: 'bg-neutral-400',
  needs_you: 'bg-amber-500',
  to_review: 'bg-emerald-500',
  running: 'bg-blue-500',
  waiting: 'bg-violet-400',
  done: 'bg-neutral-400 dark:bg-neutral-600',
};

export interface PageDiscussionsSectionProps {
  space: string;
  pageId: string;
  variant: 'docked' | 'mobile';
  onNavigate?: () => void;
}

/**
 * Right-rail section on a document page showing Discussions linked to this
 * page, plus a quick "+ Discuss" entry to start a new Discussion with this
 * page pre-attached.
 */
export function PageDiscussionsSection({ space, pageId, variant, onNavigate }: PageDiscussionsSectionProps) {
  const navigate = useNavigate();
  const [open, setOpen] = useLocalStorage('folio:page-discussions-open', true);

  const query = useQuery({
    queryKey: ['assistant', 'conversations', space, 'page', pageId],
    queryFn: () =>
      typeof api.listPageDiscussions === 'function'
        ? api.listPageDiscussions(space, pageId)
        : Promise.resolve({ items: [] }),
    enabled: Boolean(space && pageId),
    staleTime: 15_000,
    retry: false,
  });

  const items = query.data?.items ?? [];

  function openNewDiscussion() {
    navigate(`/s/${encodeURIComponent(space)}/tasks/new?doc=${encodeURIComponent(pageId)}`);
    onNavigate?.();
  }

  return (
    <PanelSection
      label="Discussions"
      count={items.length}
      open={open}
      onToggle={() => setOpen((v) => !v)}
      toggleTitle={open ? 'Hide discussions' : 'Show discussions'}
      actions={
        <button
          type="button"
          onClick={openNewDiscussion}
          title="Start a discussion about this page"
          className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-[11px] font-medium text-neutral-500 hover:bg-neutral-100 hover:text-neutral-900 dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-neutral-100"
        >
          <Plus size={12} />
          <span>Discuss</span>
        </button>
      }
    >
      {items.length === 0 ? (
        <p className="text-[12px] text-neutral-400 dark:text-neutral-500">
          No discussions linked yet.
        </p>
      ) : (
        <ul className="flex flex-col gap-1">
          {items.map((item) => (
            <li key={item.conversationId}>
              <button
                type="button"
                onClick={() => {
                  const targetSpace = item.spaceSlug || space;
                  navigate(`/s/${encodeURIComponent(targetSpace)}/tasks/${encodeURIComponent(item.conversationId)}`);
                  onNavigate?.();
                }}
                title={item.title || 'Untitled discussion'}
                className={`flex w-full items-start gap-2 rounded-[5px] px-1.5 text-left text-[13px] leading-[1.35] text-neutral-700 hover:bg-black/[0.045] hover:text-neutral-900 dark:text-neutral-300 dark:hover:bg-white/5 dark:hover:text-neutral-100 ${
                  variant === 'docked' ? 'py-1' : 'py-1.5'
                }`}
              >
                <span
                  className={`mt-[5px] h-1.5 w-1.5 shrink-0 rounded-full ${STATUS_DOT[item.deskStatus ?? 'needs_you']}`}
                  aria-hidden="true"
                />
                <span className="min-w-0 flex-1 line-clamp-2">
                  {item.title || 'Untitled discussion'}
                </span>
                <MessageSquare
                  size={12}
                  className="mt-[3px] shrink-0 text-neutral-400 dark:text-neutral-500"
                  aria-hidden="true"
                />
              </button>
            </li>
          ))}
        </ul>
      )}
    </PanelSection>
  );
}
