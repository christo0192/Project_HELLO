/**
 * "Add to bucket": the one menu, in two places.
 *
 *  - `AddToBucketBulk`, in the Candidates list's selection bar: add the selected people to one of my
 *    buckets, or make a new bucket of them.
 *  - `AddToBucketOne`, in a candidate's own header: my buckets with a tick where this person already is
 *    (choose one to add or remove), and "New bucket".
 *
 * Both use the shared design menu (keyboard, Escape, focus return) and the one name-and-colour dialog.
 * Nothing is drawn on an API without buckets. A refusal is said in words next to the button.
 *
 * Only picked buckets are offered (0228): a bucket that fills itself takes nobody by hand. If the list was read
 * before one became that (422 `auto_bucket`), the refusal is said and the list is read again.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../../api';
import { OverflowMenu } from '../design/OverflowMenu';
import type { OverflowMenuItem } from '../design/OverflowMenu';
import { BucketFormDialog } from './BucketFormDialog';
import { bucketErrorWords, isPickedBucket, refreshBuckets, useBuckets } from '../../lib/buckets';
import { markCandidateListsStale } from '../../lib/query/candidates';
import { useAppQueryClient, useQueryPrefix } from '../../lib/query/scope';
import { useAuthUserId } from '../../lib/auth';
import type { BucketColour, BucketForCandidate } from '../../lib/buckets-types';

const NEW_KEY = 'new';

/** A bucket that fills itself refused a hand edit: the list held is out of date. */
function isAutoRefusal(error: unknown): boolean {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  return code === 'auto_bucket' || message === 'auto_bucket';
}

function plural(n: number, one: string, many: string): string {
  return `${n.toLocaleString()} ${n === 1 ? one : many}`;
}

/**
 * What a bulk add says: how many went in, and, when some did not, that they were left out. People already
 * in the bucket count neither as added nor as left out, so an add of only those says they are there.
 */
function addedLine(added: number, skipped: number, bucket: string): string {
  if (added === 0 && skipped === 0) return `Nothing to add: they are already in ${bucket}.`;
  const base = `Added ${plural(added, 'candidate', 'candidates')} to ${bucket}.`;
  return skipped > 0 ? `${base} ${plural(skipped, 'was', 'were')} left out (not found, or not yours to add).` : base;
}

export interface BulkMessage {
  text: string;
  tone: 'ok' | 'error';
  openId?: string;
  openName?: string;
}

export interface AddToBucketBulkProps {
  candidateIds: string[];
  /** Called after a change that took the selection into a bucket. */
  onAdded: () => void;
  /** What happened, said by the bar (it outlives the selection, which an add clears). */
  onMessage: (message: BulkMessage | null) => void;
  /** A bucket left out of the menu: the one the list is filtered by (its people are already in it). */
  excludeId?: string | null;
}

export function AddToBucketBulk({ candidateIds, onAdded, onMessage, excludeId = null }: AddToBucketBulkProps) {
  const { state, buckets } = useBuckets();
  const owner = useAuthUserId();
  const [dialog, setDialog] = useState(false);
  const setMessage = onMessage;
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const mine = buckets.filter((b) => b.mine && isPickedBucket(b) && b.id.toLowerCase() !== excludeId);
  // A list filtered by a bucket shows other people after any change to its members.
  const { client } = useAppQueryClient();
  const prefix = useQueryPrefix();

  const addTo = useCallback(
    async (id: string, name: string) => {
      setMessage(null);
      try {
        const done = await api.editBucketMembers(id, { add: candidateIds });
        markCandidateListsStale(client, prefix);
        setMessage({ text: addedLine(done.added, done.skipped, name), tone: 'ok', openId: id, openName: name });
        void refreshBuckets(owner);
        onAdded();
      } catch (error) {
        if (isAutoRefusal(error)) void refreshBuckets(owner);
        setMessage({ text: bucketErrorWords(error, 'These candidates were not added. Try again.'), tone: 'error' });
      }
    },
    [candidateIds, client, onAdded, owner, prefix, setMessage],
  );

  if (state !== 'ready') return null;

  const items: OverflowMenuItem[] = [
    ...mine.map((b) => ({
      key: b.id,
      label: b.name,
      onSelect: () => void addTo(b.id, b.name),
    })),
    { key: NEW_KEY, label: 'New bucket…', haspopup: 'dialog' as const, onSelect: () => setDialog(true) },
  ];

  async function create(name: string, colour: BucketColour) {
    const made = await api.createBucket({ name, colour, candidate_ids: candidateIds });
    markCandidateListsStale(client, prefix);
    setDialog(false);
    setMessage({ text: addedLine(made.added, made.skipped, made.bucket.name), tone: 'ok', openId: made.bucket.id, openName: made.bucket.name });
    void refreshBuckets(owner);
    onAdded();
  }

  return (
    <>
      <OverflowMenu
        ref={triggerRef}
        label="Add to bucket"
        triggerText="Add to bucket"
        items={items}
      />
      <BucketFormDialog
        open={dialog}
        onClose={() => setDialog(false)}
        title="New bucket"
        description={`${plural(candidateIds.length, 'candidate goes', 'candidates go')} into it.`}
        idPrefix="bucket-new-bulk"
        submitLabel="Create bucket"
        returnFocusRef={triggerRef}
        onSubmit={create}
      />
    </>
  );
}

