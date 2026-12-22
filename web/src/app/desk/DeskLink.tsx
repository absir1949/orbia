import { useLocation, useNavigate } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { LayoutGrid } from 'lucide-react';
import { api } from '../api';
import { RowIconBox, kindIconProps } from '../sidebar/PageGlyph';

/**
 * Sidebar entry for the current space's Desk (`/s/:space/desk`), sitting right
 * above the space's page tree. Shows a quiet count of active (non-done) items.
 */
export function DeskLink({ space, onNavigate }: { space: string; onNavigate?: () => void }) {
  const location = useLocation();
  const navigate = useNavigate();
  const baseHref = `/s/${encodeURIComponent(space)}/tasks`;
  const active =
    location.pathname === baseHref ||
    location.pathname.startsWith(`${baseHref}/`) ||
    location.pathname === `/s/${space}/tasks` ||
    location.pathname.startsWith(`/s/${space}/tasks/`);

  const { data } = useQuery({
    queryKey: ['assistant', 'conversations', 'all'],
    queryFn: () =>
      typeof api.listAllDeskItems === 'function'
        ? api.listAllDeskItems()
        : api.listSpaceDeskItems(space),
    enabled: Boolean(space),
    staleTime: 15_000,
  });

  const activeCount = (data?.items ?? []).filter((item) => {
    if (item.kind === 'steward') return false;
    const st = item.deskStatus ?? 'needs_you';
    return st === 'needs_you' || st === 'to_review' || st === 'running';
  }).length;

  return (
    <button
      type="button"
      onClick={() => {
        navigate(baseHref);
        onNavigate?.();
      }}
      aria-current={active ? 'page' : undefined}
      title="Tasks (⌘G / Ctrl+G)"
      className={`flex w-full items-center gap-2 rounded-md py-2 pl-1 pr-2 text-left text-[13px] leading-5 md:py-[3px] ${
        active
          ? 'bg-white font-medium text-neutral-950 shadow-[0_1px_2px_rgb(0_0_0/0.06)] ring-1 ring-neutral-200/90 dark:bg-white/[0.08] dark:text-white dark:shadow-none dark:ring-white/10'
          : 'text-neutral-800 hover:bg-neutral-200/60 dark:text-neutral-200 dark:hover:bg-white/[0.06]'
      }`}
    >
      <RowIconBox>
        <LayoutGrid {...kindIconProps} />
      </RowIconBox>
      <span className="min-w-0 flex-1 truncate">Tasks</span>
      <kbd className="shrink-0 font-sans text-[11px] text-neutral-400 max-md:hidden">
        {/Mac|iPhone|iPad/.test(navigator.platform ?? navigator.userAgent) ? '⌘G' : 'Ctrl+G'}
      </kbd>
      {activeCount > 0 && (
        <span className="shrink-0 rounded-full bg-neutral-200/80 px-1.5 py-px text-[10px] font-medium text-neutral-600 dark:bg-white/10 dark:text-neutral-300">
          {activeCount}
        </span>
      )}
    </button>
  );
}
