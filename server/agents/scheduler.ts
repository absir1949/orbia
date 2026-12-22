/**
 * Routine execution & background cron scheduler for Orbia Agents.
 *
 * When a routine fires (either on its cron schedule or via manual "Run now"),
 * it creates a new Desk `session` in the target space, starts an assistant run
 * with the agent's persona & memory, and records the run in `ROUTINES.json`.
 * When the run finishes, `runs.ts` transitions the session to `needs_you` so
 * the user can review and act on it in Desk.
 */
import { randomUUID } from 'node:crypto';
import type { RunAgentRoutineResponse, User } from '../../shared/contracts.js';
import { badRequest, notFound } from '../errors.js';
import * as authStore from '../auth/store.js';
import * as assistantStore from '../assistant/store.js';
import * as runs from '../assistant/runs.js';
import { requireAssistantSpaceAccess } from '../assistant/access.js';
import { resolveAssistantRoute } from '../assistant/providerRouting.js';
import { getAgent } from './store.js';
import { dispatchExternalAgentTurn } from './externalRuntime.js';
import {
  listAgentRoutines,
  listAllEnabledRoutines,
  matchesCron,
  recordRoutineRun,
} from './routines.js';

export async function triggerAgentRoutine(
  agentId: string,
  routineId: string,
  user: User,
): Promise<RunAgentRoutineResponse> {
  const agent = await getAgent(agentId);
  if (!agent) throw notFound('agent');
  const routines = await listAgentRoutines(agentId);
  const routine = routines.find((r) => r.id === routineId);
  if (!routine) throw notFound('routine');

  await requireAssistantSpaceAccess(user, routine.space);
  const model = await assistantStore.getModel(user.id);

  // External runtime agents dispatch via Dispatch + Callback without requiring a built-in AI key.
  if (agent.runtime === 'external' && agent.externalEndpoint) {
    const conversation = await assistantStore.insertConversation({
      userId: user.id,
      title: `[${agent.name}] ${routine.name}`.slice(0, 120),
      cursorAgentId: `agent-${randomUUID()}`,
      model,
      spaceSlug: routine.space,
      kind: 'session',
      deskStatus: 'running',
      linkedPageIds: [],
    });
    const port = process.env.PORT || '4870';
    const callbackBaseUrl = process.env.PUBLIC_URL || `http://127.0.0.1:${port}`;
    const dispatched = await dispatchExternalAgentTurn({
      user,
      conversation,
      agent,
      message: routine.prompt,
      displayMessage: `[Routine: ${routine.name}]\n${routine.prompt}`,
      space: routine.space,
      pageId: null,
      callbackBaseUrl,
    });
    await recordRoutineRun(agent.id, routine.id, dispatched.conversationId);
    return { conversationId: dispatched.conversationId, runId: dispatched.runId, space: routine.space };
  }

  const route = await resolveAssistantRoute(user, routine.space, model);
  if (!route) {
    throw badRequest('No Orbia AI key is configured for this user or space');
  }

  const conversation = await assistantStore.insertConversation({
    userId: user.id,
    title: `[${agent.name}] ${routine.name}`.slice(0, 120),
    cursorAgentId: `agent-${randomUUID()}`,
    model,
    spaceSlug: routine.space,
    kind: 'session',
    deskStatus: 'running',
    linkedPageIds: [],
  });

  const started = await runs.startRun({
    user,
    conversation,
    message: routine.prompt,
    displayMessage: `[Routine: ${routine.name}]\n${routine.prompt}`,
    runMode: 'agent',
    space: routine.space,
    pageId: null,
    currentPath: `/s/${encodeURIComponent(routine.space)}/tasks/${encodeURIComponent(conversation.id)}`,
    route,
    advisorId: agent.id,
  });

  await recordRoutineRun(agent.id, routine.id, started.conversationId);
  return {
    conversationId: started.conversationId,
    runId: started.runId,
    space: routine.space,
  };
}

let schedulerTimer: ReturnType<typeof setInterval> | null = null;
const firedMinuteKeys = new Set<string>();

function minuteKey(date: Date): string {
  return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()} ${date.getHours()}:${date.getMinutes()}`;
}

async function tickRoutines(): Promise<void> {
  const now = new Date();
  const mk = minuteKey(now);
  // Prevent unbounded growth of the dedup set across days.
  if (firedMinuteKeys.size > 500) firedMinuteKeys.clear();

  let enabled: Awaited<ReturnType<typeof listAllEnabledRoutines>>;
  try {
    enabled = await listAllEnabledRoutines();
  } catch {
    return;
  }

  for (const { agentId, routine } of enabled) {
    if (!routine.ownerUserId) continue;
    if (!matchesCron(routine.schedule, now)) continue;
    const key = `${agentId}:${routine.id}:${mk}`;
    if (firedMinuteKeys.has(key)) continue;
    firedMinuteKeys.add(key);

    try {
      const user = await authStore.findUserById(routine.ownerUserId);
      if (!user || user.disabled) continue;
      await triggerAgentRoutine(agentId, routine.id, user);
    } catch (err) {
      // Non-fatal: log and continue checking remaining routines.
      console.error(`[routines] failed to trigger ${agentId}/${routine.id}:`, err instanceof Error ? err.message : err);
    }
  }
}

export function startRoutineScheduler(): void {
  if (schedulerTimer) return;
  schedulerTimer = setInterval(() => {
    void tickRoutines();
  }, 30_000);
  schedulerTimer.unref?.();
}

export function stopRoutineScheduler(): void {
  if (!schedulerTimer) return;
  clearInterval(schedulerTimer);
  schedulerTimer = null;
}
