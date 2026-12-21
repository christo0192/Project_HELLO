/**
 * Candidate buckets: the API's shapes (DESIGN.md, the binding contract).
 * Plain data only: no phone, no email and no candidate free text is in any bucket answer
 * (the owner's own colleague emails appear only in `Share`, to the owner).
 */

export type BucketColour = 'terracotta' | 'blue' | 'green' | 'olive' | 'violet' | 'grey';
export type BucketMark = 'yes' | 'no' | 'maybe';

export interface Bucket {
  id: string;
  name: string;
  colour: BucketColour;
  kind: 'picked' | 'auto';
  owner_name: string;
  mine: boolean;
  size: number;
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
  added_at: string;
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
}

export interface BucketOpenResponse {
  bucket: Bucket;
  rows: BucketRow[];
  /** Owner only. */
  shares: BucketShare[] | null;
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
