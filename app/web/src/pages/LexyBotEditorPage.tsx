/**
 * One structured interview bot, `/roles/lexy/:botId` (design 1.1 items 3 to 10, 7.1, 7.4): the tabs
 * Questions, Scorecard, Settings, Jobs and Changes; autosave with its state in words; Go live, Publish
 * changes and Discard changes; Duplicate, Take offline and Archive.
 *
 * The draft is seeded ONCE from the bot as loaded; a later read of the bot (after a publish) updates its
 * status and version, never the draft on screen. Discard and Reload start the editor again from a fresh
 * read.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Link, Navigate, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import {
  Button,
  Dialog,
  ErrorPanel,
  InlineNotice,
  LoadingPanel,
  OverflowMenu,
  PageHeader,
  StatusBadge,
} from '../components/design';
import type { OverflowMenuItem } from '../components/design';
import { Tabs } from '../components/talent/Tabs';
import { BotHistoryTab } from '../components/lexy-bots/BotHistoryTab';
import { BotJobsTab } from '../components/lexy-bots/BotJobsTab';
import { BotScorecardEditor } from '../components/lexy-bots/BotScorecardEditor';
import { BotSettingsForm } from '../components/lexy-bots/BotSettingsForm';
import { statusWordsFor } from '../components/lexy-bots/BotList';
import { IssueSummary } from '../components/lexy-bots/IssueSummary';
import { EstimatedLength } from '../components/lexy-bots/LengthBar';
import { PublishBanner } from '../components/lexy-bots/PublishBanner';
import { SaveIndicator } from '../components/lexy-bots/SaveIndicator';
import { ScriptEditor } from '../components/lexy-bots/ScriptEditor';
import { TOUCH } from '../components/lexy-bots/TopicCard';
import { EditorContext, EditorStableContext, mapTopic } from '../components/lexy-bots/editor-context';
import type { EditorContextValue, EditorStableValue, TypedIssue } from '../components/lexy-bots/editor-context';
import { compareOrder, draftContent, issueLine, issueOrder, issueTarget, issueTopicId, issueWords, placedTopics } from '../components/lexy-bots/script-model';
import type { EditorTab, IssueTarget } from '../components/lexy-bots/script-model';
import { useBotDraft } from '../components/lexy-bots/useBotDraft';
import { useConfirm } from '../components/lexy-bots/ConfirmDialog';
import { useAuthMe, useAuthRole } from '../lib/auth';
import { hasFullAccess } from '../lib/roles';
import {
  archiveLexyBot,
  discardLexyDraft,
  duplicateLexyBot,
  getLexyBot,
  getLexyBotHistory,
  issuesFromError,
  LEXY_RETIRED_MAX_MINUTES,
  listLexyBotJobs,
  lexyBotErrorCopy,
  LEXY_HISTORY_STALE_MS,
  lexyBotKeys,
  lexyErrorCode,
  lexyBotsEnabledFor,
  publishLexyBot,
  takeLexyBotOffline,
} from '../lib/lexy-bots';
import type { LexyBot, LexyScorecard, LexyScript, LexyVersion } from '../lib/lexy-bots';
import { namesForJobs, readLiveJobNames } from '../lib/ashby-job-names';
import { useAdminCache } from '../lib/query/admin';
import { estimateMinutes, estimateScript } from '../lib/lexy-bots-estimate';
import { useAppQuery, useAppQueryClient, useQueryPrefix } from '../lib/query/scope';
import type { AppQueryClient } from '../lib/query/scope';

const TABS: EditorTab[] = ['questions', 'scorecard', 'settings', 'jobs', 'changes'];
/** How long a dashboard link waits for the save before asking whether to leave without it. */
const LEAVE_SAVE_LIMIT_MS = 10_000;

export function LexyBotEditorPage() {
  const { botId = '' } = useParams();
  const prefix = useQueryPrefix();
  const cache = useAppQueryClient();
  // Hidden, and nothing read, without the flag (the route's gate checks it first).
  const enabled = lexyBotsEnabledFor(useAuthMe());
  const query = useAppQuery(
    { queryKey: lexyBotKeys.bot(prefix, botId), queryFn: ({ signal }) => getLexyBot(botId, signal), staleTime: 0, enabled },
    cache,
  );
  const [epoch, setEpoch] = useState(0);
  /**
   * The editor is seeded ONLY from a read that landed after this moment: a bot held in the cache from an
   * earlier visit is never shown for editing (it could be older than the server's draft, and its revision
   * would then answer every save with a false conflict). Until then the loading panel shows.
   */
  const [freshSince, setFreshSince] = useState(() => Date.now());

  const reload = useCallback(async () => {
    setFreshSince(Date.now());
    await query.refetch();
    setEpoch((n) => n + 1);
  }, [query]);

  if (!enabled) return null;
  // No fresh read yet: a failed read shows its error with Retry, never an endless loading panel (a
  // failed re-read keeps the older cached copy, which the fresh-read gate below would wait past for ever).
  const fresh = query.data !== undefined && query.dataUpdatedAt >= freshSince;
  if (!fresh && query.error && !query.isFetching) {
    // The builder switched off while the page was open: what the route's gate does without the flag.
    if (lexyErrorCode(query.error) === 'not_enabled') return <Navigate to="/dashboard" replace />;
    return (
      <div className="space-y-6">
        <BackLink />
        <ErrorPanel message={lexyBotErrorCopy(query.error, 'This bot could not load.')} onRetry={() => void query.refetch()} />
      </div>
    );
  }
  if (!fresh || !query.data) return <LoadingPanel label="Loading the bot…" />;
  // Null from the API means unknown: no note (only an explicit false says small talk is off).
  const smallTalkOn = query.data.small_talk_on !== false;
  return (
    <BotEditor
      key={`${query.data.id}-${epoch}`}
      bot={query.data}
      smallTalkOn={smallTalkOn}
      cache={cache}
      onReload={reload}
      onRefetch={() => void query.refetch()}
    />
  );
}

