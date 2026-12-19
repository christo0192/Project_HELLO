/**
 * return-to.ts — the exact-path allowlist for post-login return navigation.
 *
 * Open-redirect posture (deliberate):
 *   - The return-to value travels ONLY in React Router location state. There is
 *     no `?next=` query parameter, so nothing an attacker can craft into a link
 *     to /login is ever honoured.
 *   - The allowlist matches EXACT paths, not prefixes: only the candidate-scoped
 *     Ashby review route, the candidate page and the R1 review (M039, the two
 *     shared links), each addressed by a well-formed UUID. The two shared links
 *     may carry exactly ONE query value, `tab`, and only one of that page's own
 *     tab keys (`?tab=phone`); nothing else from a query string survives.
 *     Absolute URLs, protocol-relative `//host` values, any other query string,
 *     a fragment, backslashes and anything else fail closed to null and the
 *     caller falls back to its normal landing route.
 */

/** Canonical route pattern for the candidate-scoped Ashby review page. */
export const ASHBY_REVIEW_ROUTE = '/ashby/review/:applicationLinkId';

const UUID = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';

/**
 * M039: the two links a candidate's scorecards are shared by, exactly: the
 * candidate page and the R1 review of one of their rounds (and a shared bucket, below). A shared viewer
 * (lib/auth `principal`) is shown the shared scorecard page on these two and
 * nowhere else (components/ProtectedRoute.tsx), and both survive the sign-in
 * round trip. Capture group 1 is the id.
 */
export const SHARED_CANDIDATE_LINK = new RegExp(`^/candidates/(${UUID})$`);
export const SHARED_INTERVIEW_LINK = new RegExp(`^/interviews/(${UUID})$`);
/** Candidate buckets: a bucket shared with a colleague's email is opened at `/buckets/<uuid>`. */
export const SHARED_BUCKET_LINK = new RegExp(`^/buckets/(${UUID})$`);

/** Which shared scorecard link a path is, exactly, or null for anything else. */
export interface SharedLinkTarget {
  kind: 'candidate' | 'interview_round' | 'bucket';
  id: string;
}

export function sharedLinkTarget(path: unknown): SharedLinkTarget | null {
  if (typeof path !== 'string') return null;
  const candidate = SHARED_CANDIDATE_LINK.exec(path);
  if (candidate) return { kind: 'candidate', id: candidate[1] };
  const round = SHARED_INTERVIEW_LINK.exec(path);
  if (round) return { kind: 'interview_round', id: round[1] };
  const bucket = SHARED_BUCKET_LINK.exec(path);
  if (bucket) return { kind: 'bucket', id: bucket[1] };
  return null;
}

/**
 * M039: the tab keys a shared link keeps across sign-in, a closed vocabulary per
 * page: the candidate page's tabs (lib/candidate-tabs.ts) and the R1 review's
 * (lib/r1-review.ts `R1_REVIEW_TABS`). The review's `attempt` and `t` are not
 * kept: they are open-ended numbers.
 */
const CANDIDATE_TABS = '(?:phone|r1|profile)';
const REVIEW_TABS = '(?:overview|briefing|resume|recording)';

/** Exact allowlist — extend this array (never loosen it to a prefix test). */
const ALLOWED_RETURN_TO: readonly RegExp[] = [
  new RegExp(`^/ashby/review/${UUID}$`),
  SHARED_CANDIDATE_LINK,
  SHARED_INTERVIEW_LINK,
  SHARED_BUCKET_LINK,
  new RegExp(`^/candidates/${UUID}[?]tab=${CANDIDATE_TABS}$`),
  new RegExp(`^/interviews/${UUID}[?]tab=${REVIEW_TABS}$`),
];

/**
 * The return-to for the address a signed-out visitor asked for, or null. One
 * trailing slash on a shared link is dropped (`/candidates/<uuid>/` is the same
 * link); a shared link keeps its `tab` query value when it is one of that page's
 * tab keys, and nothing else from the query. Everything else is `sanitizeReturnTo`
 * of the path alone, as before. The result always passes `sanitizeReturnTo`.
 */
export function returnToFor(pathname: string, search: string = ''): string | null {
  const trimmed = pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname;
  if (!sharedLinkTarget(trimmed)) return sanitizeReturnTo(pathname);
  const tab = new URLSearchParams(search).get('tab');
  // Rebuilt from the one value, then held to the same exact allowlist: nothing else rides along.
  return (tab === null ? null : sanitizeReturnTo(`${trimmed}?tab=${tab}`)) ?? sanitizeReturnTo(trimmed);
}

