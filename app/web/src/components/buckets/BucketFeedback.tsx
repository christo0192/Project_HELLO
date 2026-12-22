/**
 * "Bucket feedback" on a candidate's own page: which buckets hold this person (labels, each a link to the
 * bucket) and the chat for the bucket picked. Staff see every bucket they can access that holds the
 * candidate. A shared viewer sees the chat only when they arrived from a bucket (router state), and only
 * for that bucket. Nothing is drawn on an API without buckets, or when the person is in no bucket.
 *
 * A bucket that fills itself (0228) is listed here only when it holds messages for this person (the API says
 * so); it reads "Fills itself" beside its name and opens its chat like any other.
 */

import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../../api';
import { SegmentedControl } from '../design/SegmentedControl';
import { BucketChat } from './BucketChat';
import { AUTO_WORDS, bucketColourCss, fillsItself, useBuckets } from '../../lib/buckets';
import type { BucketForCandidate } from '../../lib/buckets-types';

export interface BucketFeedbackProps {
  candidateId: string;
  candidateName: string;
  /** A shared viewer: the bucket they came from, or null. */
  fromBucket?: string | null;
  shared?: boolean;
  /** Changes when the menu above added or removed this person, so the labels read again. */
  refreshKey?: number;
}

/** The colour dot, the name and "from <owner>" when it is not mine; a long name is cut, never wrapped past the row. */
function BucketName({ bucket, auto = false }: { bucket: BucketForCandidate['visible'][number]; auto?: boolean }) {
  return (
    <span className="inline-flex min-w-0 max-w-[16rem] items-center gap-1.5" title={bucket.name}>
      <span aria-hidden="true" className="h-2.5 w-2.5 shrink-0 rounded-full ring-1 ring-surface" style={{ background: bucketColourCss(bucket.colour) }} />
      <span className="min-w-0 truncate font-medium">{bucket.name}</span>
      {!bucket.mine && (
        <span className="shrink-0 font-normal text-ink-secondary [button[aria-pressed=true]_&]:text-surface">from {bucket.owner_name}</span>
      )}
      {auto && (
        <span data-bucket-fills-itself="" className="shrink-0 font-normal text-ink-secondary [button[aria-pressed=true]_&]:text-surface">
          · {AUTO_WORDS.fillsItself}
        </span>
      )}
    </span>
  );
}

export function BucketFeedback({ shared = false, fromBucket = null, ...rest }: BucketFeedbackProps) {
  if (!shared) return <StaffFeedback {...rest} />;
  // A shared viewer reads the one chat they came for, and no list of buckets.
  if (!fromBucket) return null;
  return (
    <section aria-label="Bucket feedback" data-bucket-feedback="" className="mt-6 rounded-card border border-line-strong bg-surface p-4">
      <h2 className="mb-2 text-section text-ink">Bucket feedback</h2>
      <BucketChat bucketId={fromBucket} candidateId={rest.candidateId} candidateName={rest.candidateName} />
    </section>
  );
}

function StaffFeedback({ candidateId, candidateName, refreshKey = 0 }: Omit<BucketFeedbackProps, 'shared' | 'fromBucket'>) {
  const { state, buckets } = useBuckets();
  const [visible, setVisible] = useState<BucketForCandidate['visible'] | null>(null);
  const [picked, setPicked] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const answer = await api.getBucketsForCandidate(candidateId);
      setVisible(Array.isArray(answer.visible) ? answer.visible : []);
    } catch {
      setVisible(null);
    }
  }, [candidateId]);

  useEffect(() => {
    if (state === 'ready') void load();
  }, [state, load, refreshKey]);

  if (state !== 'ready' || visible === null || visible.length === 0) return null;
  const current = visible.find((b) => b.id === picked) ?? visible[0];
  // The answer here carries no kind: the person's own list says which buckets fill themselves.
  const auto = new Set(buckets.filter((b) => fillsItself(b)).map((b) => b.id.toLowerCase()));

  return (
    <section aria-label="Bucket feedback" data-bucket-feedback="" className="mt-6 rounded-card border border-line-strong bg-surface p-4">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <h2 className="text-section text-ink">Bucket feedback</h2>
        {visible.length > 1 ? (
          <SegmentedControl<string>
            ariaLabel="Show the chat for bucket"
            size="sm"
            value={current.id}
            onChange={setPicked}
            className="min-w-0"
            options={visible.map((b) => ({ value: b.id, label: <BucketName bucket={b} auto={auto.has(b.id.toLowerCase())} />, count: b.messages }))}
          />
        ) : (
          <p className="min-w-0 text-label text-ink">
            <BucketName bucket={current} auto={auto.has(current.id.toLowerCase())} />
          </p>
        )}
        <Link
          to={`/buckets/${current.id}`}
          aria-label={`Open bucket ${current.name}`}
          className="ml-auto shrink-0 text-label text-ink underline decoration-ink-muted underline-offset-2 hover:decoration-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-ink"
        >
          Open bucket
        </Link>
      </div>
      <BucketChat
        key={current.id}
        bucketId={current.id}
        candidateId={candidateId}
        candidateName={candidateName}
        bucketName={current.name}
        compact
        className="mt-2"
      />
    </section>
  );
}
