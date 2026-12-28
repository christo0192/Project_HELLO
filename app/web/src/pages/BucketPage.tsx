/**
 * Candidate buckets: the bucket page `/buckets/:id` and the list `/buckets` (staff: "Buckets"; a shared
 * viewer, in the bare shell: "Shared with you").
 *
 * The bucket page: the rows on the left and the chat on the right (below on a phone). The owner also
 * has rename, delete, the Share panel and per-row move / remove. Someone it was shared with sees the
 * rows and the chat only. Read again every 20 s and on focus while the page is visible.
 *
 * A bucket that fills itself (0228) lists whoever matches its owner's saved filters when it is read: the first
 * 500 and how many in all. Its owner reads the filters in words and has "Open as filters"; a colleague reads
 * whose filters they are. Nobody is moved or removed by hand. When the owner lost access or a saved filter no
 * longer works, nobody is listed and the page says why. Read again every 60 s (it works the list out each time).
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { api } from '../api';
import { BucketChat, MarkWord } from '../components/buckets/BucketChat';
import { BucketFormDialog } from '../components/buckets/BucketFormDialog';
import { SharePanel } from '../components/buckets/SharePanel';
import { Button, buttonClass, Dialog, EmptyPanel, ErrorPanel, InlineNotice, LoadingPanel, OverflowMenu, PageHeader, StatusBadge } from '../components/design';
import type { OverflowMenuItem } from '../components/design';
import { CANDIDATE_GROUP_LABEL, isCandidateGroup } from '../components/talent/candidate-group';
import { candidateGroupTone } from '../components/talent/candidateGroupView';
import { VerdictMark } from '../components/session/VerdictMark';
import { useAuthUserId, useIsSharedViewer } from '../lib/auth';
import { clearReturnTo } from '../lib/return-to';
import {
  AUTO_WORDS,
  bucketColourCss,
  bucketErrorWords,
  bucketTime,
  fillsItself,
  fromOwnerFiltersWords,
  isPickedBucket,
  nudgeBell,
  refreshBuckets,
  staleWords,
  useBuckets,
} from '../lib/buckets';
import type { Bucket, BucketColour, BucketOpenResponse, BucketRow } from '../lib/buckets-types';
import { filterWordsLine, savedFilterWords } from '../components/talent/candidateFilterWords';
import { jobFilterOptions } from '../lib/mapped-roles';
import { useRolesQuery } from '../lib/query/candidate-roles';
import { useAshbyJobsQuery } from '../lib/query/candidates';
import { humanizeEnum } from '../lib/humanize';
import { markCandidateListsStale } from '../lib/query/candidates';
import { useAppQueryClient, useQueryPrefix } from '../lib/query/scope';

const POLL_MS = 20_000;
/** A bucket that fills itself is worked out on every read: read it less often. */
export const AUTO_POLL_MS = 60_000;
const SHARED_ONLY_LINE = 'You only have access to shared candidate links. Open the link you were sent.';

function rowName(row: BucketRow): string {
  return row.name?.trim() || 'Unnamed candidate';
}

function BucketDot({ colour }: { colour: BucketColour }) {
  return <span aria-hidden="true" className="inline-block h-3 w-3 shrink-0 rounded-full" style={{ background: bucketColourCss(colour) }} />;
}

/** The status pill and the verdict mark, as the Candidates list draws them. Nothing for a field the server did not send. */
function RowStatus({ row }: { row: BucketRow }) {
  const group = row.group && isCandidateGroup(row.group) ? row.group : null;
  const label = group ? CANDIDATE_GROUP_LABEL[group] : row.status ? humanizeEnum(row.status) : null;
  const waiting = row.can_open && row.pending && !label && !row.recommendation;
  if (!label && !row.recommendation && !waiting) return null;
  return (
    <p className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1">
      {label && <StatusBadge tone={group ? candidateGroupTone(group) : 'neutral'}>{label}</StatusBadge>}
      {waiting && <span className="text-label text-ink-secondary">Waiting for screening</span>}
      <VerdictMark recommendation={row.recommendation} score={row.score} />
    </p>
  );
}