function BackLink() {
  return (
    <Link to="/roles/lexy" className="textlink text-label">
      All AI screening bots
    </Link>
  );
}

interface BotEditorProps {
  bot: LexyBot;
  smallTalkOn: boolean;
  cache: AppQueryClient;
  onReload: () => Promise<void>;
  onRefetch: () => void;
}

function BotEditor({ bot, smallTalkOn, cache, onReload, onRefetch }: BotEditorProps) {
  const role = useAuthRole();
  const prefix = useQueryPrefix();
  const navigate = useNavigate();
  // An admin and an interviewer change any bot, whoever owns it, and the jobs it runs on (owner, 2026-12-23).
  const canChange = hasFullAccess(role);
  const canEdit = bot.status !== 'archived' && (bot.can_edit ?? canChange);
  const editor = useBotDraft(bot, canEdit, {
    // Every save that lands is written into the cached bot (revision and draft), so the list, a reopened
    // editor and this page agree; the lists are marked stale and read again when next shown.
    onSaved: ({ answer, draft: savedDraft }) => {
      cache.client.setQueryData<LexyBot>(lexyBotKeys.bot(prefix, bot.id), (old) =>
        old
          ? {
              ...old,
              name: savedDraft.settings.name,
              max_minutes: savedDraft.settings.max_minutes,
              settings: savedDraft.settings,
              script: savedDraft.script,
              scorecard: answer.scorecard ?? savedDraft.scorecard,
              revision: answer.revision,
              valid: answer.valid,
              issues: { errors: answer.errors, warnings: answer.warnings },
              estimate_seconds: answer.estimate_seconds ?? old.estimate_seconds,
            }
          : old,
      );
      void cache.client.invalidateQueries({ queryKey: [...prefix, 'lexy-bots', 'list'], refetchType: 'none' });
    },
  });
  const { draft, update, issues } = editor;
  const { confirm, element: confirmElement } = useConfirm();

  /**
   * Leaving through a link inside the dashboard (the sidebar, "All AI screening bots") with edits not yet
   * saved: the click waits while they are saved, then goes on; if they cannot be saved, it asks first.
   * The browser's own close and reload are covered by `beforeunload` in useBotDraft. Capture phase, so it
   * runs before the router's own link handler, which then sees the click as handled.
   */
  const editorRef = useRef(editor);
  editorRef.current = editor;
  const confirmRef = useRef(confirm);
  confirmRef.current = confirm;
  /** Set while a link click waits for the save, so the page says why nothing has moved yet. */
  const [leaving, setLeaving] = useState(false);
  const leavingRef = useRef(false);
  useEffect(() => {
    const onClick = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const target = event.target instanceof Element ? event.target : null;
      const link = target?.closest('a[href]') as HTMLAnchorElement | null;
      if (!link || (link.target && link.target !== '_self') || link.hasAttribute('download')) return;
      const url = new URL(link.href, window.location.href);
      if (url.origin !== window.location.origin) return;
      const here = window.location;
      if (url.pathname === here.pathname && url.search === here.search) return;
      if (!editorRef.current.hasUnsaved()) return;
      event.preventDefault();
      event.stopPropagation();
      // One wait at a time: a second click while saving does nothing more.
      if (leavingRef.current) return;
      leavingRef.current = true;
      setLeaving(true);
      void (async () => {
        // A stalled connection must not hold the click for ever: after 10 seconds it counts as not saved.
        const saved = await Promise.race([
          editorRef.current.flush(),
          new Promise<boolean>((resolve) => setTimeout(() => resolve(false), LEAVE_SAVE_LIMIT_MS)),
        ]);
        leavingRef.current = false;
        setLeaving(false);
        const leave = saved || (await confirmRef.current({
          title: 'Leave without saving?',
          description: 'The latest changes could not be saved. If you leave now, they are lost.',
          confirmLabel: 'Leave without saving',
          danger: true,
        }));
        if (leave) navigate(`${url.pathname}${url.search}${url.hash}`);
      })();
    };
    document.addEventListener('click', onClick, true);
    return () => document.removeEventListener('click', onClick, true);
  }, [navigate]);
  /** The status a publish answered, until the next read of the bot says the same. */
  const [publishedStatus, setPublishedStatus] = useState<LexyBot['status'] | null>(null);
  const status = bot.status === 'archived' ? 'archived' : (publishedStatus ?? bot.status);

  const [params, setParams] = useSearchParams();
  const tabParam = params.get('tab');
  const tabFromUrl: EditorTab = TABS.includes(tabParam as EditorTab) ? (tabParam as EditorTab) : 'questions';
  // Held here as well as in the URL (?tab=), so a change of tab and the focus that follows it land in the
  // same render (the URL update arrives a moment later). Back and forward still move the tab.
  const [tab, setTabState] = useState<EditorTab>(tabFromUrl);
  useEffect(() => setTabState(tabFromUrl), [tabFromUrl]);
  const setTab = useCallback(
    (next: string) => {
      if (TABS.includes(next as EditorTab)) setTabState(next as EditorTab);
      setParams((prev) => {
        const p = new URLSearchParams(prev);
        if (next === 'questions') p.delete('tab');
        else p.set('tab', next);
        return p;
      }, { replace: true });
    },
    [setParams],
  );

  // ── Open parts, focus after render, the live region ───────────────────
  /**
   * Folded parts. An opened bot shows its topics as a compact outline: every topic card starts folded,
   * except one with a problem to fix. Blocks and sections stay open. A topic added on this visit is
   * open (it is not in the set). Nothing is stored: the next visit starts folded again.
   */
  const [closed, setClosed] = useState<ReadonlySet<string>>(() => {
    const withProblem = new Set(bot.issues.errors.map((issue) => issueTopicId(issue, bot.script)));
    return new Set(placedTopics(bot.script).filter((p) => !withProblem.has(p.topic.id)).map((p) => `topic:${p.topic.id}`));
  });
  const isOpen = useCallback((key: string) => !closed.has(key), [closed]);
  const setOpen = useCallback((key: string, open: boolean) => {
    setClosed((prev) => {
      const next = new Set(prev);
      if (open) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);
  const pendingFocus = useRef<{ id: string; until: number } | null>(null);
  const [, setFocusTick] = useState(0);
  const focusLater = useCallback((id: string) => {
    pendingFocus.current = { id, until: Date.now() + 1000 };
    setFocusTick((n) => n + 1);
  }, []);
  useLayoutEffect(() => {
    const pending = pendingFocus.current;
    if (pending === null) return;
    const el = document.getElementById(pending.id);
    if (el) {
      pendingFocus.current = null;
      el.focus();
      return;
    }
    // Not in the page yet (a panel that renders a moment later): look again shortly, for up to a second.
    if (Date.now() > pending.until) {
      pendingFocus.current = null;
      return;
    }
    const retry = setTimeout(() => setFocusTick((n) => n + 1), 30);
    return () => clearTimeout(retry);
  });
  const [liveText, setLiveText] = useState('');
  const announce = useCallback((text: string) => {
    // A new string each time, so the same sentence twice is read twice.
    setLiveText((prev) => (prev === text ? `${text} ` : text));
  }, []);

  // ── Errors under fields: after the field lost focus once, or after a publish attempt ──
  const [touched, setTouched] = useState<ReadonlySet<string>>(() => new Set());
  const [publishAttempt, setPublishAttempt] = useState(0);
  // Mapped with the script as it is when the issues arrive (a save's answer, a refused publish): the
  // map does not change on every keystroke, so the topic cards are not all re-rendered while typing.
  const scriptNow = useRef(draft.script);
  scriptNow.current = draft.script;
  const errorByField = useMemo(() => {
    const map = new Map<string, string>();
    for (const issue of issues.errors) {
      const target = issueTarget(issue, scriptNow.current);
      if (!map.has(target.fieldId)) map.set(target.fieldId, issueWords(issue.code));
    }
    return map;
  }, [issues.errors]);
  /**
   * Fields typed in since the save whose answer gave them an error: that error is stale (the text it was
   * about is gone), so it is not shown until a save that holds the new text answers. The line no longer
   * flashes under a field already put right, and the page does not move under the pointer.
   */
  const editedAt = useRef(new Map<string, number>());
  const [staleFields, setStaleFields] = useState<ReadonlySet<string>>(() => new Set());
  const markEdited = (fieldId: string) => {
    if (!fieldId || !errorByField.has(fieldId)) return;
    editedAt.current.set(fieldId, editor.changeCount() + 1);
    setStaleFields((prev) => (prev.has(fieldId) ? prev : new Set(prev).add(fieldId)));
  };
  useEffect(() => {
    const saved = editor.savedChangeCount();
    setStaleFields((prev) => {
      const next = new Set([...prev].filter((id) => (editedAt.current.get(id) ?? 0) > saved));
      return next.size === prev.size ? prev : next;
    });
    // After every render: a landed save may hold the newer text (`editor` is new on each render).
  }, [editor]);
  const fieldError = useCallback(
    (fieldId: string) => ((publishAttempt > 0 || touched.has(fieldId)) && !staleFields.has(fieldId) ? errorByField.get(fieldId) : undefined),
    [errorByField, publishAttempt, touched, staleFields],
  );
  const warningsByTopic = useMemo(() => {
    const map = new Map<string, Set<string>>();
    for (const warning of issues.warnings) {
      const id = issueTopicId(warning, scriptNow.current);
      if (!id) continue;
      if (!map.has(id)) map.set(id, new Set());
      map.get(id)?.add(warning.code);
    }
    return map;
  }, [issues.warnings]);
  const empty = useMemo(() => new Set<string>(), []);
  const topicWarnings = useCallback((topicId: string) => warningsByTopic.get(topicId) ?? empty, [warningsByTopic, empty]);

  // A publish attempt that found problems opens every topic card that has one.
  useEffect(() => {
    if (publishAttempt === 0) return;
    const ids = editorRef.current.currentIssues().errors.map((issue) => issueTopicId(issue, scriptNow.current)).filter((id): id is string => id !== null);
    if (ids.length === 0) return;
    setClosed((prev) => {
      const next = new Set(prev);
      for (const id of ids) next.delete(`topic:${id}`);
      return next.size === prev.size ? prev : next;
    });
  }, [publishAttempt]);

  const reveal = useCallback(
    (target: IssueTarget) => {
      setTab(target.tab);
      setClosed((prev) => {
        const next = new Set(prev);
        for (const key of target.open) next.delete(key);
        return next;
      });
      focusLater(target.fieldId);
    },
    [setTab, focusLater],
  );

  // Typed values that are not valid (out of range): publishing waits for them.
  const [typedIssues, setTypedIssues] = useState<ReadonlyMap<string, TypedIssue>>(() => new Map());
  const reportTypedIssue = useCallback((fieldId: string, issue: TypedIssue | null) => {
    setTypedIssues((prev) => {
      const had = prev.get(fieldId);
      if (!issue && !had) return prev;
      if (issue && had && had.message === issue.message && had.where === issue.where) return prev;
      const next = new Map(prev);
      if (issue) next.set(fieldId, issue);
      else next.delete(fieldId);
      return next;
    });
  }, []);

  const updateScript = useCallback<EditorContextValue['updateScript']>(
    (change) => update((d) => ({ ...d, script: change(d.script) })),
    [update],
  );
  const updateTopic = useCallback<EditorContextValue['updateTopic']>(
    (topicId, change) => update((d) => ({ ...d, script: mapTopic(d.script, topicId, change) })),
    [update],
  );
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const getDraft = useCallback(() => draftRef.current, []);
  // The role details as loaded: a change to them makes a question Hiku wrote out of date.
  const [loadedRole] = useState(() => ({ role_name: bot.settings.role_name, job_description: bot.settings.job_description }));
  const roleDetailsChanged = draft.settings.role_name !== loadedRole.role_name || draft.settings.job_description !== loadedRole.job_description;
  const stable = useMemo<EditorStableValue>(
    () => ({ botId: bot.id, canEdit, getDraft, update, updateScript, updateTopic, fieldError, topicWarnings, announce, isOpen, setOpen, focusLater, confirm, roleDetailsChanged }),
    [bot.id, canEdit, getDraft, update, updateScript, updateTopic, fieldError, topicWarnings, announce, isOpen, setOpen, focusLater, confirm, roleDetailsChanged],
  );

  const context = useMemo<EditorContextValue>(
    () => ({
      botId: bot.id,
      canEdit,
      draft,
      update,
      updateScript,
      updateTopic,
      fieldError,
      topicWarnings,
      announce,
      isOpen,
      setOpen,
      focusLater,
      smallTalkOn,
      confirm,
      reportTypedIssue,
      issues,
    }),
    [bot.id, canEdit, draft, update, updateScript, updateTopic, fieldError, topicWarnings, announce, isOpen, setOpen, focusLater, smallTalkOn, confirm, reportTypedIssue, issues],
  );

  // ── Publish, discard, status ──────────────────────────────────────────
  const [busy, setBusy] = useState<'publish' | 'discard' | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionDone, setActionDone] = useState<string | null>(null);
  const [publishedAtSave, setPublishedAtSave] = useState<number | null>(null);
  // "Changes not published" only when the draft really differs from the latest version: compared with the
  // version's own content from the history answer; until that has loaded, the server's own flag.
  const history = useAppQuery(
    {
      queryKey: lexyBotKeys.history(prefix, bot.id),
      queryFn: ({ signal }) => getLexyBotHistory(bot.id, signal),
      staleTime: LEXY_HISTORY_STALE_MS,
      enabled: bot.latest_version !== null,
    },
    cache,
  );
  const latestVersion = useMemo(() => {
    const versions = history.data?.versions ?? [];
    return versions.reduce<LexyVersion | null>((best, v) => (best === null || v.version > best.version ? v : best), null);
  }, [history.data]);
  // What candidates get: the published version's estimate (the attach dialog's "booked before" line).
  const publishedEstimateSeconds = useMemo(
    () => (latestVersion?.script ? estimateScript(latestVersion.script).total_seconds : null),
    [latestVersion],
  );
  const latestContent = useMemo(() => {
    const latest = latestVersion;
    if (!latest || !latest.script || !latest.scorecard || !latest.spoken) return null;
    const spoken = latest.spoken;
    return draftContent({
      script: latest.script,
      scorecard: latest.scorecard,
      settings: {
        name: '',
        role_name: spoken.role_name ?? '',
        max_minutes: spoken.max_minutes ?? 0,
        job_description: spoken.job_description ?? '',
        candidate_facts: spoken.candidate_facts ?? '',
      },
    });
  }, [latestVersion]);
  const draftNow = useMemo(() => draftContent(draft), [draft]);
  const hasChanges = latestContent !== null
    ? draftNow !== latestContent
    : publishedAtSave === null
      ? bot.has_unpublished_changes || editor.saveCount > 0
      : editor.saveCount > publishedAtSave;


  /**
   * The short confirmation before going live or publishing changes (it was one press before): the bot,
   * its topics and estimated length, the jobs it runs on, and the warnings, if any. Only when nothing
   * stops the publish: problems to fix show their list instead, as before.
   */
  // "N topics" counts the main interview's topics (warm-ups, checks and closing questions are not counted).
  const mainTopics = draft.script.core.sections.reduce((sum, section) => sum + section.topics.length, 0);
  // The jobs it runs on, named as the Jobs tab names them; null when they could not be read (no line).
  const [confirmPublish, setConfirmPublish] = useState<{ goLive: boolean; jobNames: string[] | null } | null>(null);
  // The banner's Go live / Publish changes button: focus goes back to it when the dialog closes.
  const publishButtonRef = useRef<HTMLButtonElement>(null);
  const admin = useAdminCache();
  const isAdmin = useAuthRole() === 'admin';

  async function publish() {
    if (busy || !canEdit) return;
    setBusy('publish');
    setActionError(null);
    setActionDone(null);
    try {
      // The draft the server holds may still carry an older maximum (20, say), and the API before it was
      // retired publishes what it holds: save it once with 30 first. Only here, never for opening the page.
      if (editor.serverMaxMinutes() !== LEXY_RETIRED_MAX_MINUTES) update((d) => d);
      const saved = await editor.flush();
      if (!saved) {
        setActionError('The latest changes are not saved yet, so nothing was published. Retry the save first.');
        return;
      }
      // A typed value out of range, or the save's own publish errors: show them and stop.
      if (typedIssues.size > 0 || editor.currentIssues().errors.length > 0) {
        setPublishAttempt((n) => n + 1);
        return;
      }
      // The jobs as they are now; when they cannot be read the dialog leaves that line out.
      const [jobs, liveNames] = await Promise.all([
        jobsQuery.refetch().then((result) => result.data ?? null, () => null),
        isAdmin ? readLiveJobNames(admin) : Promise.resolve(null),
      ]);
      const names = jobs === null ? null : namesForJobs(jobs, liveNames);
      setConfirmPublish({
        goLive: status !== 'live',
        jobNames: jobs === null || names === null ? null : jobs.map((job) => names.get(job.external_job_id) ?? 'Untitled job'),
      });
    } finally {
      setBusy(null);
    }
  }

  async function confirmAndPublish() {
    if (!confirmPublish || busy || !canEdit) return;
    const goLive = confirmPublish.goLive;
    setBusy('publish');
    setActionError(null);
    try {
      // Anything typed since the dialog opened is saved first: what goes out is the draft the dialog shows.
      const saved = await editor.flush();
      if (!saved) {
        setConfirmPublish(null);
        setActionError('The latest changes are not saved yet, so nothing was published. Retry the save first.');
        return;
      }
      if (typedIssues.size > 0 || editor.currentIssues().errors.length > 0) {
        setConfirmPublish(null);
        setPublishAttempt((n) => n + 1);
        return;
      }
      const answer = await publishLexyBot(bot.id, editor.revision(), goLive);
      setPublishedAtSave(editor.currentSaveCount());
      setPublishedStatus(answer.status ?? 'live');
      setPublishAttempt(0);
      const message = answer.created === false
        ? goLive
          ? `${draft.settings.name || 'The bot'} is live again, with the version it had before: nothing changed since.`
          : 'Nothing changed since the last version, so no new version was made.'
        : goLive
          ? `${draft.settings.name || 'The bot'} is live${answer.version ? `, as version ${answer.version}` : ''}.`
          : `Changes published${answer.version ? ` as version ${answer.version}` : ''}. Interviews that have not started yet get them.`;
      // Said once: the success notice sits in a status region (not also in the editor's live region).
      setActionDone(message);
      setConfirmPublish(null);
      void cache.client.invalidateQueries({ queryKey: lexyBotKeys.all(prefix) });
      onRefetch();
      void cache.client.invalidateQueries({ queryKey: lexyBotKeys.history(prefix, bot.id) });
    } catch (e) {
      setConfirmPublish(null);
      if (lexyErrorCode(e) === 'draft_invalid') {
        const refused = issuesFromError(e);
        if (refused) editor.replaceIssues(refused);
        setPublishAttempt((n) => n + 1);
      }
      setActionError(lexyBotErrorCopy(e, 'Nothing was published.'));
    } finally {
      setBusy(null);
    }
  }

  // The issues the summary shows are the live ones: after a flush they are the newest save's.
  const showSummary = publishAttempt > 0;

  async function discard() {
    if (busy || !canEdit) return;
    const yes = await confirm({
      title: 'Discard your changes?',
      description: 'The draft goes back to the version candidates get now.',
      confirmLabel: 'Discard changes',
      danger: true,
    });
    if (!yes) return;
    setBusy('discard');
    setActionError(null);
    try {
      await editor.flush();
      await discardLexyDraft(bot.id, editor.revision());
      void cache.client.invalidateQueries({ queryKey: lexyBotKeys.all(prefix) });
      await onReload();
    } catch (e) {
      setActionError(lexyBotErrorCopy(e, 'The changes were not discarded.'));
      setBusy(null);
    }
  }

  const [confirming, setConfirming] = useState<'offline' | 'archive' | null>(null);
  const [statusBusy, setStatusBusy] = useState(false);
  const menuRef = useRef<HTMLButtonElement>(null);

  async function changeStatus(kind: 'offline' | 'archive') {
    if (statusBusy) return;
    setStatusBusy(true);
    setActionError(null);
    try {
      // Saved first, so nothing typed is lost when the editor starts again from the server.
      await editor.flush();
      if (kind === 'offline') await takeLexyBotOffline(bot.id);
      else await archiveLexyBot(bot.id);
      setConfirming(null);
      const message = kind === 'offline' ? 'The bot is offline. New interviews do not get it.' : 'The bot is archived.';
      void cache.client.invalidateQueries({ queryKey: lexyBotKeys.history(prefix, bot.id) });
      setActionDone(message);
      void cache.client.invalidateQueries({ queryKey: lexyBotKeys.all(prefix) });
      await onReload();
    } catch (e) {
      setConfirming(null);
      setActionError(lexyBotErrorCopy(e, kind === 'offline' ? 'The bot was not taken offline.' : 'The bot was not archived.'));
    } finally {
      setStatusBusy(false);
    }
  }

  async function duplicate() {
    setActionError(null);
    try {
      await editor.flush();
      const copy = await duplicateLexyBot(bot.id);
      void cache.client.invalidateQueries({ queryKey: lexyBotKeys.all(prefix) });
      navigate(`/roles/lexy/${encodeURIComponent(copy.id)}`);
    } catch (e) {
      setActionError(lexyBotErrorCopy(e, 'The bot was not duplicated.'));
    }
  }

  // ── Copy a version into the draft (the API makes the draft that version; the editor starts again) ──
  async function copyIntoDraft(version: LexyVersion) {
    if (!canEdit || !version.script || !version.scorecard) return;
    const yes = await confirm({
      title: `Copy version ${version.version} into the draft?`,
      description: 'What is in the draft now is replaced. Candidates get it only after you publish.',
      confirmLabel: 'Copy into draft',
    });
    if (!yes) return;
    setActionError(null);
    // Copied here, from the history answer, and saved through the normal draft save (design 3.2 has no
    // copy route): the version's questions, scorecard and spoken settings; the bot's own name stays.
    const script = JSON.parse(JSON.stringify(version.script)) as LexyScript;
    const scorecard = JSON.parse(JSON.stringify(version.scorecard)) as LexyScorecard;
    const spoken = version.spoken ?? {};
    update((d) => ({
      ...d,
      script,
      scorecard,
      settings: {
        ...d.settings,
        ...(typeof spoken.role_name === 'string' ? { role_name: spoken.role_name } : {}),
        ...(typeof spoken.job_description === 'string' ? { job_description: spoken.job_description } : {}),
        ...(typeof spoken.candidate_facts === 'string' ? { candidate_facts: spoken.candidate_facts } : {}),
      },
    }));
    // The copied values replace whatever was typed: no earlier typed-value problem stays.
    setTypedIssues(new Map());
    setTab('questions');
    const saved = await editor.flush();
    announce(
      saved
        ? `Version ${version.version} copied into the draft and saved. Publish it to give it to candidates.`
        : `Version ${version.version} copied into the draft, but it is not saved yet.`,
    );
  }

  // The jobs this bot runs on (the Jobs tab reads the same key): a bot attached to a job cannot be taken
  // offline or archived, so those actions say why instead of failing after the press.
  const jobsQuery = useAppQuery(
    { queryKey: lexyBotKeys.jobs(prefix, bot.id), queryFn: ({ signal }) => listLexyBotJobs(bot.id, signal), staleTime: 0, enabled: canEdit },
    cache,
  );
  const attached = jobsQuery.data ? jobsQuery.data.length > 0 : bot.jobs_count > 0;
  const attachedReason = attached ? 'Remove it from its jobs first' : undefined;
  const menu: OverflowMenuItem[] = [
    { key: 'duplicate', label: 'Duplicate', onSelect: () => void duplicate(), disabled: !canChange },
    ...(canEdit && status === 'live'
      ? [{ key: 'offline', label: 'Take offline', haspopup: 'dialog' as const, disabled: attached, disabledReason: attachedReason, onSelect: () => setConfirming('offline') }]
      : []),
    ...(canEdit
      ? [{ key: 'archive', label: 'Archive', tone: 'danger' as const, haspopup: 'dialog' as const, disabled: attached, disabledReason: attachedReason, onSelect: () => setConfirming('archive') }]
      : []),
  ];

  const estimate = estimateScript(draft.script);
  // "Open all" / "Fold all": every topic card at once (sections and blocks are not touched).
  const topicKeys = placedTopics(draft.script).map((p) => `topic:${p.topic.id}`);
  const allTopicsOpen = topicKeys.every((key) => !closed.has(key));
  const setAllTopics = (open: boolean) =>
    setClosed((prev) => {
      const next = new Set(prev);
      for (const key of topicKeys) {
        if (open) next.delete(key);
        else next.add(key);
      }
      return next;
    });
  const statusWords = statusWordsFor(status, bot.latest_version !== null || publishedStatus !== null);
  const conflict = editor.saveState === 'conflict';

  return (
    <EditorStableContext.Provider value={stable}>
    <EditorContext.Provider value={context}>
      <div
        className="space-y-6"
        onChangeCapture={(event) => markEdited((event.target as HTMLElement).id)}
        onBlurCapture={(event) => {
          const id = (event.target as HTMLElement).id;
          if (id) setTouched((prev) => (prev.has(id) ? prev : new Set(prev).add(id)));
          editor.saveSoon();
        }}
      >
        <BackLink />
        <PageHeader
          title={
            <span className="flex flex-wrap items-center gap-3">
              <span className="break-words">{draft.settings.name || 'Untitled bot'}</span>
              <StatusBadge tone={statusWords.tone}>{statusWords.label}</StatusBadge>
            </span>
          }
          description="Structured interview. Lexy asks these questions, follows up on each answer, and rates every topic."
          actions={
            <div className="flex flex-wrap items-center gap-3">
              {/* Always mounted, so the line is announced when it appears. */}
              <p role="status" className="text-label text-ink-secondary">{leaving ? 'Saving before you leave…' : ''}</p>
              <SaveIndicator state={editor.saveState} error={editor.saveError} onRetry={editor.retry} readOnly={!canEdit} />
              <OverflowMenu ref={menuRef} label={`More actions for ${draft.settings.name || 'this bot'}`} triggerText="More" items={menu} align="end" />
            </div>
          }
        />

        {conflict && (
          <InlineNotice
            tone="danger"
            role="alert"
            action={
              <Button type="button" variant="secondary" size="sm" className={TOUCH} onClick={() => void onReload()}>
                Reload
              </Button>
            }
          >
            This bot was changed somewhere else. Reload to see the latest version.
          </InlineNotice>
        )}

        <PublishBanner
          status={status}
          latest={bot.latest_version}
          hasChanges={hasChanges}
          canEdit={canEdit && !conflict}
          busy={busy}
          publishRef={publishButtonRef}
          onPublish={() => void publish()}
          onDiscard={() => void discard()}
        />
        {actionError && <InlineNotice tone="danger" role="alert">{actionError}</InlineNotice>}
        <div role="status">{actionDone && <InlineNotice tone="success" role="none">{actionDone}</InlineNotice>}</div>

        {showSummary && (
          <IssueSummary
            errors={issues.errors}
            warnings={issues.warnings}
            typed={[...typedIssues].map(([fieldId, issue]) => ({ fieldId, ...issue }))}
            script={draft.script}
            attempt={publishAttempt}
            onGo={reveal}
          />
        )}

        <p role="status" aria-live="polite" className="sr-only" data-lexy-announce="">
          {liveText}
        </p>

        <Tabs
          ariaLabel="Bot"
          selectedId={tab}
          onSelect={setTab}
          items={[
            {
              id: 'questions',
              label: 'Questions',
              // Only the selected tab's content is in the page: the draft lives here, not in the panels.
              panel: tab !== 'questions' ? null : (
                <div className="flex flex-col gap-6">
                  <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
                    <EstimatedLength seconds={estimate.total_seconds} />
                    {topicKeys.length > 0 && (
                      <Button type="button" variant="ghost" size="sm" className={TOUCH} onClick={() => setAllTopics(!allTopicsOpen)}>
                        {allTopicsOpen ? 'Fold all' : 'Open all'}
                      </Button>
                    )}
                  </div>
                  <ScriptEditor />
                </div>
              ),
            },
            { id: 'scorecard', label: 'Scorecard', panel: tab === 'scorecard' ? <BotScorecardEditor /> : null },
            { id: 'settings', label: 'Settings', panel: tab === 'settings' ? <BotSettingsForm /> : null },
            {
              id: 'jobs',
              label: 'Jobs',
              panel: tab !== 'jobs' ? null : <BotJobsTab botId={bot.id} botName={draft.settings.name || 'this bot'} status={status} canChange={canChange} estimateSeconds={publishedEstimateSeconds ?? estimate.total_seconds} />,
            },
            { id: 'changes', label: 'Changes', panel: tab !== 'changes' ? null : <BotHistoryTab botId={bot.id} canEdit={canEdit} onCopy={(version) => void copyIntoDraft(version)} /> },
          ]}
        />

        <Dialog
          open={confirmPublish !== null}
          onClose={() => setConfirmPublish(null)}
          idPrefix="lexy-bot-publish"
          title={confirmPublish?.goLive === false
            ? `Publish changes to ${draft.settings.name || 'this bot'}?`
            : `Go live with ${draft.settings.name || 'this bot'}?`}
          description={`${mainTopics} ${mainTopics === 1 ? 'topic' : 'topics'}, estimated length about ${estimateMinutes(estimate.total_seconds)} minutes`}
          returnFocusRef={publishButtonRef}
          busy={busy === 'publish'}
        >
          {confirmPublish && (
            <div className="flex flex-col gap-3">
              {confirmPublish.jobNames !== null && (
                <p className="text-label text-ink-secondary">
                  {confirmPublish.jobNames.length === 0 ? 'Not on any job yet' : `Runs on ${confirmPublish.jobNames.join(', ')}`}
                </p>
              )}
              {/* The newest save's warnings: the draft that is published, not a copy from when the dialog opened. */}
              {issues.warnings.length > 0 && (
                <InlineNotice tone="warning" role="none">
                  <ul className="flex flex-col gap-1" aria-label="Things to check">
                    {[...issues.warnings]
                      .sort((a, b) => compareOrder(issueOrder(a), issueOrder(b)))
                      .map((warning, index) => (
                        <li key={`${warning.path}-${warning.code}-${index}`}>{issueLine(warning, draft.script, 'warning')}</li>
                      ))}
                  </ul>
                </InlineNotice>
              )}
              <div className="mt-1 flex flex-wrap justify-end gap-2">
                <Button type="button" variant="ghost" className={TOUCH} disabled={busy === 'publish'} onClick={() => setConfirmPublish(null)}>
                  Not yet
                </Button>
                <Button type="button" variant="primary" className={TOUCH} loading={busy === 'publish'} onClick={() => void confirmAndPublish()}>
                  {confirmPublish.goLive ? 'Go live' : 'Publish changes'}
                </Button>
              </div>
            </div>
          )}
        </Dialog>

        <Dialog
          open={confirming !== null}
          onClose={() => setConfirming(null)}
          idPrefix="lexy-bot-status"
          title={confirming === 'archive' ? 'Archive this bot?' : 'Take this bot offline?'}
          description={
            confirming === 'archive'
              ? 'It leaves the list and can no longer be changed or attached. Interviews already set to use it keep it.'
              : 'New interviews stop getting it. Interviews already set to use it keep it.'
          }
          returnFocusRef={menuRef}
          busy={statusBusy}
        >
          <p className="text-label text-ink-secondary">A bot that is attached to a job has to be removed from its jobs first.</p>
          <div className="mt-4 flex flex-wrap justify-end gap-2">
            <Button type="button" variant="ghost" className={TOUCH} disabled={statusBusy} onClick={() => setConfirming(null)}>
              Cancel
            </Button>
            <Button
              type="button"
              variant={confirming === 'archive' ? 'danger' : 'primary'}
              className={TOUCH}
              loading={statusBusy}
              onClick={() => { if (confirming) void changeStatus(confirming); }}
            >
              {confirming === 'archive' ? 'Archive' : 'Take offline'}
            </Button>
          </div>
        </Dialog>
        {confirmElement}
      </div>
    </EditorContext.Provider>
    </EditorStableContext.Provider>
  );
}