/** Build the scoped review path for an opaque application link id. */
export function ashbyReviewPath(applicationLinkId: string): string {
  return `/ashby/review/${encodeURIComponent(applicationLinkId)}`;
}

/**
 * Return `value` when it is an allowlisted in-app path, otherwise null.
 * Never returns anything that could navigate off-origin.
 */
export function sanitizeReturnTo(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  return ALLOWED_RETURN_TO.some((re) => re.test(value)) ? value : null;
}

/*
 * ── Surviving a full-page SSO redirect ──────────────────────────────────────
 * React Router location state does not survive the navigation to the identity
 * provider and back, so the (already sanitized) destination is parked in
 * sessionStorage for the duration of that round trip.
 *
 * Trust posture is unchanged: `sanitizeReturnTo` is applied on BOTH the write
 * and the read, so storage is not a trust boundary — a tampered value simply
 * fails the exact-path allowlist and the caller lands on its normal route. The
 * entry is single-use (deleted on read), same-tab only (sessionStorage), and
 * expires.
 *
 * There are TWO landing paths, and the entry must die on either:
 *   - the FALLBACK path (Supabase returns to the site URL) runs through
 *     `PostAuthLanding`, which consumes and deletes it;
 *   - the PROVIDER-HONOURED path (the deep link is a registered redirect URL)
 *     lands straight on the review page, so `PostAuthLanding` never runs — the
 *     page itself calls `clearReturnTo` on mount. Without that the entry
 *     survived its full TTL and re-routed a later visit to `/` in the same tab.
 */

const RETURN_TO_KEY = 'ashby.returnTo';

/** How long a parked return-to stays valid — one sign-in round trip. */
const RETURN_TO_TTL_MS = 10 * 60 * 1000;

/** How long a successful consume is replayed (StrictMode double-mount only). */
const CONSUME_REPLAY_MS = 5000;

let lastConsumed: { value: string; at: number } | null = null;

/** Park an allowlisted return-to across a full-page redirect. No-op otherwise. */
export function rememberReturnTo(value: unknown, now: number = Date.now()): void {
  const safe = sanitizeReturnTo(value);
  try {
    if (!safe) {
      window.sessionStorage.removeItem(RETURN_TO_KEY);
      return;
    }
    window.sessionStorage.setItem(RETURN_TO_KEY, JSON.stringify({ p: safe, t: now }));
  } catch {
    /* storage unavailable (private mode, disabled) — deep link degrades to the
       normal landing route, never to an error. */
  }
}

/**
 * Drop a parked return-to because the destination has been REACHED — the scoped
 * review page mounted, so no landing route should ever replay this value again.
 *
 * Also drops the StrictMode replay memo: the memo exists only to survive the
 * double-mount of the landing route, and by the time the destination page is
 * mounted the landing route is gone. Idempotent, and safe when storage is
 * unavailable.
 */
export function clearReturnTo(): void {
  lastConsumed = null;
  try {
    window.sessionStorage.removeItem(RETURN_TO_KEY);
  } catch {
    /* storage unavailable — nothing was parked, so nothing to clear. */
  }
}

/**
 * Read, delete and re-validate a parked return-to. Returns null unless the
 * stored value is a fresh, allowlisted in-app path.
 */
export function consumeReturnTo(now: number = Date.now()): string | null {
  // React StrictMode mounts the landing route twice in development, and the
  // read deletes the entry — so a successful consume is replayed for a few
  // seconds instead of collapsing to null on the second mount. The window is
  // deliberately tiny so a later navigation in the same page load is never
  // re-routed by an old link.
  if (lastConsumed && now - lastConsumed.at <= CONSUME_REPLAY_MS && now >= lastConsumed.at) {
    return lastConsumed.value;
  }
  lastConsumed = null;
  let raw: string | null = null;
  try {
    raw = window.sessionStorage.getItem(RETURN_TO_KEY);
    window.sessionStorage.removeItem(RETURN_TO_KEY);
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { p?: unknown; t?: unknown };
    const stamped = typeof parsed?.t === 'number' ? parsed.t : 0;
    if (!Number.isFinite(stamped) || now - stamped > RETURN_TO_TTL_MS || now < stamped) return null;
    const value = sanitizeReturnTo(parsed?.p);
    if (value) lastConsumed = { value, at: now };
    return value;
  } catch {
    return null;
  }
}

/** Test-only: drop the short replay memo so each case starts clean. */
export function resetReturnToReplay(): void {
  lastConsumed = null;
}
