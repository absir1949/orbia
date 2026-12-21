import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useLocation, useNavigate, matchPath } from 'react-router';
import { useTranslation } from 'react-i18next';
import { ChevronUp, Loader2, Send, Settings, Shield, Sparkles, Square, Wand2, X } from 'lucide-react';
import type { AssistantFeedbackRating, AssistantMessage, AssistantRunMode } from '@shared/contracts';
import { api } from '../api';
import { useAssistantRun } from './runState';
import { runErrorText } from './runError';
import { ApprovalCard, ApprovalOutcomeLine } from './ApprovalCard';
import { runStepParts } from './runStream';
import { useRunElapsed } from './useRunElapsed';
import { useApiErrorText } from '../errorText';
import { useActivePageId, useLocalStorage } from '../hooks';
import { useToast } from '../ui/Toast';
import { AssistantSettingsModal } from './AssistantSettingsModal';
import { AssistantMessageContent, AssistantStreamingContent } from './AssistantMessageContent';
import { canEditContent } from '../auth/roles';
import { writingRulesFixMessage, writingRulesLanguageName } from './writingRulesPrompt';
import type { PendingAssistantAsk } from './AssistantHost';
import { AssistantFeedbackButtons, useAssistantFeedback } from './AssistantFeedback';
import { AssistantSurveyCard } from './AssistantSurvey';
import { useAssistantWarm } from './useAssistantWarm';
import { localJournalDate } from '@shared/journal';
import '../i18n/register';

export interface AssistantPanelProps {
  /**
   * Panel stays mounted while closed (`open` only toggles CSS `hidden`) —
   * historically so a running stream survived, but a run is server-side
   * tracked by AssistantRunProvider now regardless of this panel's
   * mount/open state (see runState.tsx). Kept mounted anyway: cheaper than
   * re-fetching the conversation/settings queries on every toggle.
   */
  open: boolean;
  onClose: () => void;
  /** A request from elsewhere in the app (AssistantHost.ask): sent once the panel is ready, then reported through `onAskHandled`. */
  pendingAsk?: PendingAssistantAsk | null;
  onAskHandled?: (id: number) => void;
}

const QUICK_PROMPTS = [
  "What's waiting for me on Desk?",
  "Summarize today's journal",
  'List my agents',
] as const;

