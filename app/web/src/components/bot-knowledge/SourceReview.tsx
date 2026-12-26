/**
 * Sources (M067): one source, read section by section before a bot may use it.
 *
 * What is on the screen is what is acted on (ruling S17): Make live and Keep the old text carry the version
 * id and version of the text shown here, never freshly loaded ones, so the server can say "The page was read
 * again" when they are old.
 *
 * Switches are saved one after the other, each with the version the one before it brought back. A press
 * shows at once. If one is refused, the rest of the queue is dropped and the screen goes back to what is
 * saved. Leaving this view does not lose presses that are still waiting to be saved.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type FocusEvent } from 'react';
import { api } from '../../api';
import type { Source, SourceDetail, SourceEvent, SourcePool, SourceRow, SourceSection, SourceVersionFull } from '../../lib/bot-sources-types';
import { projectSource, sectionsGone, sectionsOn } from '../../lib/bot-sources';
import { formatDateTime } from '../../lib/datetime';
import { Button, ErrorPanel, GlassPanel, InlineNotice, LoadingPanel, SectionHeader, SegmentedControl, cx } from '../design';
import { SOURCES_COPY, countsLine, cutLine, eventNumbers, eventWho, eventWords, onlyHeldLabel, overLimitWords, poolWho } from './botSourcesCopy';
import { isSourceGone, screenIsOld, sourcesErrorLine } from './botSourcesErrors';
import { SourceButtons, type SourceActions } from './SourceCard';
import { LONG_TEXT, SourceChips, SourceLines, SourceMeter, sourceDates, sourceOrigin, type JobName } from './SourceParts';
import { SourceSectionItem } from './SourceSectionItem';

type State = { status: 'loading' } | { status: 'failed'; message: string } | { status: 'ready'; source: Source; events: SourceEvent[] };
type Shown = 'waiting' | 'live';

export interface SourceReviewProps {
  id: string;
  /** This source in the list, once the list has it: its name shows before the text has loaded. */
  row: SourceRow | null;
  switchedOn: boolean;
  /** Null while the list could not be read: then only the server knows whether the text fits. */
  pools: readonly SourcePool[] | null;
  maxChars: number;
  jobName: JobName;
  busy: boolean;
  problem: string | null;
  /** Bumped when something about this source changed elsewhere: read it again. */
  reloadKey: number;
  actions: SourceActions;
  onBack: () => void;
  onMakeLive: (source: Source, on: number, chars: number, opener: HTMLElement) => void;
  onKeepOld: (source: Source, opener: HTMLElement) => void;
  onEdit: (source: Source) => void;
  /** A switch was saved: the list keeps in step. */
  onRow: (row: SourceRow) => void;
  onProblem: (id: string, message: string | null) => void;
  onGone: () => void;
  onAnnounce: (message: string) => void;
}

