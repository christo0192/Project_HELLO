/**
 * Candidate buckets: the API's shapes (DESIGN.md, the binding contract).
 * Plain data only: no phone, no email and no candidate free text is in any bucket answer
 * (the owner's own colleague emails appear only in `Share`, to the owner).
 */

export type BucketColour = 'terracotta' | 'blue' | 'green' | 'olive' | 'violet' | 'grey';
export type BucketMark = 'yes' | 'no' | 'maybe';
/**
 * `picked`: people put in by hand. `auto` (0228): whoever matches the owner's saved filters when it is read.
 * Another value from a newer API is drawn like a picked bucket but never offered for adding or moving.
 */
export type BucketKind = 'picked' | 'auto' | (string & {});

export interface Bucket {
  id: string;
  name: string;
  colour: BucketColour;
  kind: BucketKind;
  owner_name: string;
  mine: boolean;
  /** How many people are in it; null for a bucket that fills itself (never counted in lists). */
  size: number | null;
  /** Candidates with at least one mark. */
  marked: number;
  messages: number;
  last_message_at: string | null;
  /** Owner only, else null. */
  shared_with: number | null;
  /** Recipient only: not opened yet. */
  is_new: boolean;
  /** Recipient only. */
  shared_at: string | null;
}

export interface BucketShare {
  id: string;
  email: string;
  shared_at: string;
  opened: boolean;
}

export interface BucketRowMark {
  author_name: string;
  mark: BucketMark;
  at: string;
}

export interface BucketRow {
  candidate_id: string;
  name: string | null;
  role_title: string | null;
  experience_years: number | null;
  recommendation: string | null;
  score: number | null;
  status: string | null;
  group: string | null;
  group_sub: string | null;
  lead_lane: 'cold' | 'warm' | null;
  /** Null in a bucket that fills itself (nobody was added). */
  added_at: string | null;
  created_at: string;
  pending: boolean;
  can_open: boolean;
  marks: BucketRowMark[];
  message_count: number;
}

export interface BucketMessage {
  id: string;
  author_name: string;
  mine: boolean;
  mark: BucketMark | null;
  body: string | null;
  created_at: string;
}

export interface BucketListResponse {
  buckets: Bucket[];
  /** True only when the database has buckets that fill themselves (0228); absent on an older API. */
  auto?: boolean;
}

/** Why a bucket that fills itself lists nobody: its job closed, a scorecard question went, or a filter went. */
export type BucketStale = 'job' | 'metric' | 'filter';

export interface BucketOpenResponse {
  bucket: Bucket;
  rows: BucketRow[];
  /** Owner only. */
  shares: BucketShare[] | null;
  /** A bucket that fills itself: how many match now (at most 50,000); null for a picked bucket. */
  total?: number | null;
  /** True when 50,000 or more match (`total` then says 50000). */
  total_capped?: boolean | null;
  /** The owner has no access now, so nobody is listed. */
  paused?: boolean;
  stale?: BucketStale | null;
  /** When the people were worked out; null when paused or stale. */
  facts_as_of?: string | null;
  /** The saved filters as a Candidates page address. Owner only; null for colleagues and picked buckets. */
  rule_params?: string | null;
}

export interface BucketCreateResponse {
  bucket: Bucket;
  added: number;
  skipped: number;
}

export interface BucketMembersResponse {
  added: number;
  removed: number;
  skipped: number;
  size: number;
}

export interface BucketForCandidate {
  mine: Array<{ id: string; name: string; colour: BucketColour; in: boolean }>;
  visible: Array<{ id: string; name: string; colour: BucketColour; owner_name: string; mine: boolean; messages: number }>;
}

export interface BucketThreadResponse {
  messages: BucketMessage[];
  can_post: boolean;
  /** A bucket that fills itself: false when this person no longer matches its filters. */
  matches?: boolean;
}

export interface BucketNotificationItem {
  key: string;
  kind: 'shared' | 'message';
  bucket_id: string;
  bucket_name: string;
  candidate_id: string | null;
  candidate_name: string | null;
  actor_name: string;
  count: number;
  unread: boolean;
  created_at: string;
}

export interface BucketNotificationsResponse {
  unread: number;
  items: BucketNotificationItem[];
}