export function AssistantPanel({ open, onClose, pendingAsk = null, onAskHandled }: AssistantPanelProps) {
  const { t, i18n } = useTranslation('app');
  const errorText = useApiErrorText();
  const showToast = useToast();
  const run = useAssistantRun();
  const queryClient = useQueryClient();
  const location = useLocation();
  const navigate = useNavigate();
  const pageId = useActivePageId();
  const currentPath = location.pathname;
  const panelRef = useRef<HTMLElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform ?? navigator.userAgent);
  const shortcut = isMac ? '⌘I' : 'Ctrl+I';
  // Mounted above the route tree (AssistantHost), so the space comes from the
  // URL rather than from a Sidebar prop — null outside /s/<space>/…
  const space = matchPath('/s/:space/*', currentPath)?.params.space ?? matchPath('/s/:space', currentPath)?.params.space ?? null;
  const { data: spacesData } = useQuery({ queryKey: ['spaces'], queryFn: api.listSpaces });
  const agentRules = space ? spacesData?.spaces.find((s) => s.slug === space)?.agentRules : undefined;

  const [pendingMessages, setPendingMessages] = useState<AssistantMessage[]>([]);
  const [draft, setDraft] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [writingRulesCheck, setWritingRulesCheck] = useState<{ conversationId: string; pageId: string; title: string } | null>(null);
  const [engagedSurveyId, setEngagedSurveyId] = useState<string | null>(null);
  const [finishedSurveyIds, setFinishedSurveyIds] = useState<string[]>([]);
  const bottomRef = useRef<HTMLDivElement>(null);
  const busy = run.isRunning || isSubmitting;

  // Per space: a space admin's shared key (source 'space') exists only while the chat is opened in that space.
  const settings = useQuery({ queryKey: ['assistant', 'settings', space], queryFn: () => api.getAssistantSettings(space) });
  // Single continuous Orbia Steward conversation — always queries `steward=1`, never a Desk Discussion.
  const conversation = useQuery({
    queryKey: ['assistant', 'chat', 'steward'],
    queryFn: () => api.getStewardConversation(),
    enabled: !isSubmitting,
  });

  // Tells the run hook whether it's OK to toast "finished" — only while this
  // panel isn't visible (open prop only toggles CSS `hidden`, panel itself
  // stays mounted, so this must track `open`, not mount/unmount).
  useEffect(() => {
    run.setPanelOpen(open);
    return () => run.setPanelOpen(false);
    // run.setPanelOpen is stable (useCallback, [] deps in runState.tsx) — `run` itself
    // is a fresh object every provider render, so depending on it would refire every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, run.setPanelOpen]);

  // Auto-focus the composer when summoned via Cmd/Ctrl+I or the bottom-right launcher.
  useEffect(() => {
    if (open) {
      requestAnimationFrame(() => textareaRef.current?.focus());
    }
  }, [open]);

  // Dismiss cleanly when clicking outside the popup (unless a nested settings modal is open).
  useEffect(() => {
    if (!open || settingsOpen) return;
    function onPointerDown(event: PointerEvent) {
      const target = event.target as Node | null;
      if (!target) return;
      if (panelRef.current?.contains(target)) return;
      onClose();
    }
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [open, settingsOpen, onClose]);

  // Only mirror a run when it belongs to this steward stream (so background Desk
  // Discussions do not hijack the Orbia companion popup).
  const stewardConversationId = conversation.data?.conversationId ?? null;
  const isStewardRun = Boolean(
    run.isRunning &&
      run.activeRun &&
      (run.activeRun.conversationId === stewardConversationId || isSubmitting),
  );

  // A run's finished message, applied optimistically the instant it lands
  // (deduped by id below) rather than waiting for the invalidated query's
  // refetch — see runState.tsx's `lastMessage` doc comment.
  useEffect(() => {
    const message = run.lastMessage;
    if (!message) return;
    if (run.activeRun && stewardConversationId && run.activeRun.conversationId !== stewardConversationId) return;
    setPendingMessages((current) => (current.some((m) => m.id === message.id) ? current : [...current, message]));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [run.lastMessage]);

  // Once the invalidated conversation query has actually refetched, its
  // `messages` is the authoritative list — drop the optimistic overlay.
  useEffect(() => {
    setPendingMessages([]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conversation.dataUpdatedAt]);

  useEffect(() => {
    if (!open) return;
    function onKey(event: KeyboardEvent) {
      if (event.key === 'Escape') onClose();
    }
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [pendingMessages, conversation.data?.messages, run.isRunning, run.streamText]);

  const ready = Boolean(settings.data && settings.data.runtimeAvailable && settings.data.apiKeyConfigured);
  const storedMessages = conversation.data?.messages ?? [];
  const messages = useMemo(() => [...storedMessages, ...pendingMessages], [storedMessages, pendingMessages]);
  const activeConversationId = conversation.data?.conversationId ?? null;
  const chatModelDiffers = Boolean(conversation.data?.conversationId && conversation.data.model && settings.data?.model && conversation.data.model !== settings.data.model);
  const ownRoute = Boolean(conversation.data?.conversationId && conversation.data.model);
  const routeModel = ownRoute ? conversation.data?.routeModel : settings.data?.routeModel;
  const routeHost = ownRoute ? conversation.data?.endpointHost : settings.data?.endpointHost;
  // The panel became visible: let the server get ready (no model call; useAssistantWarm.ts).
  useAssistantWarm({ open, ready, conversationId: activeConversationId, runMode: 'agent', space, pageId: pageId ?? null, currentPath });
  const dueSurveyId = conversation.data?.surveyDue?.afterMessageId ?? null;
  const surveyId =
    engagedSurveyId ?? (dueSurveyId && !finishedSurveyIds.includes(dueSurveyId) && messages[messages.length - 1]?.id === dueSurveyId ? dueSurveyId : null);
  const surveyConversationId = activeConversationId;
  const showSurvey = Boolean(surveyId && surveyConversationId && !busy);
  const feedback = useAssistantFeedback((messageId, rating) =>
    setPendingMessages((current) => current.map((m) => (m.id === messageId ? { ...m, feedback: rating } : m))),
  );

  function rate(message: AssistantMessage, rating: AssistantFeedbackRating | null) {
    feedback.mutate({ messageId: message.id, rating, previous: message.feedback ?? null });
  }
  const runElapsed = useRunElapsed(run.isRunning, run.step, run.streamText);
  const status = runStepParts(t, run.step, runElapsed);

  async function stop() {
    const partial = run.streamText;
    if (partial.trim()) {
      setPendingMessages((current) => [
        ...current,
        { id: `optimistic-stopped-${Date.now()}`, role: 'assistant', content: partial, createdAt: new Date().toISOString() },
      ]);
    }
    await run.stop();
  }

  async function send(message: string, mode: AssistantRunMode = 'agent', opts: { fresh?: boolean; displayMessage?: string; check?: { pageId: string; title: string } } = {}): Promise<boolean> {
    const now = new Date().toISOString();
    const optimistic: AssistantMessage = { id: `optimistic-${Date.now()}`, role: 'user', content: opts.displayMessage ?? message, createdAt: now };
    setPendingMessages((current) => [...current, optimistic]);
    setIsSubmitting(true);
    try {
      const res = await run.start({
        message,
        ...(opts.displayMessage ? { displayMessage: opts.displayMessage } : {}),
        runMode: mode,
        kind: 'steward',
        conversationId: activeConversationId,
        startNew: false,
        currentPath,
        localDate: localJournalDate(),
        space,
        pageId: pageId ?? null,
      });
      setWritingRulesCheck(opts.check ? { conversationId: res.conversationId, ...opts.check } : null);
      void queryClient.invalidateQueries({ queryKey: ['assistant', 'chat', 'steward'] });
      return true;
    } catch (error) {
      setPendingMessages((current) => current.filter((m) => m.id !== optimistic.id));
      showToast(errorText(error, 'assistant.chat.sendFailed'));
      return false;
    } finally {
      setIsSubmitting(false);
    }
  }

  async function submit() {
    const message = draft.trim();
    if (!message || busy || !ready) return;
    setDraft('');
    await send(message, 'agent');
  }

  // A request from elsewhere in the app (the page header's "Check against writing rules"): sent as soon as the
  // key is known to work and nothing is running; dropped (with a hint) when it can't be.
  useEffect(() => {
    if (!pendingAsk || settings.isLoading) return;
    if (!ready) {
      onAskHandled?.(pendingAsk.id); // the panel already explains how to configure the assistant
      return;
    }
    if (busy) {
      showToast(t('assistant.writingRules.busy'));
      onAskHandled?.(pendingAsk.id);
      return;
    }
    onAskHandled?.(pendingAsk.id);
    setDraft('');
    void send(pendingAsk.message, pendingAsk.runMode, { fresh: pendingAsk.startNew, displayMessage: pendingAsk.displayMessage, check: pendingAsk.writingRulesCheck });
    // `send` is re-created every render; the request id is what makes this run once per request.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingAsk?.id, settings.isLoading, ready]);

  // "Fix with Agent" under the findings of a writing-rules check: only right after that conversation's last answer,
  // only when the answer lists findings, only for someone who may edit the page.
  const lastMessage = messages[messages.length - 1];
  const myRole = space ? spacesData?.spaces.find((s) => s.slug === space)?.myRole : undefined;
  const canFix =
    writingRulesCheck !== null &&
    writingRulesCheck.conversationId === activeConversationId &&
    !busy &&
    lastMessage?.role === 'assistant' &&
    /^###\s+\d+\./m.test(lastMessage.content) &&
    canEditContent(myRole);

  async function fixWithAgent() {
    if (!writingRulesCheck || busy) return;
    const { pageId: checkedPageId, title } = writingRulesCheck;
    await send(writingRulesFixMessage({ pageId: checkedPageId, title, uiLanguage: writingRulesLanguageName(i18n.resolvedLanguage ?? i18n.language) }), 'agent', { fresh: false, displayMessage: t('assistant.writingRules.fixDisplay') });
  }

  return (
    <section
      ref={panelRef}
      role="dialog"
      aria-label="Orbia"
      data-report-exclude=""
      hidden={!open}
      className="ph-no-capture fixed bottom-5 right-5 z-[70] flex h-[min(78vh,680px)] w-[420px] max-w-[calc(100vw-1.5rem)] flex-col overflow-hidden rounded-2xl border border-neutral-200/90 bg-white shadow-2xl max-md:inset-x-2 max-md:bottom-2 max-md:h-[min(70vh,640px)] max-md:w-auto dark:border-neutral-700/90 dark:bg-neutral-900"
    >
      <div className="flex shrink-0 items-center gap-2 border-b border-neutral-200 px-3 py-2.5 dark:border-neutral-800">
        <span className="relative flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-violet-500 to-indigo-600 text-white shadow-xs">
          <Sparkles size={14} aria-hidden="true" />
          <span
            className={`absolute -right-0.5 -bottom-0.5 h-2 w-2 rounded-full ring-2 ring-white dark:ring-neutral-900 ${
              isStewardRun ? 'animate-pulse bg-amber-400' : 'bg-emerald-400'
            }`}
            aria-hidden="true"
          />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <h2 className="truncate text-sm font-semibold text-neutral-900 dark:text-neutral-100">Orbia</h2>
            <kbd className="rounded bg-neutral-100 px-1 py-px font-sans text-[10px] font-normal text-neutral-400 dark:bg-neutral-800 dark:text-neutral-500">
              {shortcut}
            </kbd>
          </div>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label={t('assistant.chat.close')}
          className="shrink-0 rounded p-1.5 text-neutral-500 hover:bg-neutral-100 dark:hover:bg-neutral-800"
        >
          <X size={15} />
        </button>
      </div>

      {settings.isLoading ? (
        <div className="flex flex-1 items-center justify-center">
          <Loader2 className="h-5 w-5 animate-spin text-neutral-400" />
        </div>
      ) : !ready ? (
        <div className="m-3 rounded-lg border border-neutral-200 bg-neutral-50 p-3 text-sm dark:border-neutral-700 dark:bg-neutral-800/60">
          <p className="font-medium text-neutral-900 dark:text-neutral-100">{t('assistant.chat.notConfiguredTitle')}</p>
          <p className="mt-1 text-neutral-500 dark:text-neutral-400">{t('assistant.chat.notConfiguredDescription')}</p>
          <button
            type="button"
            onClick={() => setSettingsOpen(true)}
            className="mt-2.5 flex items-center gap-1.5 rounded-md bg-neutral-900 px-3 py-1.5 text-sm text-white dark:bg-white dark:text-neutral-900"
          >
            <Settings size={14} />
            {t('assistant.chat.openSettings')}
          </button>
        </div>
      ) : (
        <>
          <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3">
            <div className="flex flex-col gap-2.5">
              {conversation.isLoading && messages.length === 0 && (
                <div className="flex justify-center py-8">
                  <Loader2 className="h-5 w-5 animate-spin text-neutral-400" />
                </div>
              )}
              {!conversation.isLoading && messages.length === 0 && (
                <div className="px-2 py-8 text-center">
                  <span className="mx-auto flex h-10 w-10 items-center justify-center rounded-full bg-gradient-to-br from-violet-500/15 to-indigo-500/15 text-violet-600 dark:text-violet-400">
                    <Sparkles size={18} />
                  </span>
                  <p className="mt-2.5 text-sm font-medium text-neutral-800 dark:text-neutral-200">
                    Orbia is here.
                  </p>
                  <p className="mt-1 text-xs text-neutral-500 dark:text-neutral-400">
                    Ask about Desk, Journals, Agents, or spin up a Discussion.
                  </p>
                  <div className="mt-4 flex flex-wrap justify-center gap-1.5">
                    {QUICK_PROMPTS.map((prompt) => (
                      <button
                        key={prompt}
                        type="button"
                        onClick={() => void send(prompt, 'agent')}
                        className="rounded-full border border-neutral-200 bg-neutral-50 px-2.5 py-1 text-xs text-neutral-600 transition-colors hover:border-violet-300 hover:bg-violet-50/50 hover:text-neutral-900 dark:border-neutral-700 dark:bg-neutral-800/60 dark:text-neutral-300 dark:hover:border-violet-600/60 dark:hover:text-white"
                      >
                        {prompt}
                      </button>
                    ))}
                  </div>
                </div>
              )}
              {messages.map((message, index) => {
                if (message.role === 'user') {
                  return (
                    <div
                      key={message.id}
                      className="ml-auto max-w-[88%] whitespace-pre-wrap rounded-xl bg-neutral-900 px-3 py-2 text-sm text-white dark:bg-neutral-100 dark:text-neutral-900"
                    >
                      {message.content}
                    </div>
                  );
                }
                // An optimistic bubble (a stopped run's partial text) has no server id yet — nothing to rate.
                const rateable = !message.id.startsWith('optimistic-');
                return (
                  <div key={message.id} className="group/msg mr-auto flex max-w-[88%] flex-col items-start gap-0.5">
                    <div className="rounded-xl border border-neutral-200 bg-neutral-50 px-3 py-2 text-sm text-neutral-800 dark:border-neutral-700 dark:bg-neutral-800/60 dark:text-neutral-100">
                      <AssistantMessageContent text={message.content} />
                    </div>
                    {(run.finishedApprovals?.[message.id] ?? []).map((approval) => (
                      <ApprovalOutcomeLine key={approval.approvalId} approval={approval} />
                    ))}
                    {rateable && !run.isRunning && (
                      <AssistantFeedbackButtons
                        rating={message.feedback ?? null}
                        onRate={(rating) => rate(message, rating)}
                        alwaysVisible={index === messages.length - 1}
                      />
                    )}
                    {canFix && index === messages.length - 1 && (
                      <button
                        type="button"
                        onClick={() => void fixWithAgent()}
                        title={t('assistant.writingRules.fixHint')}
                        className="mt-1 flex items-center gap-1.5 rounded-md border border-neutral-300 px-2.5 py-1 text-xs font-medium text-neutral-700 hover:bg-neutral-100 dark:border-neutral-600 dark:text-neutral-200 dark:hover:bg-neutral-800"
                      >
                        <Wand2 size={12} aria-hidden="true" />
                        {t('assistant.writingRules.fix')}
                      </button>
                    )}
                  </div>
                );
              })}
              {!run.isRunning && run.runError && run.runError.conversationId === activeConversationId && (
                <div role="alert" className="mr-auto max-w-[88%] rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800 dark:border-red-900 dark:bg-red-950/40 dark:text-red-200">
                  {runErrorText(t, run.runError)}
                </div>
              )}
              {isStewardRun && (
                <div className="mr-auto max-w-[88%] rounded-xl border border-neutral-200 bg-neutral-50 px-3 py-2 text-sm dark:border-neutral-700 dark:bg-neutral-800/60">
                  {run.activeRun && (run.approvals ?? []).map((approval) => <ApprovalCard key={approval.approvalId} runId={run.activeRun!.runId} approval={approval} />)}
                  {run.streamText && <AssistantStreamingContent text={run.streamText} className="text-neutral-800 dark:text-neutral-100" />}
                  <div
                    className={`flex items-center gap-2 text-xs text-neutral-500 dark:text-neutral-400 ${
                      run.streamText ? 'mt-2 border-t border-neutral-200 pt-2 dark:border-neutral-700' : ''
                    }`}
                  >
                    <Loader2 className={`h-3.5 w-3.5 shrink-0 animate-spin ${run.reconnecting ? 'text-amber-500' : ''}`} />
                    <span className="min-w-0 truncate">{run.reconnecting ? t('assistant.chat.reconnecting') : status.text}</span>
                    {!run.reconnecting && status.elapsed ? <span className="shrink-0 tabular-nums">· {status.elapsed}</span> : null}
                    <span className="flex-1" />
                    <button
                      type="button"
                      onClick={() => void stop()}
                      className="flex shrink-0 items-center gap-1 rounded-md border border-neutral-300 px-2 py-1 text-xs hover:bg-neutral-100 dark:border-neutral-600 dark:hover:bg-neutral-700"
                    >
                      <Square size={11} className="fill-current" />
                      {t('assistant.chat.stop')}
                    </button>
                  </div>
                </div>
              )}
              {showSurvey && surveyId && surveyConversationId && (
                <AssistantSurveyCard
                  key={surveyId}
                  conversationId={surveyConversationId}
                  afterMessageId={surveyId}
                  onEngaged={() => {
                    setEngagedSurveyId(surveyId);
                    void queryClient.invalidateQueries({ queryKey: ['assistant', 'chat'] });
                  }}
                  onFinished={() => {
                    setEngagedSurveyId(null);
                    setFinishedSurveyIds((ids) => [...ids, surveyId]);
                  }}
                />
              )}
              <div ref={bottomRef} />
            </div>
          </div>

          {/* `.agent` rules indicator (widened 22.09.2026 — owner report: a
              viewer had no sign that space rules even exist). Shown to EVERY
              member once `used` is true — the server sends `used`/`pages` to
              anyone, but only includes `path` for whoever can actually open
              the section (space/instance admin; see shared/contracts.ts's
              SpaceInfo.agentRules). With a `path`: a clickable link, same as
              before. Without one: plain text with a tooltip explaining what
              it means, since there's nowhere for a non-admin to navigate to —
              `.agent` pages stay invisible to them everywhere else. */}
          {agentRules?.used &&
            (agentRules.path ? (
              <div className="shrink-0 border-t border-neutral-200 px-2.5 py-1.5 dark:border-neutral-800">
                <button
                  type="button"
                  onClick={() => navigate(`/s/${space}/d/${agentRules.path}`)}
                  className="flex items-center gap-1.5 text-xs text-neutral-400 hover:text-neutral-600 dark:text-neutral-500 dark:hover:text-neutral-300"
                >
                  <Shield size={12} aria-hidden="true" />
                  {t('assistant.chat.agentRules', { count: agentRules.pages })}
                </button>
              </div>
            ) : (
              <div className="shrink-0 border-t border-neutral-200 px-2.5 py-1.5 dark:border-neutral-800">
                <span
                  className="flex items-center gap-1.5 text-xs text-neutral-400 dark:text-neutral-500"
                  title={t('assistant.chat.agentRulesHint')}
                >
                  <Shield size={12} aria-hidden="true" />
                  {t('assistant.chat.agentRules', { count: agentRules.pages })}
                </span>
              </div>
            ))}

          <form
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
            className="shrink-0 border-t border-neutral-200 p-2.5 dark:border-neutral-800"
          >
            {routeHost && (
              <p className="mb-1.5 truncate text-[11px] text-neutral-400" title={t('assistant.chat.routeViaHint')}>
                {t('assistant.chat.routeVia', { model: routeModel ?? '', host: routeHost })}
              </p>
            )}
            {chatModelDiffers && (
              <p className="mb-1.5 text-[11px] text-neutral-500 dark:text-neutral-400">
                {t('assistant.chat.modelDiffers', { current: conversation.data?.routeModel ?? conversation.data?.model ?? '', selected: settings.data?.routeModel ?? settings.data?.model ?? '' })}
              </p>
            )}
            <div className="flex items-end gap-2">
              <textarea
                ref={textareaRef}
                rows={2}
                value={draft}
                disabled={busy}
                onChange={(event) => setDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    void submit();
                  }
                }}
                placeholder="Ask Orbia anything..."
                aria-label="Ask Orbia anything..."
                className="min-h-14 max-h-36 flex-1 resize-none rounded-xl border border-neutral-200 bg-neutral-50/60 px-3 py-2 text-sm outline-none focus:border-neutral-400 focus:bg-white disabled:opacity-60 dark:border-neutral-700 dark:bg-neutral-800/50 dark:text-neutral-100 dark:focus:border-neutral-500 dark:focus:bg-neutral-900"
              />
              <button
                type="submit"
                disabled={!draft.trim() || busy}
                aria-label={t('assistant.chat.send')}
                title={t('assistant.chat.send')}
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-neutral-900 text-white disabled:opacity-40 dark:bg-white dark:text-neutral-900"
              >
                <Send size={15} />
              </button>
            </div>
          </form>
        </>
      )}

      {settingsOpen && <AssistantSettingsModal space={space} onClose={() => setSettingsOpen(false)} />}
    </section>
  );
}
