/**
 * return-to allowlist — open-redirect posture.
 *
 * The allowlist is EXACT: only `/ashby/review/<uuid>` and (M039) the two shared
 * links `/candidates/<uuid>` and `/interviews/<uuid>`, which may carry one `tab`
 * value from the page's own keys. Everything else — other app paths, prefix
 * look-alikes, absolute URLs, protocol-relative hosts, any other query or a
 * fragment — fails closed to null.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import {
  sanitizeReturnTo,
  ashbyReviewPath,
  rememberReturnTo,
  consumeReturnTo,
  clearReturnTo,
  resetReturnToReplay,
  sharedLinkTarget,
  returnToFor,
} from './return-to';

const UUID = '11111111-1111-4111-8111-111111111111';

describe('sanitizeReturnTo', () => {
  it('accepts exactly the scoped review path', () => {
    expect(sanitizeReturnTo(`/ashby/review/${UUID}`)).toBe(`/ashby/review/${UUID}`);
    expect(sanitizeReturnTo(ashbyReviewPath(UUID))).toBe(`/ashby/review/${UUID}`);
  });

  it.each([
    'https://evil.example/ashby/review/' + UUID,
    '//evil.example/ashby/review/' + UUID,
    'http://localhost:5173/ashby/review/' + UUID,
    `/ashby/review/${UUID}?next=https://evil.example`,
    `/ashby/review/${UUID}#token`,
    `/ashby/review/${UUID}/extra`,
    `/ashby/review/${UUID}@evil.example`,
    '/ashby/review/not-a-uuid',
    '/ashby/review/',
    '/candidates',
    '/mission-control',
    '\\\\evil.example',
    'javascript:alert(1)',
    '',
  ])('rejects %s', (value) => {
    expect(sanitizeReturnTo(value)).toBeNull();
  });

  it('rejects non-string values', () => {
    for (const v of [null, undefined, 42, {}, [`/ashby/review/${UUID}`]]) {
      expect(sanitizeReturnTo(v)).toBeNull();
    }
  });
});

/**
 * M039: the two shared scorecard links are exact return-to paths too, the
 * candidate page and the R1 review, each by a well-formed UUID and nothing else.
 */
describe('sanitizeReturnTo: the two shared scorecard links', () => {
  it.each([`/candidates/${UUID}`, `/interviews/${UUID}`, `/candidates/${UUID.toUpperCase()}`])(
    'accepts %s',
    (value) => {
      expect(sanitizeReturnTo(value)).toBe(value);
    },
  );

  it.each([
    `/candidates/${UUID}?tab=review`,
    `/candidates/${UUID}?tab=phone&x=1`,
    `/candidates/${UUID}?x=1&tab=phone`,
    `/candidates/${UUID}?tab=phone#r1`,
    `/candidates/${UUID}?tab=phone/`,
    `/candidates/${UUID}?tab=`,
    `/candidates/${UUID}?tab=recording`,
    `/candidates/${UUID}/?tab=phone`,
    `/candidates/${UUID}tab=phone`,
    `/candidates/${UUID}?Tab=phone`,
    `/candidates/${UUID}?tab=PHONE`,
    `/candidates/${UUID}#r1`,
    `/candidates/${UUID}/`,
    `/candidates/${UUID}/extra`,
    `//evil.example/candidates/${UUID}`,
    `https://evil.example/candidates/${UUID}`,
    `/candidates/${UUID.replace(/-/g, '%2F')}`,
    `/candidates%2F${UUID}`,
    `/candidates/..%2F${UUID}`,
    '/candidates/not-a-uuid',
    '/candidates/',
    `/candidates/${UUID}x`,
    `/candidates/x${UUID}`,
    `/interviews/${UUID}?tab=phone`,
    `/interviews/${UUID}?tab=recording&attempt=2`,
    `/interviews/${UUID}?attempt=2`,
    `/interviews/${UUID}?t=12`,
    `/ashby/review/${UUID}?tab=phone`,
    `/interviews/${UUID}#t`,
    `/interviews/${UUID}/`,
    `//evil.example/interviews/${UUID}`,
    `/interviews%2F${UUID}`,
    '/interviews/meet-bookings',
    '/interviews/round-1',
    '/interviews',
    `/sessions/${UUID}`,
    `/screening/${UUID}`,
    ` /candidates/${UUID}`,
    `/candidates/${UUID}\n`,
  ])('rejects %j', (value) => {
    expect(sanitizeReturnTo(value)).toBeNull();
  });

  it('round-trips through the sign-in parking, and still refuses a tampered one', () => {
    resetReturnToReplay();
    window.sessionStorage.clear();
    rememberReturnTo(`/interviews/${UUID}`, 1_700_000_000_000);
    expect(consumeReturnTo(1_700_000_001_000)).toBe(`/interviews/${UUID}`);
    resetReturnToReplay();
    rememberReturnTo(`/candidates/${UUID}?tab=phone`, 1_700_000_000_000);
    expect(consumeReturnTo(1_700_000_001_000)).toBe(`/candidates/${UUID}?tab=phone`);
    resetReturnToReplay();
    window.sessionStorage.setItem(
      'ashby.returnTo',
      JSON.stringify({ p: `/candidates/${UUID}?tab=phone&next=//evil.example`, t: 1_700_000_000_000 }),
    );
    expect(consumeReturnTo(1_700_000_001_000)).toBeNull();
  });

  // M039: the owner's link is `/candidates/<uuid>?tab=phone`; the tab is one of the page's own keys.
  it.each([
    `/candidates/${UUID}?tab=phone`,
    `/candidates/${UUID}?tab=r1`,
    `/candidates/${UUID}?tab=profile`,
    `/interviews/${UUID}?tab=overview`,
    `/interviews/${UUID}?tab=briefing`,
    `/interviews/${UUID}?tab=resume`,
    `/interviews/${UUID}?tab=recording`,
  ])('accepts %s, one tab key from the page’s closed list', (value) => {
    expect(sanitizeReturnTo(value)).toBe(value);
  });
});

