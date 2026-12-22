import { useState } from 'react';
import { useNavigate } from 'react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Clock, ExternalLink, Play, Plus, Trash2 } from 'lucide-react';
import type { AgentRoutine } from '@shared/contracts';
import { api } from '../api';
import { useToast } from '../ui/Toast';

const SCHEDULE_PRESETS = [
  { label: 'Daily 09:00', cron: '0 9 * * *' },
  { label: 'Weekdays 09:00', cron: '0 9 * * 1-5' },
  { label: 'Every hour', cron: '0 * * * *' },
  { label: 'Weekly Mon 09:00', cron: '0 9 * * 1' },
] as const;

export interface AgentRoutinesTabProps {
  agentId: string;
  currentSpace: string;
  spaces: ReadonlyArray<{ slug: string; name?: string }>;
}

/**
 * Routines tab inside the Agent workbench (`agents/<id>/ROUTINES.json`).
 * Lets the user schedule recurring tasks for this agent that automatically
 * land as `session` items in Desk (ending in `Needs You` for review), and
 * supports one-click "Run now" to test immediately.
 */
export function AgentRoutinesTab({ agentId, currentSpace, spaces }: AgentRoutinesTabProps) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const toast = useToast();

  const [creating, setCreating] = useState(false);
  const [name, setName] = useState('');
  const [schedule, setSchedule] = useState('0 9 * * *');
  const [space, setSpace] = useState(currentSpace || spaces[0]?.slug || '');
  const [prompt, setPrompt] = useState('');

  const routinesQuery = useQuery({
    queryKey: ['agents', agentId, 'routines'],
    queryFn: () => api.listAgentRoutines(agentId),
    enabled: Boolean(agentId),
  });

  const createMutation = useMutation({
    mutationFn: () =>
      api.createAgentRoutine(agentId, {
        name: name.trim(),
        schedule: schedule.trim(),
        space: space.trim(),
        prompt: prompt.trim(),
        enabled: true,
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['agents', agentId, 'routines'] });
      setCreating(false);
      setName('');
      setPrompt('');
      toast('Routine created');
    },
    onError: (err) => toast(err instanceof Error ? err.message : 'Failed to create routine', 'error'),
  });

  const toggleMutation = useMutation({
    mutationFn: (r: AgentRoutine) => api.updateAgentRoutine(agentId, r.id, { enabled: !r.enabled }),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['agents', agentId, 'routines'] }),
    onError: (err) => toast(err instanceof Error ? err.message : 'Failed to update routine', 'error'),
  });

  const deleteMutation = useMutation({
    mutationFn: (routineId: string) => api.deleteAgentRoutine(agentId, routineId),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['agents', agentId, 'routines'] });
      toast('Routine deleted');
    },
    onError: (err) => toast(err instanceof Error ? err.message : 'Failed to delete routine', 'error'),
  });

  const runMutation = useMutation({
    mutationFn: (routineId: string) => api.runAgentRoutine(agentId, routineId),
    onSuccess: (res) => {
      void queryClient.invalidateQueries({ queryKey: ['agents', agentId, 'routines'] });
      void queryClient.invalidateQueries({ queryKey: ['assistant', 'conversations', res.space] });
      toast('Routine started on Desk');
      navigate(`/s/${encodeURIComponent(res.space)}/tasks/${encodeURIComponent(res.conversationId)}`);
    },
    onError: (err) => toast(err instanceof Error ? err.message : 'Failed to run routine', 'error'),
  });

  const routines = routinesQuery.data?.items ?? [];

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center justify-between gap-3">
        <p className="text-xs text-neutral-500 dark:text-neutral-400">
          Stored in{' '}
          <code className="rounded bg-neutral-100 px-1 py-0.5 text-[11px] dark:bg-neutral-800">
            agents/{agentId}/ROUTINES.json
          </code>
          . Each run creates a Desk task and stops in <strong>Needs You</strong> for review.
        </p>
        {!creating && (
          <button
            type="button"
            onClick={() => {
              setSpace(currentSpace || spaces[0]?.slug || '');
              setCreating(true);
            }}
            className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md bg-neutral-900 px-3 text-xs font-medium text-white hover:bg-neutral-800 dark:bg-neutral-100 dark:text-neutral-900 dark:hover:bg-neutral-200"
          >
            <Plus size={13} />
            <span>New routine</span>
          </button>
        )}
      </div>

      {creating && (
        <div className="flex flex-col gap-3 rounded-xl border border-neutral-200 bg-neutral-50/70 p-4 dark:border-neutral-800 dark:bg-neutral-900/40">
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="flex flex-col gap-1 text-xs">
              <span className="font-medium text-neutral-600 dark:text-neutral-300">Name</span>
              <input
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g. Daily Product Tweet"
                className="rounded-md border border-neutral-200 bg-white px-2.5 py-1.5 text-sm text-neutral-900 focus:border-neutral-400 focus:outline-none dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-100"
              />
            </label>
            <label className="flex flex-col gap-1 text-xs">
              <span className="font-medium text-neutral-600 dark:text-neutral-300">Space</span>
              <select
                value={space}
                onChange={(e) => setSpace(e.target.value)}
                className="rounded-md border border-neutral-200 bg-white px-2.5 py-1.5 text-sm text-neutral-900 focus:border-neutral-400 focus:outline-none dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-100"
              >
                {spaces.map((s) => (
                  <option key={s.slug} value={s.slug}>
                    {s.name || s.slug}
                  </option>
                ))}
              </select>
            </label>
          </div>

          <div className="flex flex-col gap-1.5 text-xs">
            <span className="font-medium text-neutral-600 dark:text-neutral-300">Schedule (5-field cron)</span>
            <div className="flex flex-wrap items-center gap-1.5">
              {SCHEDULE_PRESETS.map((p) => (
                <button
                  key={p.cron}
                  type="button"
                  onClick={() => setSchedule(p.cron)}
                  className={`rounded-full border px-2.5 py-0.5 text-[11px] transition-colors ${
                    schedule === p.cron
                      ? 'border-neutral-900 bg-neutral-900 text-white dark:border-neutral-100 dark:bg-neutral-100 dark:text-neutral-900'
                      : 'border-neutral-200 bg-white text-neutral-600 hover:border-neutral-300 dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-400'
                  }`}
                >
                  {p.label}
                </button>
              ))}
              <input
                type="text"
                value={schedule}
                onChange={(e) => setSchedule(e.target.value)}
                aria-label="Cron expression"
                className="w-36 rounded-md border border-neutral-200 bg-white px-2 py-0.5 font-mono text-xs text-neutral-800 focus:border-neutral-400 focus:outline-none dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-200"
              />
            </div>
          </div>

          <label className="flex flex-col gap-1 text-xs">
            <span className="font-medium text-neutral-600 dark:text-neutral-300">Task prompt</span>
            <textarea
              rows={4}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder="e.g. Read recent Journal notes and product docs, then draft 1 concise tweet for today and wait for my review."
              className="resize-none rounded-md border border-neutral-200 bg-white p-2.5 text-sm text-neutral-900 focus:border-neutral-400 focus:outline-none dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-100"
            />
          </label>

          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setCreating(false)}
              className="rounded-md border border-neutral-200 px-3 py-1.5 text-xs font-medium text-neutral-600 hover:bg-neutral-100 dark:border-neutral-700 dark:text-neutral-300 dark:hover:bg-neutral-800"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={!name.trim() || !prompt.trim() || !space.trim() || createMutation.isPending}
              onClick={() => createMutation.mutate()}
              className="rounded-md bg-neutral-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-neutral-800 disabled:opacity-40 dark:bg-neutral-100 dark:text-neutral-900 dark:hover:bg-neutral-200"
            >
              {createMutation.isPending ? 'Saving...' : 'Create routine'}
            </button>
          </div>
        </div>
      )}

      {routines.length === 0 && !creating ? (
        <div className="rounded-xl border border-dashed border-neutral-200 py-10 text-center dark:border-neutral-800">
          <Clock size={20} className="mx-auto text-neutral-300 dark:text-neutral-600" />
          <p className="mt-2 text-sm font-medium text-neutral-600 dark:text-neutral-300">No routines scheduled yet</p>
          <p className="mt-1 text-xs text-neutral-400 dark:text-neutral-500">
            Schedule this agent to wake up automatically and drop drafts or reports into Desk.
          </p>
        </div>
      ) : (
        <div className="flex flex-col gap-2.5">
          {routines.map((r) => (
            <div
              key={r.id}
              className="flex flex-col gap-2 rounded-xl border border-neutral-200 bg-white p-4 dark:border-neutral-800 dark:bg-neutral-900/40"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2.5">
                  <button
                    type="button"
                    role="switch"
                    aria-checked={r.enabled}
                    aria-label={`Toggle ${r.name}`}
                    onClick={() => toggleMutation.mutate(r)}
                    className={`relative h-5 w-9 shrink-0 rounded-full transition-colors ${
                      r.enabled ? 'bg-emerald-500' : 'bg-neutral-300 dark:bg-neutral-700'
                    }`}
                  >
                    <span
                      className={`absolute top-0.5 left-0.5 h-4 w-4 rounded-full bg-white shadow-xs transition-transform ${
                        r.enabled ? 'translate-x-4' : 'translate-x-0'
                      }`}
                    />
                  </button>
                  <span className="text-sm font-semibold text-neutral-900 dark:text-neutral-100">{r.name}</span>
                  <code className="rounded bg-neutral-100 px-1.5 py-0.5 text-[11px] text-neutral-600 dark:bg-neutral-800 dark:text-neutral-300">
                    {r.schedule}
                  </code>
                  <span className="rounded bg-neutral-100 px-1.5 py-0.5 text-[11px] text-neutral-500 dark:bg-neutral-800 dark:text-neutral-400">
                    {r.space}
                  </span>
                </div>

                <div className="flex items-center gap-1.5">
                  {r.lastConversationId && (
                    <button
                      type="button"
                      onClick={() =>
                        navigate(
                          `/s/${encodeURIComponent(r.space)}/tasks/${encodeURIComponent(r.lastConversationId!)}`,
                        )
                      }
                      className="inline-flex h-7 items-center gap-1 rounded-md border border-neutral-200 px-2 text-[11px] font-medium text-neutral-600 hover:bg-neutral-50 dark:border-neutral-700 dark:text-neutral-300 dark:hover:bg-neutral-800"
                    >
                      <ExternalLink size={11} />
                      <span>Last run</span>
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={runMutation.isPending}
                    onClick={() => runMutation.mutate(r.id)}
                    className="inline-flex h-7 items-center gap-1 rounded-md bg-neutral-900 px-2.5 text-[11px] font-medium text-white hover:bg-neutral-800 disabled:opacity-40 dark:bg-neutral-100 dark:text-neutral-900 dark:hover:bg-neutral-200"
                  >
                    <Play size={11} />
                    <span>Run now</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      if (window.confirm(`Delete routine "${r.name}"?`)) {
                        deleteMutation.mutate(r.id);
                      }
                    }}
                    aria-label={`Delete ${r.name}`}
                    className="flex h-7 w-7 items-center justify-center rounded-md text-neutral-400 hover:bg-red-50 hover:text-red-600 dark:hover:bg-red-950/40 dark:hover:text-red-400"
                  >
                    <Trash2 size={13} />
                  </button>
                </div>
              </div>

              <p className="line-clamp-2 text-xs leading-relaxed text-neutral-600 dark:text-neutral-400">
                {r.prompt}
              </p>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