export function SourceReview(props: SourceReviewProps) {
  const { id, row, switchedOn, pools, maxChars, jobName, busy, problem, reloadKey, actions, onRow, onProblem, onGone, onAnnounce } = props;
  const [state, setState] = useState<State>({ status: 'loading' });
  const [retry, setRetry] = useState(0);
  const [pressed, setPressed] = useState<Readonly<Record<string, boolean>>>({});
  const [saving, setSaving] = useState(false);
  const [onlyHeld, setOnlyHeld] = useState(false);
  const [shown, setShown] = useState<Shown>('waiting');
  const [readDuring, setReadDuring] = useState(false);
  const barRef = useRef<HTMLDivElement | null>(null);
  /** The source as the next switch must name it: ahead of the drawn state while a queue is running. */
  const current = useRef<{ source: Source; events: SourceEvent[] } | null>(null);
  const queue = useRef<Array<{ sectionId: string; use: boolean; versionId: string }>>([]);
  const running = useRef(false);

  const accept = useCallback(
    (detail: SourceDetail) => {
      const before = current.current?.source ?? null;
      const next = detail.source;
      // An answer that was already on its way when a switch was saved shows an older text: leave it.
      if (before && next.version < before.version) return;
      if (before?.waiting && next.waiting && before.waiting.version_id !== next.waiting.version_id) {
        queue.current = [];
        setPressed({});
        setReadDuring(true);
        onAnnounce(SOURCES_COPY.readDuring);
      }
      // S36: nothing waits any more, so there is no new text to look at.
      if (!next.waiting) setReadDuring(false);
      current.current = { source: next, events: Array.isArray(detail.events) ? detail.events : [] };
      setState({ status: 'ready', ...current.current });
    },
    [onAnnounce],
  );

  useEffect(() => {
    const ctrl = new AbortController();
    Promise.resolve()
      .then(() => api.getBotSource(id, ctrl.signal))
      .then((detail) => {
        if (!ctrl.signal.aborted) accept(detail);
      })
      .catch((e: unknown) => {
        if (ctrl.signal.aborted) return;
        if (isSourceGone(e)) onGone();
        // What is on the screen stays when only a second look failed.
        else setState((s) => (s.status === 'ready' ? s : { status: 'failed', message: sourcesErrorLine(e, 'open') }));
      });
    return () => ctrl.abort();
  }, [id, reloadKey, retry, accept, onGone]);

  const run = useCallback(async () => {
    if (running.current) return;
    running.current = true;
    setSaving(true);
    for (let job = queue.current.shift(); job; job = queue.current.shift()) {
      const at = current.current;
      if (!at) break;
      const { sectionId, use, versionId } = job;
      try {
        const res = await api.setBotSourceSection(at.source.id, sectionId, { use, waiting_version_id: versionId, expected_version: at.source.version });
        const now = current.current ?? at;
        if (now.source.waiting?.version_id === versionId && res.source.version >= now.source.version) {
          const waiting: SourceVersionFull = {
            ...now.source.waiting,
            counts: res.source.waiting?.counts ?? now.source.waiting.counts,
            sections: now.source.waiting.sections.map((s) => (s.id === sectionId ? { ...s, use } : s)),
          };
          current.current = { ...now, source: { ...now.source, version: res.source.version, waiting } };
          setState({ status: 'ready', ...current.current });
        }
        if (!queue.current.some((q) => q.sectionId === sectionId)) {
          setPressed((p) => {
            const { [sectionId]: _saved, ...rest } = p;
            return rest;
          });
        }
        onRow(res.source);
      } catch (e) {
        queue.current = [];
        setPressed({});
        if (isSourceGone(e)) onGone();
        else onProblem(at.source.id, sourcesErrorLine(e, 'change'));
        if (screenIsOld(e)) setRetry((n) => n + 1);
      }
    }
    running.current = false;
    setSaving(false);
  }, [onGone, onProblem, onRow]);

  const use = useCallback(
    (section: SourceSection, next: boolean) => {
      const versionId = current.current?.source.waiting?.version_id;
      if (!versionId) return;
      onProblem(id, null);
      setPressed((p) => ({ ...p, [section.id]: next }));
      queue.current = [...queue.current.filter((q) => q.sectionId !== section.id), { sectionId: section.id, use: next, versionId }];
      void run();
    },
    [id, onProblem, run],
  );

  const source = state.status === 'ready' ? state.source : null;
  const waiting = source?.status === 'archived' ? null : (source?.waiting ?? null);
  const text = source ? (waiting && !(shown === 'live' && source.live) ? waiting : (source.live ?? source.waiting)) : null;
  const editable = waiting !== null && text === waiting;
  const sections = useMemo(
    () => (text?.sections ?? []).map((s) => (editable && s.id in pressed ? { ...s, use: pressed[s.id] } : s)),
    [text, editable, pressed],
  );
  const total = useMemo(() => sectionsOn(sections), [sections]);
  const withHeld = sections.filter((s) => s.held.length > 0).length;
  const listed = onlyHeld ? sections.filter((s) => s.held.length > 0) : sections;
  const compares = editable && source?.live != null && waiting !== null && !waiting.same_text_as_live;
  const news = compares ? listed.filter((s) => s.mark !== 'same') : [];
  const groups = compares && news.length > 0
    ? [
        { id: 'news', title: SOURCES_COPY.newOrChanged, sections: news },
        { id: 'same', title: SOURCES_COPY.sameAsBefore, sections: listed.filter((s) => s.mark === 'same') },
      ].filter((g) => g.sections.length > 0)
    : [{ id: 'all', title: null, sections: listed }];
  const gone = useMemo(() => (compares && source?.live && waiting ? sectionsGone(source.live, waiting) : []), [compares, source, waiting]);

  const need = source && waiting && editable && pools ? projectSource(pools, source, total.chars) : null;
  const othersHaveOwn = (pools ?? []).some((p) => p.job_mapping_id !== null);
  const who = need ? poolWho(need.bot, need.job_mapping_id ? jobName(need.job_mapping_id, source?.job_title) : null, othersHaveOwn) : '';
  const over = need !== null && need.chars > maxChars;
  const stop = !source || !editable ? null : source.job_removed ? SOURCES_COPY.jobFirst : total.on === 0 ? SOURCES_COPY.nothingOn : over ? overLimitWords(who, need.chars, maxChars, total.chars) : null;

  // The browser leaves room for the bar when it scrolls to something (Tab, a link, find on the page).
  const hasBar = editable;
  useEffect(() => {
    const bar = barRef.current;
    if (!hasBar || !bar) return undefined;
    const page = document.documentElement;
    const before = page.style.scrollPaddingBottom;
    const room = () => {
      page.style.scrollPaddingBottom = `${Math.ceil(bar.getBoundingClientRect().height) + 16}px`;
    };
    room();
    const watch = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(room);
    watch?.observe(bar);
    return () => {
      watch?.disconnect();
      page.style.scrollPaddingBottom = before;
    };
  }, [hasBar]);
  /**
   * The bar at the bottom floats over the sections: what the keyboard focuses under it is moved out. Only
   * the keyboard: moving the page under a finger or a mouse that is pressing would lose the press.
   */
  function uncover(e: FocusEvent<HTMLElement>) {
    const target = e.target as HTMLElement;
    if (!barRef.current || barRef.current.contains(target) || !target.matches(':focus-visible')) return;
    requestAnimationFrame(() => {
      const bar = barRef.current;
      if (!bar || document.activeElement !== target) return;
      const hidden = target.getBoundingClientRect().bottom + 16 - bar.getBoundingClientRect().top;
      if (hidden > 0) window.scrollBy({ top: hidden });
    });
  }

  // The list is read while a reading runs: its row says how the source stands now, unless a switch saved here is newer.
  const about: SourceRow | null = row && (!source || row.version >= source.version) ? row : source;
  const origin = about ? sourceOrigin(about) : null;
  return (
    <div className="min-w-0 space-y-5" data-source-review={id}>
      <Button size="sm" variant="ghost" onClick={props.onBack} icon={<BackIcon />}>
        {SOURCES_COPY.back}
      </Button>

      <GlassPanel padding="md" className="min-w-0 space-y-3">
        <h2 id="bk-source-heading" tabIndex={-1} className={`${LONG_TEXT} rounded-control text-section text-ink outline-none focus-visible:ring-2 focus-visible:ring-ink`}>
          {about?.label ?? SOURCES_COPY.title}
        </h2>
        {about && origin && (
          about.url ? (
            <p className={`${LONG_TEXT} text-label`}>
              <a href={about.url} target="_blank" rel="noopener noreferrer" className="textlink rounded-control text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-ink">
                {origin}
              </a>
            </p>
          ) : (
            <p className={`${LONG_TEXT} text-label text-ink-tertiary`}>{origin}</p>
          )
        )}
        {about && (
          <>
            <SourceChips row={about} switchedOn={switchedOn} jobName={jobName} />
            <SourceLines row={about} />
            <p className={`${LONG_TEXT} text-meta text-ink-tertiary`}>{sourceDates(about)}</p>
          </>
        )}
        {source && about && (
          <div className="flex flex-wrap items-center gap-2">
            {source.live && !source.waiting && source.status !== 'archived' && (
              <Button size="sm" variant="secondary" aria-disabled={busy || undefined} onClick={() => (busy ? undefined : props.onEdit(source))}>
                {SOURCES_COPY.changeSections}
              </Button>
            )}
            <SourceButtons row={about} busy={busy} actions={actions} inReview />
          </div>
        )}
        {problem && !editable && (
          <InlineNotice tone="danger" role="alert">
            {problem}
          </InlineNotice>
        )}
      </GlassPanel>

      {state.status === 'loading' && <LoadingPanel label={SOURCES_COPY.openLoading} compact />}
      {state.status === 'failed' && <ErrorPanel message={state.message} onRetry={() => setRetry((n) => n + 1)} compact />}

      {source && text && (
        <GlassPanel as="section" padding="none" className="min-w-0" aria-labelledby="bk-source-heading" onFocusCapture={uncover}>
          <div className="space-y-4 p-5 pb-2 sm:p-6 sm:pb-2">
            {readDuring && editable && (
              <InlineNotice tone="warning" role="none">
                {SOURCES_COPY.readDuring}
              </InlineNotice>
            )}
            {editable && (
              <InlineNotice tone="warning" role="none">
                {SOURCES_COPY.reminder}
              </InlineNotice>
            )}
            {editable && <p className="text-label text-ink-secondary">{SOURCES_COPY.rules}</p>}
            {source.all_jobs && <p className="text-label text-ink">{SOURCES_COPY.allJobsRule}</p>}
            {waiting && source.live && (
              <SegmentedControl<Shown>
                ariaLabel={SOURCES_COPY.whichText}
                value={editable ? 'waiting' : 'live'}
                onChange={setShown}
                options={[
                  { value: 'waiting', label: waiting.same_text_as_live ? SOURCES_COPY.yourChanges : SOURCES_COPY.newText },
                  { value: 'live', label: source.in_use ? SOURCES_COPY.textNow : SOURCES_COPY.textNowOff },
                ]}
              />
            )}
            {text.cut && <p className="text-label text-ink">{cutLine(text.counts.sections, source.kind)}</p>}
            {gone.length > 0 && (
              <p className={`${LONG_TEXT} text-label text-ink`}>
                {SOURCES_COPY.gone} {gone.join('; ')}
              </p>
            )}
            {(withHeld > 0 || onlyHeld) && (
              <div className="flex items-start gap-2">
                <input
                  id="bk-source-only-held"
                  type="checkbox"
                  checked={onlyHeld}
                  onChange={(e) => setOnlyHeld(e.target.checked)}
                  className="mt-0.5 h-4 w-4 shrink-0 rounded border-[var(--control)] accent-[var(--info)] focus:outline-none focus-visible:ring-2 focus-visible:ring-ink focus-visible:ring-offset-2"
                />
                <label htmlFor="bk-source-only-held" className="text-sm text-ink">
                  {onlyHeldLabel(withHeld)}
                </label>
              </div>
            )}
          </div>
          {listed.length === 0 && <p className="px-5 py-6 text-sm text-ink-secondary sm:px-6">{SOURCES_COPY.noneHeld}</p>}
          {groups.map((group) => (
            <div key={group.id} className="min-w-0 px-5 sm:px-6">
              {group.title && (
                <h3 className="border-b border-line pb-2 pt-4 text-section text-ink">
                  {group.title} <span className="text-label font-normal tabular-nums text-ink-tertiary">{group.sections.length}</span>
                </h3>
              )}
              <ul>
                {group.sections.map((s) => (
                  <SourceSectionItem key={s.id} section={s} use={s.use} onUse={editable ? use : undefined} showMark={compares} level={group.title ? 4 : 3} />
                ))}
              </ul>
            </div>
          ))}
          {editable && (
            <div ref={barRef} data-source-bar="" className="sticky bottom-0 z-10 space-y-2 rounded-b-control border-t border-line-strong bg-surface px-5 py-3 sm:px-6">
              {need && <SourceMeter id="bk-source-meter" who={who} chars={need.chars} max={maxChars} prefix={SOURCES_COPY.thisWouldMake} quiet={over} />}
              {problem && (
                <InlineNotice tone="danger" role="alert">
                  {problem}
                </InlineNotice>
              )}
              {stop && (
                <p id="bk-source-stop" className={cx(LONG_TEXT, 'text-label', over ? 'text-error-text' : 'text-ink')}>
                  {stop}
                </p>
              )}
              <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
                <p className="text-label tabular-nums text-ink-secondary">
                  {saving ? SOURCES_COPY.saving : countsLine(total.on, sections.length, total.chars)}
                </p>
                <div className="flex flex-wrap gap-2">
                  {source.live && (
                    <Button variant="secondary" disabled={busy || saving} onClick={(e) => props.onKeepOld(source, e.currentTarget)}>
                      {waiting?.same_text_as_live ? SOURCES_COPY.discard : SOURCES_COPY.keepOld}
                    </Button>
                  )}
                  <Button
                    variant="primary"
                    disabled={busy || saving || stop !== null}
                    aria-describedby={stop ? 'bk-source-stop' : undefined}
                    onClick={(e) => props.onMakeLive(source, total.on, total.chars, e.currentTarget)}
                  >
                    {SOURCES_COPY.makeLive}
                  </Button>
                </div>
              </div>
            </div>
          )}
        </GlassPanel>
      )}

      {state.status === 'ready' && <LastChanges events={state.events} />}
    </div>
  );
}

function LastChanges({ events }: { events: readonly SourceEvent[] }) {
  return (
    <GlassPanel as="section" padding="md" className="min-w-0 space-y-3" aria-labelledby="bk-source-changes">
      <SectionHeader level={3} id="bk-source-changes" title={SOURCES_COPY.lastChanges} />
      {events.length === 0 && <p className="text-label text-ink-secondary">{SOURCES_COPY.noChanges}</p>}
      <ol className="space-y-2">
        {events.map((e, i) => (
          <li key={`${e.at}-${i}`} className={`${LONG_TEXT} text-label text-ink`}>
            {eventWho(e.action, e.by_name)} {eventWords(e.action)}
            {e.action === 'make_live' && e.sections_on !== null && e.chars !== null ? ` (${eventNumbers(e.sections_on, e.chars)})` : ''}
            <span className="text-ink-tertiary">, {formatDateTime(e.at)}</span>
          </li>
        ))}
      </ol>
    </GlassPanel>
  );
}

function BackIcon() {
  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" className="h-4 w-4">
      <path d="M10 3 5 8l5 5" />
    </svg>
  );
}