export interface AddToBucketOneProps {
  candidateId: string;
  /** Called after any change, so the labels and chats beside it read again. */
  onChanged?: () => void;
}

export function AddToBucketOne({ candidateId, onChanged }: AddToBucketOneProps) {
  const { state, buckets } = useBuckets();
  const owner = useAuthUserId();
  const [mine, setMine] = useState<BucketForCandidate['mine'] | null>(null);
  const [dialog, setDialog] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const { client } = useAppQueryClient();
  const prefix = useQueryPrefix();

  const load = useCallback(async () => {
    try {
      const answer = await api.getBucketsForCandidate(candidateId);
      setMine(Array.isArray(answer.mine) ? answer.mine : []);
    } catch {
      setMine(null);
    }
  }, [candidateId]);

  useEffect(() => {
    if (state === 'ready') void load();
  }, [state, load]);

  if (state !== 'ready' || mine === null) return null;

  async function toggle(id: string, inBucket: boolean) {
    setError(null);
    try {
      await api.editBucketMembers(id, inBucket ? { remove: [candidateId] } : { add: [candidateId] });
      markCandidateListsStale(client, prefix);
      await load();
      void refreshBuckets(owner);
      onChanged?.();
    } catch (e) {
      if (isAutoRefusal(e)) {
        void refreshBuckets(owner);
        void load();
      }
      setError(bucketErrorWords(e, 'The bucket was not changed. Try again.'));
    }
  }

  async function create(name: string, colour: BucketColour) {
    await api.createBucket({ name, colour, candidate_ids: [candidateId] });
    markCandidateListsStale(client, prefix);
    setDialog(false);
    await load();
    void refreshBuckets(owner);
    onChanged?.();
  }

  // The API lists picked buckets only; one the list held says is not picked is left out too.
  const notPicked = new Set(buckets.filter((b) => !isPickedBucket(b)).map((b) => b.id.toLowerCase()));
  const items: OverflowMenuItem[] = [
    ...mine.filter((b) => !notPicked.has(b.id.toLowerCase())).map((b) => ({
      key: b.id,
      label: b.name,
      checked: b.in,
      onSelect: () => void toggle(b.id, b.in),
    })),
    { key: NEW_KEY, label: 'New bucket…', haspopup: 'dialog' as const, onSelect: () => setDialog(true) },
  ];

  return (
    <>
      <OverflowMenu ref={triggerRef} label="Add to bucket" triggerText="Add to bucket" items={items} align="start" />
      {error && (
        <span role="alert" className="text-label text-error-text">
          {error}
        </span>
      )}
      <BucketFormDialog
        open={dialog}
        onClose={() => setDialog(false)}
        title="New bucket"
        description="This candidate goes into it."
        idPrefix="bucket-new-one"
        submitLabel="Create bucket"
        returnFocusRef={triggerRef}
        onSubmit={create}
      />
    </>
  );
}