describe('returnToFor: the address a signed-out visitor asked for', () => {
  it.each([
    [`/candidates/${UUID}`, '', `/candidates/${UUID}`],
    [`/candidates/${UUID}`, '?tab=phone', `/candidates/${UUID}?tab=phone`],
    [`/candidates/${UUID}/`, '?tab=phone', `/candidates/${UUID}?tab=phone`],
    [`/candidates/${UUID}`, '?x=1&tab=r1&y=2', `/candidates/${UUID}?tab=r1`],
    [`/candidates/${UUID}`, '?tab=review', `/candidates/${UUID}`],
    [`/candidates/${UUID}`, '?tab=https://evil.example', `/candidates/${UUID}`],
    [`/candidates/${UUID}`, '?tab=phone%26next%3D%2F%2Fevil', `/candidates/${UUID}`],
    [`/candidates/${UUID}`, '?next=//evil.example', `/candidates/${UUID}`],
    [`/interviews/${UUID}`, '?tab=recording&attempt=2&t=30', `/interviews/${UUID}?tab=recording`],
    [`/interviews/${UUID}/`, '', `/interviews/${UUID}`],
    [`/interviews/${UUID}`, '?tab=phone', `/interviews/${UUID}`],
    [`/ashby/review/${UUID}`, '?tab=phone', `/ashby/review/${UUID}`],
  ])('%s%s parks %s', (pathname, search, parked) => {
    expect(returnToFor(pathname, search)).toBe(parked);
  });

  it.each([
    [`/ashby/review/${UUID}/`, ''],
    [`/candidates/${UUID}//`, '?tab=phone'],
    ['/candidates', '?tab=phone'],
    ['/dashboard', ''],
    [`/sessions/${UUID}`, '?tab=phone'],
  ])('%s%s parks nothing', (pathname, search) => {
    expect(returnToFor(pathname, search)).toBeNull();
  });
});

describe('sharedLinkTarget', () => {
  it('names the link and its id, exactly', () => {
    expect(sharedLinkTarget(`/candidates/${UUID}`)).toEqual({ kind: 'candidate', id: UUID });
    expect(sharedLinkTarget(`/interviews/${UUID}`)).toEqual({ kind: 'interview_round', id: UUID });
  });

  it('names a shared bucket link, exactly', () => {
    expect(sharedLinkTarget(`/buckets/${UUID}`)).toEqual({ kind: 'bucket', id: UUID });
    expect(sanitizeReturnTo(`/buckets/${UUID}`)).toBe(`/buckets/${UUID}`);
  });

  it.each([`/buckets/${UUID}/`, `/buckets/${UUID}?candidate=${UUID}`, '/buckets', '/buckets/not-a-uuid'])(
    'a bucket look-alike %s is no shared link and parks nothing',
    (value) => {
      expect(sharedLinkTarget(value)).toBeNull();
      expect(sanitizeReturnTo(value)).toBeNull();
    },
  );

  it.each([
    `/ashby/review/${UUID}`,
    `/candidates/${UUID}/`,
    `/candidates/${UUID}?tab=phone`,
    '/interviews/meet-bookings',
    '/candidates',
    '/',
    '',
    null,
    undefined,
    42,
  ])('is null for %j', (value) => {
    expect(sharedLinkTarget(value)).toBeNull();
  });
});

/**
 * Parking a return-to across the SSO full-page redirect.
 *
 * `sanitizeReturnTo` remains the SOLE trust boundary: it runs on the write AND
 * on the read, so sessionStorage is storage, not authority. The entry is
 * single-use and expires, so it can never silently re-route a later visit.
 */