/* ── One row ───────────────────────────────────────────────────────── */

function Row({
  row,
  selected,
  onSelect,
  bucketId,
  owner,
  others,
  onMove,
  onRemove,
  handsOff,
}: {
  row: BucketRow;
  selected: boolean;
  onSelect: () => void;
  bucketId: string;
  owner: boolean;
  others: Bucket[];
  onMove: (candidateId: string, to: Bucket) => void;
  onRemove: (candidateId: string) => void;
  /** A bucket that fills itself: nobody is moved or removed by hand. */
  handsOff: boolean;
}) {
  const name = rowName(row);
  const facts = [row.role_title, row.experience_years !== null ? `${row.experience_years} yr${row.experience_years === 1 ? '' : 's'}` : null]
    .filter(Boolean)
    .join(' · ');
  const menu: OverflowMenuItem[] = handsOff ? [] : [
    ...others.slice(0, 8).map((b) => ({ key: `to-${b.id}`, label: `Move to ${b.name}`, onSelect: () => onMove(row.candidate_id, b) })),
    { key: 'remove', label: 'Remove from bucket', tone: 'danger' as const, onSelect: () => onRemove(row.candidate_id) },
  ];

  return (
    <li
      data-bucket-row=""
      onClick={(event) => {
        if (!(event.target as HTMLElement).closest('a,button,[role="menu"]')) onSelect();
      }}
      className={
        'rounded-card border bg-surface p-3 transition-colors duration-hover ' +
        (selected ? 'border-ink shadow-[0_0_0_1px_var(--ink)]' : 'border-line-strong hover:bg-surface-secondary')
      }
    >
      <div className="flex flex-wrap items-start gap-x-3 gap-y-2">
        <div className="min-w-0 flex-1">
          <p className="min-w-0 [overflow-wrap:anywhere] text-sm font-semibold text-ink">
            {row.can_open ? (
              <Link
                to={`/candidates/${row.candidate_id}`}
                state={{ fromBucket: bucketId }}
                className="text-ink underline decoration-ink-muted underline-offset-2 hover:decoration-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-ink"
              >
                {name}
              </Link>
            ) : (
              name
            )}
          </p>
          {facts && <p className="mt-0.5 text-label text-ink-secondary">{facts}</p>}
          <RowStatus row={row} />
          {row.marks.length > 0 ? (
            <ul className="mt-2 flex flex-wrap gap-x-3 gap-y-1" aria-label={`Marks for ${name}`}>
              {row.marks.slice(0, 5).map((m) => (
                <li key={`${m.author_name}-${m.at}`} className="inline-flex items-center gap-1.5 text-label text-ink">
                  <span className="font-medium">{m.author_name}</span>
                  <MarkWord mark={m.mark} />
                </li>
              ))}
              {row.marks.length > 5 && <li className="text-label text-ink-secondary">+{row.marks.length - 5} more</li>}
            </ul>
          ) : (
            <p className="mt-2 text-label text-ink-tertiary">No marks yet</p>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Button size="sm" variant={selected ? 'primary' : 'secondary'} className="h-7" aria-pressed={selected} aria-label={`Chat about ${name}`} onClick={onSelect}>
            {row.message_count > 0 ? `Chat · ${row.message_count}` : 'Chat'}
          </Button>
          {owner && menu.length > 0 && (
            <OverflowMenu label={`More actions for ${name}`} triggerText="More" items={menu} className="!h-7 !px-2.5 !text-label" />
          )}
        </div>
      </div>
    </li>
  );
}

/* ── The page ──────────────────────────────────────────────────────── */

/** One page per person and bucket: nothing of the last one, and no late answer for it, can stay on screen. */
export function BucketPage() {
  const { id = '' } = useParams<{ id: string }>();
  const owner = useAuthUserId();
  return <OneBucket key={`${owner}:${id}`} id={id} />;
}

function OneBucket({ id }: { id: string }) {
  const shared = useIsSharedViewer();
  const owner = useAuthUserId();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const mine = useBuckets();
  // A Candidates list filtered by this bucket shows other people after a move, a removal or a delete.
  const { client } = useAppQueryClient();
  const prefix = useQueryPrefix();
  const [data, setData] = useState<BucketOpenResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [missing, setMissing] = useState(false);
  // The address says whose chat is open, so a notification pressed on this very page opens its candidate.
  const picked = searchParams.get('candidate');
  const [opened, setOpened] = useState(0);
  const chatRef = useRef<HTMLElement | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const editRef = useRef<HTMLButtonElement | null>(null);
  const deleteRef = useRef<HTMLButtonElement | null>(null);

  // A shared bucket link is a sign-in return-to: arriving here is its consume point.
  useEffect(clearReturnTo, []);

  // The answer on the screen. One that says nothing new redraws nothing and does not wake the bell. A bucket
  // that fills itself has a new "Checked" time in every answer: that is drawn, and is no news for the bell.
  const shown = useRef('');
  const told = useRef('');
  const read = useCallback(async () => {
    try {
      const answer = await api.getBucket(id);
      const words = JSON.stringify(answer);
      if (words !== shown.current) {
        shown.current = words;
        setData(answer);
      }
      const news = JSON.stringify({ ...answer, facts_as_of: null });
      if (news !== told.current) {
        told.current = news;
        nudgeBell();
      }
      setError(null);
      setMissing(false);
    } catch (e) {
      const status = (e as { status?: unknown } | null)?.status;
      if (status === 404) setMissing(true);
      else setError(bucketErrorWords(e, 'This bucket could not be loaded.'));
    }
  }, [id]);

  useEffect(() => {
    shown.current = '';
    told.current = '';
    setData(null);
    setError(null);
    setMissing(false);
    void read();
  }, [read]);

  const auto = data !== null && fillsItself(data.bucket);
  const pollMs = auto ? AUTO_POLL_MS : POLL_MS;
  useEffect(() => {
    const again = () => {
      if (document.visibilityState === 'visible') void read();
    };
    const timer = window.setInterval(again, pollMs);
    window.addEventListener('focus', again);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', again);
    };
  }, [read, pollMs]);

  const rows = useMemo(() => data?.rows ?? [], [data]);
  const loaded = data !== null;

  function openChat(candidateId: string) {
    setSearchParams({ candidate: candidateId }, { replace: true });
    setOpened((n) => n + 1);
  }

  // Below 1024px the chat sits under the rows: opening one brings it into view and moves focus to it.
  useEffect(() => {
    if (!loaded || !picked || window.matchMedia?.('(min-width: 1024px)').matches) return;
    chatRef.current?.scrollIntoView?.({ block: 'start' });
    chatRef.current?.focus({ preventScroll: true });
  }, [loaded, picked, opened]);

  // Names seen on this page, so a person who stops matching keeps their name in the chat that stays open.
  const namesSeen = useRef(new Map<string, string>());
  for (const r of rows) namesSeen.current.set(r.candidate_id, rowName(r));
  // A notification hands over the name of the person it is about (they may not be listed any more).
  const handedName = (useLocation().state as { candidateName?: unknown } | null)?.candidateName;
  // A bucket that fills itself: the chat shown first is pinned to its person, so a read that sorts someone
  // new to the top never moves it (nor clears what is being typed, nor takes the keyboard focus away).
  const firstChat = useRef<{ bucket: string; candidate: string } | null>(null);
  if (auto && !picked && rows[0] && firstChat.current?.bucket !== id) {
    firstChat.current = { bucket: id, candidate: rows[0].candidate_id };
  }
  const pinned = auto ? picked ?? (firstChat.current?.bucket === id ? firstChat.current.candidate : null) : picked;
  const pickedRow = rows.find((r) => r.candidate_id === pinned) ?? null;
  // A bucket that fills itself: the chat asked for or pinned (a notification, the first one shown, or one open
  // when they stopped matching) stays open though they are no longer listed; it says so and cannot be added to.
  const chatTarget: { id: string; name: string } | null = pickedRow
    ? { id: pickedRow.candidate_id, name: rowName(pickedRow) }
    : auto && pinned
      ? { id: pinned, name: namesSeen.current.get(pinned) ?? (typeof handedName === 'string' && handedName.trim() ? handedName : 'This candidate') }
      : rows[0]
        ? { id: rows[0].candidate_id, name: rowName(rows[0]) }
        : null;
  const bucket = data?.bucket ?? null;
  const isOwner = bucket?.mine === true && !shared;
  // Only buckets people can be moved into by hand.
  const others = useMemo(() => mine.buckets.filter((b) => b.mine && b.id !== id && isPickedBucket(b)), [mine.buckets, id]);

  /** A refusal of a hand edit: a bucket that fills itself (a list read before it was made) reads the list again. */
  function handEditRefused(e: unknown, fallback: string) {
    if ((e as { code?: unknown; message?: unknown } | null)?.code === 'auto_bucket' || (e as { message?: unknown } | null)?.message === 'auto_bucket') {
      void refreshBuckets(owner);
    }
    setNotice(bucketErrorWords(e, fallback));
  }

  async function move(candidateId: string, to: Bucket) {
    setNotice(null);
    try {
      await api.moveBucketMembers(id, { candidate_ids: [candidateId], to: to.id });
      markCandidateListsStale(client, prefix);
      setNotice(`Moved to ${to.name}.`);
      await read();
      void refreshBuckets(owner);
    } catch (e) {
      handEditRefused(e, 'That candidate was not moved. Try again.');
    }
  }

  async function remove(candidateId: string) {
    setNotice(null);
    try {
      await api.editBucketMembers(id, { remove: [candidateId] });
      markCandidateListsStale(client, prefix);
      setNotice('Removed from this bucket.');
      await read();
      void refreshBuckets(owner);
    } catch (e) {
      handEditRefused(e, 'That candidate was not removed. Try again.');
    }
  }

  async function rename(name: string, colour: BucketColour) {
    await api.updateBucket(id, { name, colour });
    setEditing(false);
    await read();
    void refreshBuckets(owner);
  }

  async function destroy() {
    setDeleteBusy(true);
    setDeleteError(null);
    try {
      await api.deleteBucket(id);
      markCandidateListsStale(client, prefix);
      void refreshBuckets(owner);
      navigate('/candidates', { replace: true });
    } catch (e) {
      setDeleteError(bucketErrorWords(e, 'The bucket was not deleted. Try again.'));
      setDeleteBusy(false);
    }
  }

  const back = shared ? (
    <Link to="/buckets" className="mb-3 inline-flex min-h-11 items-center gap-1 text-sm text-ink-secondary hover:text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-ink">
      ← Shared with you
    </Link>
  ) : (
    <Link to="/candidates" className="mb-3 inline-flex min-h-11 items-center gap-1 text-sm text-ink-secondary hover:text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-ink">
      ← Back to candidates
    </Link>
  );

  if (missing) {
    return (
      <div>
        {back}
        <EmptyPanel
          title="This bucket could not be found"
          hint="It may have been deleted, or it is no longer shared with you."
        />
      </div>
    );
  }
  if (error && !data) {
    return (
      <div>
        {back}
        <ErrorPanel message={error} onRetry={() => void read()} />
      </div>
    );
  }
  if (!data || !bucket) {
    return (
      <div>
        {back}
        <LoadingPanel label="Loading the bucket…" />
      </div>
    );
  }

  const size = bucket.size ?? 0;
  const reviewed = auto ? `Reviewed ${bucket.marked.toLocaleString()}` : `Reviewed ${bucket.marked.toLocaleString()} of ${size.toLocaleString()}`;
  const ruleParams = typeof data.rule_params === 'string' && data.rule_params !== '' ? data.rule_params.replace(/^\?/, '') : null;
  const description = auto
    ? `${bucket.mine ? 'Yours' : `From ${bucket.owner_name}`} · ${reviewed}`
    : `${bucket.mine ? 'Yours' : `From ${bucket.owner_name}`} · ${size.toLocaleString()} ${size === 1 ? 'candidate' : 'candidates'} · ${reviewed}`;
  /** Why a bucket that fills itself lists nobody, when it is not just that nobody matches. */
  // The owner is told it is their own access that went; a colleague that the owner's did.
  const nobodyBecause = !auto ? null : data.paused ? (isOwner ? AUTO_WORDS.pausedOwner : AUTO_WORDS.paused) : data.stale ? staleWords(data.stale) : null;

  return (
    <div data-bucket-page="">
      {back}
      <PageHeader
        title={
          <span className="inline-flex min-w-0 items-center gap-2.5">
            <BucketDot colour={bucket.colour} />
            <span className="min-w-0 [overflow-wrap:anywhere]">{bucket.name}</span>
          </span>
        }
        description={description}
        actions={
          isOwner ? (
            <>
              {auto && ruleParams !== null && !data.paused && !data.stale && (
                <Link to={`/candidates?${ruleParams}`} className={buttonClass('secondary', 'md')}>
                  Open as filters
                </Link>
              )}
              <Button ref={editRef} variant="secondary" onClick={() => setEditing(true)}>
                Rename or recolour
              </Button>
              <Button ref={deleteRef} variant="danger-quiet" onClick={() => setDeleting(true)}>
                Delete bucket
              </Button>
            </>
          ) : undefined
        }
      />

      {error && (
        <InlineNotice tone="warning" role="alert" className="mt-4">
          {error}
        </InlineNotice>
      )}

      {auto && (
        <div data-bucket-rule="" className="mt-3 max-w-[70ch] space-y-1 text-sm">
          {isOwner && ruleParams !== null ? (
            <SavedFiltersLine params={ruleParams} />
          ) : (
            <p className="text-ink">{bucket.mine ? AUTO_WORDS.fillsItself : fromOwnerFiltersWords(bucket.owner_name)}</p>
          )}
          {nobodyBecause === null && <MatchLine data={data} shown={rows.length} />}
        </div>
      )}

      <div className="mt-6 grid gap-6 lg:grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)] lg:items-start">
        <div className="min-w-0 space-y-4">
          {isOwner && <SharePanel bucketId={id} shares={data.shares ?? []} onChanged={read} />}

          <section aria-label="Candidates in this bucket">
            <h2 className="mb-2 text-section text-ink">Candidates</h2>
            {notice && (
              <p role="status" className="mb-2 text-label text-ink-secondary">
                {notice}
              </p>
            )}
            {rows.length === 0 && auto ? (
              <div data-bucket-nobody="">
                <EmptyPanel
                  title={nobodyBecause ?? AUTO_WORDS.nobody}
                  hint={nobodyBecause !== null && isOwner && !data.paused ? AUTO_WORDS.ownerChange : undefined}
                />
              </div>
            ) : rows.length === 0 ? (
              <EmptyPanel
                title="No candidates in this bucket yet"
                hint={isOwner ? 'Tick people on the Candidates page and choose Add to bucket.' : undefined}
              />
            ) : (
              <ul className="space-y-2">
                {rows.map((row) => (
                  <Row
                    key={row.candidate_id}
                    row={row}
                    selected={chatTarget?.id === row.candidate_id}
                    onSelect={() => openChat(row.candidate_id)}
                    bucketId={id}
                    owner={isOwner}
                    others={others}
                    onMove={(candidateId, to) => void move(candidateId, to)}
                    onRemove={(candidateId) => void remove(candidateId)}
                    handsOff={auto}
                  />
                ))}
              </ul>
            )}
          </section>
        </div>

        <aside ref={chatRef} tabIndex={-1} aria-label="Chat" className="scroll-mt-16 outline-none min-w-0 rounded-card border border-line-strong bg-surface p-4 lg:sticky lg:top-4">
          {chatTarget ? (
            <BucketChat
              key={`${id}:${chatTarget.id}`}
              bucketId={id}
              candidateId={chatTarget.id}
              candidateName={chatTarget.name}
              onPosted={() => void read()}
              onBucketGone={() => setMissing(true)}
            />
          ) : (
            <p className="text-sm text-ink-secondary">Pick a candidate to see marks and comments.</p>
          )}
        </aside>
      </div>

      <BucketFormDialog
        open={editing}
        onClose={() => setEditing(false)}
        title="Rename or recolour"
        idPrefix="bucket-edit"
        submitLabel="Save"
        initialName={bucket.name}
        initialColour={bucket.colour}
        returnFocusRef={editRef}
        onSubmit={rename}
      />
      <Dialog
        open={deleting}
        onClose={() => setDeleting(false)}
        title={`Delete ${bucket.name}?`}
        description="Everyone it is shared with loses access, and the marks and comments in it can no longer be opened by anyone. The candidates themselves are not changed."
        idPrefix="bucket-delete"
        returnFocusRef={deleteRef}
        busy={deleteBusy}
      >
        {deleteError && (
          <InlineNotice tone="danger" role="alert" className="mb-3">
            {deleteError}
          </InlineNotice>
        )}
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={() => setDeleting(false)} disabled={deleteBusy}>
            Keep it
          </Button>
          <Button variant="danger" loading={deleteBusy} onClick={() => void destroy()}>
            Delete bucket
          </Button>
        </div>
      </Dialog>
    </div>
  );
}

/* ── The list ──────────────────────────────────────────────────────── */

/** `/buckets`: a shared viewer's "Shared with you" (in the bare shell), and staff's own list. */
export function BucketsListPage() {
  const shared = useIsSharedViewer();
  const { state, buckets } = useBuckets();
  const visible = shared ? buckets.filter((b) => !b.mine) : buckets;

  if (state === 'loading') return <LoadingPanel label="Loading buckets…" />;

  // An older API, a refusal or nothing shared: today's shared-only message, in place.
  if (shared && (state === 'off' || visible.length === 0)) {
    return (
      <div data-shared-empty="">
        <h1 className="text-title text-ink">Shared candidate links only</h1>
        <p className="mt-1.5 max-w-[70ch] text-sm leading-5 text-ink-secondary">{SHARED_ONLY_LINE}</p>
      </div>
    );
  }
  if (state === 'off') {
    return <EmptyPanel title="Buckets are not available yet" hint="This HIKU server does not have them." />;
  }

  const sections: Array<{ title: string; items: Bucket[] }> = shared
    ? [{ title: 'Shared with you', items: visible }]
    : [
        { title: 'My buckets', items: visible.filter((b) => b.mine) },
        { title: 'Shared with you', items: visible.filter((b) => !b.mine) },
      ];

  return (
    <div data-buckets-list="">
      <PageHeader
        title={shared ? 'Shared with you' : 'Buckets'}
        description={shared ? 'Candidates your colleagues picked for you to review.' : 'Hand-picked sets of candidates, for you and for sharing with colleagues.'}
      />
      <div className="mt-6 space-y-6">
        {sections.map(
          (section) =>
            (shared || section.items.length > 0 || section.title === 'My buckets') && (
              <section key={section.title} aria-label={section.title}>
                {!shared && <h2 className="mb-2 text-section text-ink">{section.title}</h2>}
                {section.items.length === 0 ? (
                  <p className="text-sm text-ink-secondary">
                    No buckets yet. Tick candidates on the Candidates page and choose Add to bucket.
                  </p>
                ) : (
                  <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                    {section.items.map((b) => (
                      <li key={b.id}>
                        <BucketCard bucket={b} />
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            ),
        )}
      </div>
    </div>
  );
}

function BucketCard({ bucket }: { bucket: Bucket }) {
  return (
    <Link
      to={`/buckets/${bucket.id}`}
      data-bucket-card=""
      className="flex h-full flex-col gap-1.5 rounded-card border border-line-strong bg-surface p-4 transition-colors duration-hover hover:bg-surface-secondary focus:outline-none focus-visible:ring-2 focus-visible:ring-ink focus-visible:ring-offset-2 focus-visible:ring-offset-surface"
    >
      <span className="flex items-start gap-2 text-sm font-semibold text-ink">
        <span className="mt-1">
          <BucketDot colour={bucket.colour} />
        </span>
        <span className="min-w-0 [overflow-wrap:anywhere]">{bucket.name}</span>
        {!bucket.mine && bucket.is_new && (
          <span className="ml-auto shrink-0 rounded-chip bg-ink px-1.5 py-px text-meta font-medium text-surface">New</span>
        )}
      </span>
      {fillsItself(bucket) || bucket.size === null ? (
        <>
          <span className="text-label text-ink-secondary">
            {bucket.mine ? 'Yours' : `From ${bucket.owner_name}`} · {AUTO_WORDS.fillsItself}
          </span>
          <span className="text-label text-ink-secondary">Reviewed {bucket.marked.toLocaleString()}</span>
        </>
      ) : (
        <>
          <span className="text-label text-ink-secondary">
            {bucket.mine ? 'Yours' : `From ${bucket.owner_name}`} · {bucket.size.toLocaleString()} {bucket.size === 1 ? 'candidate' : 'candidates'}
          </span>
          <span className="text-label text-ink-secondary">
            Reviewed {bucket.marked.toLocaleString()} of {bucket.size.toLocaleString()}
          </span>
        </>
      )}
    </Link>
  );
}

/* ── A bucket that fills itself ────────────────────────────────────── */

/** The owner's saved filters, in the Candidates page's own words (job, role and question names read here). */
function SavedFiltersLine({ params }: { params: string }) {
  const jobsBody = useAshbyJobsQuery().data;
  const roles = useRolesQuery().data;
  const words = useMemo(() => {
    const jobs = jobsBody != null && Array.isArray(jobsBody.jobs) ? jobsBody.jobs : [];
    const roleList = Array.isArray(roles) ? roles : [];
    const options = jobFilterOptions(jobs, roleList);
    const jobId = new URLSearchParams(params).get('job');
    const job = jobId ? jobs.find((j) => j.id === jobId) : undefined;
    return savedFilterWords(params, {
      jobLabel: (id) => options.find((o) => o.id === id)?.label,
      roleTitle: (id) => roleList.find((r) => r.id === id)?.title,
      rubricName: (key) => job?.rubric_metrics?.find((m) => m.key === key)?.name,
    });
  }, [params, jobsBody, roles]);
  return (
    <p className="[overflow-wrap:anywhere] text-ink">
      <span className="font-medium">{AUTO_WORDS.fillsItself}:</span> {words.length > 0 ? filterWordsLine(words) : 'its saved filters'}
    </p>
  );
}

/** How many match now, how many are shown, and when it was worked out. */
function MatchLine({ data, shown }: { data: BucketOpenResponse; shown: number }) {
  const total = typeof data.total === 'number' ? data.total : null;
  const count = data.total_capped ? '50,000 or more' : total !== null ? total.toLocaleString() : null;
  const checked = data.facts_as_of ? bucketTime(data.facts_as_of) : '';
  const parts: string[] = [];
  if (count !== null && total !== null && (total > shown || data.total_capped)) parts.push(`Showing the first ${shown.toLocaleString()} of ${count}`);
  else if (count !== null && total !== null && total > 0) parts.push(`${count} ${total === 1 ? 'candidate matches' : 'candidates match'} now`);
  if (checked) parts.push(`Checked ${checked}`);
  if (parts.length === 0) return null;
  return (
    <p data-bucket-matches="" className="text-ink-secondary">
      {parts.join(' · ')}
    </p>
  );
}