describe('rememberReturnTo / consumeReturnTo', () => {
  const NOW = 1_700_000_000_000;

  beforeEach(() => {
    resetReturnToReplay();
    window.sessionStorage.clear();
  });

  it('round-trips exactly the allowlisted path', () => {
    rememberReturnTo(`/ashby/review/${UUID}`, NOW);
    expect(consumeReturnTo(NOW + 1000)).toBe(`/ashby/review/${UUID}`);
  });

  it('is single-use — a second consume returns null', () => {
    rememberReturnTo(`/ashby/review/${UUID}`, NOW);
    expect(consumeReturnTo(NOW)).toBe(`/ashby/review/${UUID}`);
    resetReturnToReplay(); // past the StrictMode double-mount replay window
    expect(consumeReturnTo(NOW + 1)).toBeNull();
  });

  it('replays a successful consume briefly (StrictMode double mount), then stops', () => {
    rememberReturnTo(`/ashby/review/${UUID}`, NOW);
    expect(consumeReturnTo(NOW)).toBe(`/ashby/review/${UUID}`);
    expect(consumeReturnTo(NOW)).toBe(`/ashby/review/${UUID}`);
    expect(consumeReturnTo(NOW + 60_000)).toBeNull();
  });

  it('expires a stale entry rather than re-routing a later visit', () => {
    rememberReturnTo(`/ashby/review/${UUID}`, NOW);
    expect(consumeReturnTo(NOW + 11 * 60 * 1000)).toBeNull();
  });

  it.each([
    'https://evil.example/ashby/review/' + UUID,
    '//evil.example/',
    '/mission-control',
    `/ashby/review/${UUID}?next=https://evil.example`,
    'javascript:alert(1)',
  ])('never parks a non-allowlisted value (%s)', (value) => {
    rememberReturnTo(value, NOW);
    expect(window.sessionStorage.getItem('ashby.returnTo')).toBeNull();
    expect(consumeReturnTo(NOW)).toBeNull();
  });

  it('re-validates on READ, so a tampered storage entry is refused', () => {
    for (const hostile of [
      JSON.stringify({ p: 'https://evil.example/', t: NOW }),
      JSON.stringify({ p: '/mission-control', t: NOW }),
      JSON.stringify({ p: `/ashby/review/${UUID}` }), // no timestamp
      'not json',
    ]) {
      resetReturnToReplay();
      window.sessionStorage.setItem('ashby.returnTo', hostile);
      expect(consumeReturnTo(NOW)).toBeNull();
      // Refused entries are still cleared — they never accumulate.
      expect(window.sessionStorage.getItem('ashby.returnTo')).toBeNull();
    }
  });

  it('clears any parked value when the new return-to is absent', () => {
    rememberReturnTo(`/ashby/review/${UUID}`, NOW);
    rememberReturnTo(null, NOW);
    expect(consumeReturnTo(NOW)).toBeNull();
  });

  it('degrades quietly when storage is unavailable', () => {
    const original = Object.getOwnPropertyDescriptor(window, 'sessionStorage');
    Object.defineProperty(window, 'sessionStorage', {
      configurable: true,
      get() { throw new Error('storage disabled'); },
    });
    try {
      expect(() => rememberReturnTo(`/ashby/review/${UUID}`, NOW)).not.toThrow();
      expect(consumeReturnTo(NOW)).toBeNull();
    } finally {
      if (original) Object.defineProperty(window, 'sessionStorage', original);
    }
  });
});

/**
 * The destination page is the OTHER consume point.
 *
 * On the provider-honoured redirect path the browser lands directly on the deep
 * link and `PostAuthLanding` never runs, so without an explicit clear the parked
 * entry survived its full TTL and re-routed the next visit to `/`.
 */
describe('clearReturnTo — arrival kills the parked entry', () => {
  const UUID_ = '11111111-1111-4111-8111-111111111111';
  const NOW_ = 1_700_000_000_000;

  beforeEach(() => {
    resetReturnToReplay();
    window.sessionStorage.clear();
  });

  it('makes a later landing-route visit fall back instead of replaying', () => {
    rememberReturnTo(`/ashby/review/${UUID_}`, NOW_);
    clearReturnTo();
    expect(window.sessionStorage.getItem('ashby.returnTo')).toBeNull();
    // Well inside both the 10-minute TTL and the 5-second replay window.
    expect(consumeReturnTo(NOW_ + 1000)).toBeNull();
  });

  it('drops the StrictMode replay memo too, so a consumed value cannot replay', () => {
    rememberReturnTo(`/ashby/review/${UUID_}`, NOW_);
    expect(consumeReturnTo(NOW_)).toBe(`/ashby/review/${UUID_}`);
    // Without a clear this would replay for CONSUME_REPLAY_MS.
    expect(consumeReturnTo(NOW_ + 100)).toBe(`/ashby/review/${UUID_}`);
    clearReturnTo();
    expect(consumeReturnTo(NOW_ + 200)).toBeNull();
  });

  it('is idempotent and a no-op when nothing is parked', () => {
    expect(() => { clearReturnTo(); clearReturnTo(); }).not.toThrow();
    expect(consumeReturnTo(NOW_)).toBeNull();
  });

  it('degrades quietly when storage is unavailable', () => {
    const original = Object.getOwnPropertyDescriptor(window, 'sessionStorage');
    Object.defineProperty(window, 'sessionStorage', {
      configurable: true,
      get() { throw new Error('storage disabled'); },
    });
    try {
      expect(() => clearReturnTo()).not.toThrow();
    } finally {
      if (original) Object.defineProperty(window, 'sessionStorage', original);
    }
  });
});
