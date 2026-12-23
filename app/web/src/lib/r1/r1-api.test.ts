import { beforeEach, describe, expect, it, vi } from 'vitest';

const { getSession } = vi.hoisted(() => ({ getSession: vi.fn() }));
vi.mock('../supabase', () => ({ supabase: { auth: { getSession } } }));

import { R1_MEET_TILE_AUDIO_KEYS } from './r1-meet-audio-health';
import { ApiError } from '../api-client';
import {
  classifyR1Error,
  isFinalRefusal,
  isStructuredInterview,
  normalizeLead,
  parseAttempt,
  parseConsentTemplate,
  parseExchange,
  parseMeetExchange,
  parsePreflight,
  parseStatus,
  R1_FINAL_REFUSAL_CODES,
  R1_PENDING_SERVER_ERROR_CODES,
  R1_ROUTES,
  R1_SERVER_ERROR_CODES,
  R1ApiError,
  r1Api,
  r1BusyOwnSessionLive,
  r1BusySlotsFull,
  r1InterviewMinutes,
} from './r1-api';

const LINK = 'a'.repeat(64);

function reply(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function mockFetch(response: Response | Error) {
  const fetchMock = vi.fn().mockImplementation(async () => {
    if (response instanceof Error) throw response;
    return response;
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  return fetchMock;
}

function lastCall(fetchMock: ReturnType<typeof mockFetch>) {
  const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
  return { url, init, body: init.body ? JSON.parse(String(init.body)) : null };
}

/** PR-3's `POST /api/r1/status` answer: the wire names, not the page model. */
const STATUS = {
  round_status: 'invited',
  expires_at: '2026-10-10T00:00:00.000Z',
  availability: 'open',
  attempts_allowed: 2,
  attempts_remaining: 2,
  starts_remaining: 3,
  consent: { state: 'required', template_version: 'r1-2026-10' },
  live_attempt: false,
  can_start: false,
  role_title: 'Sales Program Advisor',
  format: {
    duration_minutes: 20,
    camera_required: true,
    microphone_required: true,
    interviewer: 'ai',
    includes_role_play: true,
  },
};

describe('R1 route table', () => {
  it('declares exactly the plan section 8.3 candidate routes', () => {
    expect(R1_ROUTES).toEqual({
      status: '/api/r1/status',
      consentTemplate: '/api/r1/consent-template',
      consent: '/api/r1/consent',
      consentWithdraw: '/api/r1/consent/withdraw',
      preflight: '/api/r1/preflight',
      attempts: '/api/r1/attempts',
      exchange: '/api/r1/exchange',
      ready: '/api/r1/ready',
      meetExchange: '/api/r1/meet/exchange',
      meetTileReport: '/api/r1/meet/tile-report',
    });
  });
});

describe('r1Api requests', () => {
  beforeEach(() => {
    getSession.mockReset();
    (globalThis as { __resetNetworkCount?: () => void }).__resetNetworkCount?.();
  });

  it('sends the link token in the JSON body only, credential-free and uncached', async () => {
    const fetchMock = mockFetch(reply(200, STATUS));
    await r1Api.status(LINK);
    const { url, init, body } = lastCall(fetchMock);
    expect(url.endsWith('/api/r1/status')).toBe(true);
    expect(url).not.toContain(LINK);
    expect(init.method).toBe('POST');
    expect(init.credentials).toBe('omit');
    expect(init.cache).toBe('no-store');
    expect(init.referrerPolicy).toBe('no-referrer');
    expect(body).toEqual({ token: LINK });
    const headerNames = Object.keys(init.headers as Record<string, string>);
    expect(headerNames.map((name) => name.toLowerCase())).not.toContain('authorization');
  });

  it('never reads the recruiter session, so a signed-in recruiter leaks no bearer', async () => {
    mockFetch(reply(200, STATUS));
    await r1Api.status(LINK);
    expect(getSession).not.toHaveBeenCalled();
  });

  it('fetches the notice with the link token in a POST body and nothing in the URL', async () => {
    const fetchMock = mockFetch(
      reply(200, {
        version: 'r1-2026-10',
        locale: 'en-IN',
        title: 'Notice',
        body_md: 'Body',
        required_consents: ['ai_interview', 'video_audio_recording', 'ai_evaluation'],
      }),
    );
    const template = await r1Api.consentTemplate(LINK);
    const { url, init, body } = lastCall(fetchMock);
    expect(init.method).toBe('POST');
    // The audience is server-owned: the body carries the token and nothing else.
    expect(body).toEqual({ token: LINK });
    expect(url.endsWith('/api/r1/consent-template')).toBe(true);
    expect(url).not.toContain(LINK);
    expect(url).not.toContain('?');
    expect(template.required_consents).toEqual([
      'ai_interview',
      'video_audio_recording',
      'ai_evaluation',
    ]);
  });

  it('submits consent with the version and purposes, and never a locale', async () => {
    const fetchMock = mockFetch(reply(201, { status: 'granted', locale: 'en-IN-x-staff' }));
    await r1Api.submitConsent(LINK, {
      template_version: 'v1',
      consents: ['ai_interview'],
      status: 'granted',
    });
    const { body } = lastCall(fetchMock);
    expect(body).toEqual({
      token: LINK,
      template_version: 'v1',
      consents: ['ai_interview'],
      status: 'granted',
    });
    expect(body).not.toHaveProperty('locale');
  });

  it('posts withdrawal and preflight with the link token only', async () => {
    const withdraw = mockFetch(reply(200, { ok: true }));
    await r1Api.withdrawConsent(LINK);
    expect(lastCall(withdraw).url.endsWith('/api/r1/consent/withdraw')).toBe(true);
    expect(lastCall(withdraw).body).toEqual({ token: LINK });

    const preflight = mockFetch(reply(200, { url: 'wss://lk.invalid', livekit_token: 't' }));
    await r1Api.preflight(LINK);
    expect(lastCall(preflight).body).toEqual({ token: LINK });
  });

  it('sends the rejoin nonce only when there is one', async () => {
    const nonce = 'n'.repeat(32);
    const fresh = mockFetch(reply(201, { attempt_token: 'tok', nonce, rejoin: false }));
    await r1Api.createAttempt(LINK, null);
    expect(lastCall(fresh).body).toEqual({ token: LINK });

    const rejoin = mockFetch(reply(200, { attempt_token: 'tok', rejoin: true }));
    await r1Api.createAttempt(LINK, nonce);
    expect(lastCall(rejoin).body).toEqual({ token: LINK, nonce });
  });

  it('keeps the nonce the page holds when the server answers a rejoin without one', async () => {
    const nonce = 'n'.repeat(32);
    mockFetch(reply(200, { attempt_token: 'tok2', attempt_id: 'a-1', rejoin: true }));
    await expect(r1Api.createAttempt(LINK, nonce)).resolves.toMatchObject({
      attempt_token: 'tok2',
      nonce,
      rejoin: true,
    });
  });

  it('takes the new nonce from a fresh attempt, and refuses a fresh attempt without one', async () => {
    const issued = 'f'.repeat(64);
    mockFetch(reply(201, { attempt_token: 'tok', nonce: issued, attempt_id: 'a-1', rejoin: false }));
    await expect(r1Api.createAttempt(LINK, null)).resolves.toMatchObject({
      nonce: issued,
      attempt_id: 'a-1',
      rejoin: false,
    });
    mockFetch(reply(201, { attempt_token: 'tok', rejoin: false }));
    await expect(r1Api.createAttempt(LINK, null)).rejects.toMatchObject({
      message: 'r1_malformed_response',
    });
  });

  it('exchanges the attempt token and nonce, and reads a 202 preparing answer', async () => {
    const fetchMock = mockFetch(reply(202, { status: 'preparing' }));
    const result = await r1Api.exchange('attempt-token', 'nonce-value');
    expect(lastCall(fetchMock).body).toEqual({
      attempt_token: 'attempt-token',
      nonce: 'nonce-value',
    });
    expect(result).toEqual({ status: 'preparing' });
  });

  it('sends "I\'m ready" as the attempt token and nonce, in the body only', async () => {
    const fetchMock = mockFetch(reply(200, { ok: true }));
    await expect(r1Api.ready('attempt-token', 'nonce-value')).resolves.toBeUndefined();
    const { url, init, body } = lastCall(fetchMock);
    expect(url.endsWith('/api/r1/ready')).toBe(true);
    expect(url).not.toContain('attempt-token');
    expect(url).not.toContain('?');
    expect(init.method).toBe('POST');
    expect(init.credentials).toBe('omit');
    expect(body).toEqual({ attempt_token: 'attempt-token', nonce: 'nonce-value' });
    expect(
      Object.keys(init.headers as Record<string, string>).map((name) => name.toLowerCase()),
    ).not.toContain('authorization');
  });

  it.each([
    [409, 'not_live'],
    [429, 'http_429'],
    [404, 'r1_attempt_invalid'],
    [503, 'service_unavailable'],
  ])('rejects a %d answer to "I\'m ready" with its code', async (status, code) => {
    mockFetch(reply(status, status === 429 ? {} : { error: code }));
    const error = await r1Api.ready('attempt-token', 'nonce-value').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ message: code, status });
  });

  it('rejects "I\'m ready" when the network is down', async () => {
    mockFetch(new TypeError('Failed to fetch'));
    await expect(r1Api.ready('attempt-token', 'nonce-value')).rejects.toMatchObject({
      message: 'network_unreachable',
      status: 0,
    });
  });

  it('surfaces only the machine code of an error, never server prose', async () => {
    mockFetch(reply(409, { error: 'r1_busy', message: 'internal: lease held by worker-7' }));
    const error = await r1Api.createAttempt(LINK, null).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).message).toBe('r1_busy');
    expect((error as ApiError).status).toBe(409);
  });

  it('carries busy_reason slots_full (0131: several interviews at once) and nothing else from the body', async () => {
    mockFetch(reply(409, { error: 'r1_busy', retry_after_sec: 300, busy_reason: 'slots_full' }));
    const full = await r1Api.createAttempt(LINK, null).catch((e: unknown) => e);
    expect(full).toBeInstanceOf(ApiError);
    expect(full).toBeInstanceOf(R1ApiError);
    expect(full).toMatchObject({ message: 'r1_busy', status: 409, busyReason: 'slots_full' });
    expect(classifyR1Error(full)).toBe('busy');
    expect(r1BusySlotsFull(full)).toBe(true);

    // The single-slot answer (the default) has no reason.
    mockFetch(reply(409, { error: 'r1_busy', retry_after_sec: 1800 }));
    const single = await r1Api.createAttempt(LINK, null).catch((e: unknown) => e);
    expect(single).toMatchObject({ message: 'r1_busy', busyReason: null });
    expect(r1BusySlotsFull(single)).toBe(false);

    // Anything else in that field, or on another code, is not a slots-full answer.
    mockFetch(reply(409, { error: 'r1_busy', busy_reason: 'everything' }));
    expect(r1BusySlotsFull(await r1Api.createAttempt(LINK, null).catch((e: unknown) => e))).toBe(false);
    mockFetch(reply(409, { error: 'r1_paused', busy_reason: 'slots_full' }));
    expect(r1BusySlotsFull(await r1Api.createAttempt(LINK, null).catch((e: unknown) => e))).toBe(false);
    expect(r1BusySlotsFull(new ApiError('r1_busy', 409))).toBe(false);
  });

  it('carries busy_reason own_session_live (the round’s own interview is live elsewhere)', async () => {
    mockFetch(reply(409, { error: 'r1_busy', retry_after_sec: 300, busy_reason: 'own_session_live' }));
    const own = await r1Api.createAttempt(LINK, null).catch((e: unknown) => e);
    expect(own).toBeInstanceOf(R1ApiError);
    expect(own).toMatchObject({ message: 'r1_busy', status: 409, busyReason: 'own_session_live' });
    expect(classifyR1Error(own)).toBe('busy');
    expect(r1BusyOwnSessionLive(own)).toBe(true);
    expect(r1BusySlotsFull(own)).toBe(false);

    mockFetch(reply(409, { error: 'r1_busy', retry_after_sec: 300, busy_reason: 'slots_full' }));
    expect(r1BusyOwnSessionLive(await r1Api.createAttempt(LINK, null).catch((e: unknown) => e))).toBe(false);
    mockFetch(reply(409, { error: 'r1_busy', retry_after_sec: 1800 }));
    expect(r1BusyOwnSessionLive(await r1Api.createAttempt(LINK, null).catch((e: unknown) => e))).toBe(false);
    mockFetch(reply(409, { error: 'r1_paused', busy_reason: 'own_session_live' }));
    expect(r1BusyOwnSessionLive(await r1Api.createAttempt(LINK, null).catch((e: unknown) => e))).toBe(false);
    expect(r1BusyOwnSessionLive(new ApiError('r1_busy', 409))).toBe(false);
  });

  it('falls back to http_<status> for an unusable error body', async () => {
    mockFetch(new Response('<html>bad gateway</html>', { status: 502 }));
    const error = await r1Api.status(LINK).catch((e: unknown) => e);
    expect((error as ApiError).message).toBe('http_502');
  });

  it('maps a network failure to status 0', async () => {
    mockFetch(new TypeError('Failed to fetch'));
    const error = await r1Api.status(LINK).catch((e: unknown) => e);
    expect(error).toMatchObject({ message: 'network_unreachable', status: 0 });
  });
});

describe('r1Api.meetExchange (the Meet bridge, M034 S07)', () => {
  const TICKET = 'meet-ticket-not-a-secret-0123456789abcdef';
  const RESUME = 'resume-not-a-secret';
  const READY = { url: 'wss://lk.invalid', livekit_token: 'room-token', expires_at: '2026-10-07T00:10:00Z' };

  beforeEach(() => {
    getSession.mockReset();
    (globalThis as { __resetNetworkCount?: () => void }).__resetNetworkCount?.();
  });

  it('sends only the ticket on a first call, in a credential-free, uncached POST body', async () => {
    const fetchMock = mockFetch(reply(200, READY));
    await expect(r1Api.meetExchange(TICKET, null)).resolves.toEqual({ status: 'ready', ...READY });
    const { url, init, body } = lastCall(fetchMock);
    expect(url.endsWith('/api/r1/meet/exchange')).toBe(true);
    expect(url).not.toContain(TICKET);
    expect(url).not.toContain('?');
    expect(init.method).toBe('POST');
    expect(init.credentials).toBe('omit');
    expect(init.cache).toBe('no-store');
    expect(init.referrerPolicy).toBe('no-referrer');
    expect(body).toEqual({ ticket: TICKET });
    const headerNames = Object.keys(init.headers as Record<string, string>);
    expect(headerNames.map((name) => name.toLowerCase())).not.toContain('authorization');
    expect(getSession).not.toHaveBeenCalled();
  });

  it('adds the resume token on a retry, and nothing else', async () => {
    const fetchMock = mockFetch(reply(202, { status: 'preparing', retry_after_sec: 3, resume_token: RESUME }));
    await expect(r1Api.meetExchange(TICKET, RESUME)).resolves.toEqual({
      status: 'preparing',
      resume_token: RESUME,
      retry_after_sec: 3,
    });
    const { url, body } = lastCall(fetchMock);
    expect(body).toEqual({ ticket: TICKET, resume_token: RESUME });
    expect(url).not.toContain(RESUME);
  });

  it('never sends an empty resume token', async () => {
    const fetchMock = mockFetch(reply(200, READY));
    await r1Api.meetExchange(TICKET, '');
    expect(lastCall(fetchMock).body).toEqual({ ticket: TICKET });
  });

  it.each([
    [503, 'meet_disabled'],
    [404, 'ticket_unknown'],
    [409, 'ticket_already_claimed'],
    [425, 'ticket_not_yet_valid'],
    [410, 'ticket_expired'],
    [409, 'round_not_live'],
    [400, 'invalid_request'],
  ])('rejects a %d %s with its machine code only', async (status, code) => {
    mockFetch(reply(status, { error: code, message: 'internal detail' }));
    const error = await r1Api.meetExchange(TICKET, null).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ message: code, status });
  });

  it('rejects with status 0 when the network is down', async () => {
    mockFetch(new TypeError('Failed to fetch'));
    await expect(r1Api.meetExchange(TICKET, null)).rejects.toMatchObject({
      message: 'network_unreachable',
      status: 0,
    });
  });

  it('carries the refusal\'s retry_after_sec (the hint the bridge waits on), and nothing it cannot read', async () => {
    // The DeepSeek probe refusal: 503 r1_unavailable with the hint in the body (the Retry-After
    // header is not readable cross-origin, so the body is the source).
    mockFetch(reply(503, { error: 'r1_unavailable', retry_after_sec: 30 }));
    const probe = await r1Api.meetExchange(TICKET, null).catch((e: unknown) => e);
    expect(probe).toBeInstanceOf(R1ApiError);
    expect(probe).toMatchObject({ message: 'r1_unavailable', status: 503, retryAfterSec: 30 });

    mockFetch(reply(429, { error: 'rate_limited', retry_after_sec: 0 }));
    expect(await r1Api.meetExchange(TICKET, null).catch((e: unknown) => e)).toMatchObject({
      status: 429,
      retryAfterSec: 0,
    });

    for (const hint of [undefined, null, -1, 1.5, 601, '30', true]) {
      mockFetch(reply(503, { error: 'r1_unavailable', retry_after_sec: hint }));
      const error = await r1Api.meetExchange(TICKET, null).catch((e: unknown) => e);
      expect((error as R1ApiError).retryAfterSec, String(hint)).toBeNull();
    }
    expect(new R1ApiError('r1_unavailable', 503).retryAfterSec).toBeNull();
  });
});

describe('parseMeetExchange (fail closed, copies only the declared fields)', () => {
  const malformed = expect.objectContaining({ message: 'r1_malformed_response' });

  it('reads a 200 as the room grant', () => {
    expect(
      parseMeetExchange({ url: 'wss://x', livekit_token: 'k', expires_at: '2026-10-07T00:10:00.000Z' }),
    ).toEqual({
      status: 'ready',
      url: 'wss://x',
      livekit_token: 'k',
      expires_at: '2026-10-07T00:10:00.000Z',
    });
    expect(parseMeetExchange({ status: 'ready', url: 'wss://x', livekit_token: 'k' })).toEqual({
      status: 'ready',
      url: 'wss://x',
      livekit_token: 'k',
      expires_at: null,
    });
  });

  it('reads a 202 preparing with its resume token and hint', () => {
    expect(parseMeetExchange({ status: 'preparing', retry_after_sec: 3, resume_token: 'r' })).toEqual({
      status: 'preparing',
      resume_token: 'r',
      retry_after_sec: 3,
    });
  });

  it('refuses a 202 preparing without a resume token (the page could only replay the claimed ticket)', () => {
    for (const resume of [undefined, null, '', 7, {}]) {
      expect(
        () => parseMeetExchange({ status: 'preparing', retry_after_sec: 3, resume_token: resume }),
        String(resume),
      ).toThrow(malformed);
    }
  });

  it('reads retry_after_sec only as a whole number of seconds from 0 to 600', () => {
    const hint = (value: unknown) =>
      (parseMeetExchange({ status: 'preparing', resume_token: 'r', retry_after_sec: value }) as {
        retry_after_sec: number | null;
      }).retry_after_sec;
    expect(hint(0)).toBe(0);
    expect(hint(600)).toBe(600);
    for (const bad of [undefined, null, -1, 601, 2.5, '3', Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(hint(bad), String(bad)).toBeNull();
    }
  });

  it('refuses a 200 without the room URL or token', () => {
    expect(() => parseMeetExchange({ livekit_token: 'k' })).toThrow(malformed);
    expect(() => parseMeetExchange({ url: 'wss://x' })).toThrow(malformed);
    expect(() => parseMeetExchange({ status: 'ready', url: '', livekit_token: 'k' })).toThrow(malformed);
    expect(() => parseMeetExchange({ status: 'busy' })).toThrow(malformed);
    for (const body of [null, 'ok', [], 3]) {
      expect(() => parseMeetExchange(body), String(body)).toThrow(malformed);
    }
  });

  it('fails closed on a status it does not know, even beside a room grant', () => {
    // Only an absent status or `ready` is a grant: a later server's "not yet" must not connect.
    for (const status of ['queued', 'READY', 'Preparing', 'ready ', '', null, 0, false, {}]) {
      expect(
        () => parseMeetExchange({ status, url: 'wss://x', livekit_token: 'k' }),
        JSON.stringify(status),
      ).toThrow(malformed);
    }
  });

  it('never surfaces a field it does not declare (a name, a session id, display data)', () => {
    const extra = {
      display: { lead_name: 'Meera Iyer', course: 'x' },
      candidate_name: 'Asha Rao',
      session_id: 's-1',
      room: 'r1-room',
      identity: 'meet-1234abcd',
      timing: { max_minutes: 20 },
    };
    const ready = parseMeetExchange({ url: 'wss://x', livekit_token: 'k', ...extra });
    expect(Object.keys(ready).sort()).toEqual(['expires_at', 'livekit_token', 'status', 'url']);
    const preparing = parseMeetExchange({ status: 'preparing', resume_token: 'r', ...extra });
    expect(Object.keys(preparing).sort()).toEqual(['resume_token', 'retry_after_sec', 'status']);
    expect(JSON.stringify([ready, preparing])).not.toMatch(/Asha|Meera|s-1|r1-room|meet-1234abcd/);
  });
});

describe('response validation (fail closed)', () => {
  it('maps PR-3 status wire fields onto the page model', () => {
    expect(parseStatus(STATUS)).toEqual({
      state: 'invited',
      attempts_left: 2,
      attempts_allowed: 2,
      starts_left: 3,
      can_start: false,
      live_attempt: false,
      consent_state: 'required',
      role_title: 'Sales Program Advisor',
      format: { duration_minutes: 20 },
      availability: 'open',
      audience: 'candidate',
      channel: 'browser',
    });
  });

  it('reads the channel: absent or null is a browser round, and anything unknown fails closed', () => {
    const channelOf = (channel: unknown) => parseStatus({ ...STATUS, channel }).channel;
    // Today's server sends no channel at all.
    expect(parseStatus(STATUS).channel).toBe('browser');
    expect(channelOf(undefined)).toBe('browser');
    expect(channelOf(null)).toBe('browser');
    expect(channelOf('browser')).toBe('browser');
    expect(channelOf('meet')).toBe('meet');
    for (const bad of ['phone', 'Meet', 'meet ', '', 1, true, {}, ['meet']]) {
      expect(() => channelOf(bad), String(bad)).toThrow(
        expect.objectContaining({ message: 'r1_malformed_response' }),
      );
    }
  });

  it('keeps the four consent states apart: declined and withdrawn are not "required"', () => {
    const stateOf = (state: string) =>
      parseStatus({ ...STATUS, consent: { state, template_version: 'v1' } }).consent_state;
    for (const state of ['granted', 'required', 'declined', 'withdrawn']) {
      expect(stateOf(state), state).toBe(state);
    }
  });

  it('reads the audience: staff only when the server says exactly staff', () => {
    expect(parseStatus({ ...STATUS, audience: 'staff' }).audience).toBe('staff');
    expect(parseStatus({ ...STATUS, audience: 'candidate' }).audience).toBe('candidate');
    // Anything else is the stricter, candidate wording.
    for (const odd of [undefined, null, '', 'Staff', 'staff ', 'admin', 1, true, {}]) {
      expect(parseStatus({ ...STATUS, audience: odd }).audience, String(odd)).toBe('candidate');
    }
  });

  it('reads the starts, attempts and live flags, and leaves anything unreadable unknown', () => {
    const read = (over: object) => parseStatus({ ...STATUS, ...over });
    expect(read({ starts_remaining: 0, can_start: false, live_attempt: true })).toMatchObject({
      starts_left: 0,
      can_start: false,
      live_attempt: true,
    });
    for (const bad of [undefined, null, 'three', -1, 1.5, 101]) {
      expect(read({ starts_remaining: bad }).starts_left, String(bad)).toBeNull();
      expect(read({ attempts_allowed: bad }).attempts_allowed, String(bad)).toBeNull();
    }
    for (const bad of [undefined, null, 'true', 1, 0]) {
      expect(read({ can_start: bad }).can_start, String(bad)).toBeNull();
      expect(read({ live_attempt: bad }).live_attempt, String(bad)).toBeNull();
    }
  });

  it('reads the staged role-play format (M037), and keeps a legacy format exactly as it was', () => {
    const staged = parseStatus({ ...STATUS, format: { duration_minutes: 35, roleplay_minutes: 25, roleplay_mode: 'staged_v1' } });
    expect(staged.format).toEqual({ duration_minutes: 35, roleplay_minutes: 25, roleplay_mode: 'staged_v1' });
    expect(r1InterviewMinutes(staged)).toBe(35);
    // A legacy response, and a mode this build does not know, add no keys.
    expect(parseStatus(STATUS).format).toEqual({ duration_minutes: 20 });
    expect(parseStatus({ ...STATUS, format: { duration_minutes: 20, roleplay_mode: 'legacy' } }).format).toEqual({ duration_minutes: 20 });
    expect(parseStatus({ ...STATUS, format: { duration_minutes: 20, roleplay_mode: 7 } }).format).toEqual({ duration_minutes: 20 });
  });

  it('never guesses 30 minutes for a staged round the server gave no length for', () => {
    const missing = parseStatus({ ...STATUS, format: { roleplay_mode: 'staged_v1' } });
    expect(missing.format).toEqual({ duration_minutes: null, roleplay_minutes: null, roleplay_mode: 'staged_v1' });
    expect(r1InterviewMinutes(missing)).toBeNull();
    // Legacy keeps today's fallback.
    expect(r1InterviewMinutes(parseStatus({ ...STATUS, format: {} }))).toBe(30);
    expect(r1InterviewMinutes(null)).toBe(30);
  });

  it('reads a structured interview (M16): its length, no role-play, and a role-play round unchanged', () => {
    const format = { duration_minutes: 25, camera_required: true, microphone_required: true, interviewer: 'ai', includes_role_play: false, interview_mode: 'structured_v1' };
    const structured = parseStatus({ ...STATUS, role_title: 'Data Analyst', format });
    expect(structured.format).toEqual({ duration_minutes: 25, interview_mode: 'structured_v1', includes_role_play: false });
    expect(structured.role_title).toBe('Data Analyst');
    expect(isStructuredInterview(structured)).toBe(true);
    expect(r1InterviewMinutes(structured)).toBe(25);
    // No length is never guessed as the role-play's 30.
    expect(r1InterviewMinutes(parseStatus({ ...STATUS, format: { interview_mode: 'structured_v1' } }))).toBeNull();
    // A server that says there is no role-play is believed, whatever its mode.
    const noRolePlay = parseStatus({ ...STATUS, format: { duration_minutes: 15, includes_role_play: false, interview_mode: 'later_v9' } });
    expect(noRolePlay.format).toEqual({ duration_minutes: 15, includes_role_play: false });
    expect(isStructuredInterview(noRolePlay)).toBe(true);
    // Every role-play shape reads as before.
    expect(isStructuredInterview(parseStatus(STATUS))).toBe(false);
    expect(parseStatus(STATUS).format).toEqual({ duration_minutes: 20 });
    expect(isStructuredInterview(parseStatus({ ...STATUS, format: { duration_minutes: 20, interview_mode: 'structured_v2' } }))).toBe(false);
    expect(isStructuredInterview(null)).toBe(false);
  });

  it.each(['paused', 'disabled'])('reads availability %s', (availability) => {
    expect(parseStatus({ ...STATUS, availability }).availability).toBe(availability);
  });

  it('defaults optional status fields', () => {
    const minimal = parseStatus({
      round_status: 'in_progress',
      availability: 'open',
      attempts_remaining: 1,
      consent: { state: 'granted', template_version: null },
    });
    expect(minimal.role_title).toBeNull();
    expect(minimal.format).toEqual({ duration_minutes: null });
    expect(minimal.consent_state).toBe('granted');
    // A server that predates these never closes a link on them.
    expect(minimal).toMatchObject({
      attempts_allowed: null,
      starts_left: null,
      can_start: null,
      live_attempt: null,
      audience: 'candidate',
      channel: 'browser',
    });
  });

  it.each([
    ['an unknown state', { ...STATUS, round_status: 'weird' }],
    ['an unknown availability', { ...STATUS, availability: 'maybe' }],
    ['a missing attempts count', { ...STATUS, attempts_remaining: undefined }],
    ['a negative attempts count', { ...STATUS, attempts_remaining: -1 }],
    ['a missing consent object', { ...STATUS, consent: undefined }],
    ['an unknown consent state', { ...STATUS, consent: { state: 'maybe' } }],
    ['the old page-model names', { state: 'invited', attempts_left: 2, consent_required: true }],
    ['a non-object body', 'ok'],
    ['null', null],
  ])('rejects status with %s', (_name, body) => {
    expect(() => parseStatus(body)).toThrow(
      expect.objectContaining({ message: 'r1_malformed_response' }),
    );
  });

  it('keeps only consent items for required purposes and rejects bad purpose keys', () => {
    const base = { version: 'v1', locale: 'en-IN', title: 'T', body_md: 'B' };
    const template = parseConsentTemplate({
      ...base,
      required_consents: ['ai_interview', 'recording'],
      consent_items: [
        { type: 'ai_interview', label: 'Agree to the interview' },
        { type: 'unrelated', label: 'ignored' },
        { type: 'recording' },
      ],
    });
    expect(template.consent_items).toEqual([
      { type: 'ai_interview', label: 'Agree to the interview' },
    ]);
    expect(() => parseConsentTemplate({ ...base, required_consents: ['Bad Key'] })).toThrow();
    expect(() => parseConsentTemplate({ ...base, required_consents: [] })).toThrow();
  });

  it('sanitises the lead card and drops anything unsafe', () => {
    expect(normalizeLead({ name: 'Meera', city: 'Pune' })).toEqual({
      name: 'Meera',
      city: 'Pune',
    });
    expect(normalizeLead({ name: 'Mary-Anne O’Neil', city: 'St. Louis' })).toEqual({
      name: 'Mary-Anne O’Neil',
      city: 'St. Louis',
    });
    expect(normalizeLead({ name: '<img onerror=x>', city: 'Pune' })).toBeNull();
    expect(normalizeLead({ name: 'Meera', city: 'x'.repeat(41) })).toBeNull();
    expect(normalizeLead({ name: 'Meera' })).toBeNull();
    expect(normalizeLead('Meera from Pune')).toBeNull();
  });

  it('requires the tokens that the join depends on', () => {
    expect(() => parsePreflight({ url: 'wss://x' })).toThrow();
    expect(() => parseAttempt({ nonce: 'n' })).toThrow();
    expect(() => parseExchange({ status: 'ready' })).toThrow();
    const attempt = parseAttempt({
      attempt_token: 't',
      nonce: 'n',
      lead: { name: 'A', city: 'B' },
    });
    expect(attempt.lead).toEqual({ name: 'A', city: 'B' });
  });

  it('reads PR-3 attempt and exchange answers', () => {
    expect(
      parseAttempt({
        attempt_id: 'a-1',
        attempt_number: 1,
        attempt_token: 't',
        attempt_token_expires_at: '2026-10-07T00:00:00.000Z',
        nonce: 'n',
        rejoin: false,
      }),
    ).toEqual({
      attempt_token: 't',
      nonce: 'n',
      attempt_id: 'a-1',
      rejoin: false,
      lead: null,
      expires_at: '2026-10-07T00:00:00.000Z',
    });
    expect(parseAttempt({ attempt_token: 't', rejoin: true }).nonce).toBeNull();
    expect(
      parseExchange({
        url: 'wss://x',
        livekit_token: 'k',
        expires_at: '2026-10-07T00:10:00.000Z',
        attempt_id: 'a-1',
      }),
    ).toEqual({
      status: 'ready',
      url: 'wss://x',
      livekit_token: 'k',
      expires_at: '2026-10-07T00:10:00.000Z',
      attempt_id: 'a-1',
    });
    expect(parseExchange({ status: 'preparing', retry_after_sec: 3 })).toEqual({
      status: 'preparing',
    });
  });

  it('reads when an attempt token ends, and only as a time the browser can read', () => {
    const at = (value: unknown) =>
      parseAttempt({ attempt_token: 't', attempt_token_expires_at: value }).expires_at;
    expect(at('2026-10-07T00:05:00.000Z')).toBe('2026-10-07T00:05:00.000Z');
    // Absent or unreadable means "the server did not say": the page then trusts the token briefly.
    expect(parseAttempt({ attempt_token: 't' }).expires_at).toBeNull();
    for (const bad of ['', '   ', 'soon', '2026-99-99', 12, null, {}, []]) {
      expect(at(bad), String(bad)).toBeNull();
    }
  });
});

describe('classifyR1Error', () => {
  const kind = (code: string, status: number) => classifyR1Error(new ApiError(code, status));

  it('recognises the plan codes and statuses', () => {
    expect(kind('r1_busy', 409)).toBe('busy');
    expect(kind('r1_attempt_not_live', 409)).toBe('attempt_not_live');
    expect(kind('consent_required', 409)).toBe('consent_required');
    expect(kind('consent_template_stale', 409)).toBe('consent_required');
    expect(kind('starts_exhausted', 409)).toBe('starts_exhausted');
    expect(kind('attempts_exhausted', 409)).toBe('attempts_exhausted');
    expect(kind('http_410', 410)).toBe('link_expired');
    expect(kind('round_expired', 409)).toBe('link_expired');
    expect(kind('consent_template_unavailable', 503)).toBe('unavailable');
    expect(kind('r1_link_invalid_or_expired', 404)).toBe('link_invalid');
    expect(kind('r1_attempt_invalid', 404)).toBe('link_invalid');
    expect(kind('http_429', 429)).toBe('rate_limited');
    expect(kind('r1_unavailable', 503)).toBe('unavailable');
    expect(kind('http_502', 502)).toBe('unavailable');
    expect(kind('network_unreachable', 0)).toBe('network');
    expect(kind('http_404', 404)).toBe('link_invalid');
    expect(kind('http_401', 401)).toBe('link_invalid');
    expect(kind('http_418', 418)).toBe('unknown');
  });

  it('recognises every code it names, whatever status carries it', () => {
    expect(R1_SERVER_ERROR_CODES.length).toBeGreaterThan(10);
    for (const code of R1_SERVER_ERROR_CODES) {
      for (const status of [409, 503, 500]) {
        expect(['unknown', 'link_invalid'], `${code} ${status}`).not.toContain(kind(code, status));
      }
    }
  });

  it('never reads an Object.prototype name as a code', () => {
    for (const name of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
      expect(kind(name, 418), name).toBe('unknown');
      expect(kind(name, 404), name).toBe('link_invalid');
    }
  });

  it('recognises a Google Meet round (a code awaiting the server), whatever status carries it', () => {
    expect([...R1_PENDING_SERVER_ERROR_CODES]).toEqual(['round_channel_meet']);
    for (const status of [409, 503, 500, 404]) {
      expect(kind('round_channel_meet', status), String(status)).toBe('meet_round');
    }
    expect(classifyR1Error(new R1ApiError('round_channel_meet', 409))).toBe('meet_round');
    // It is not one of the codes the server answers today.
    expect(R1_SERVER_ERROR_CODES).not.toContain('round_channel_meet');
    expect(kind('round_channel_meet_v2', 409)).toBe('unknown');
  });

  it('treats a malformed response as unknown, not as the link being bad', () => {
    expect(kind('r1_malformed_response', 500)).toBe('unknown');
  });

  it('treats anything that is not an ApiError as unknown', () => {
    expect(classifyR1Error(new Error('boom'))).toBe('unknown');
    expect(classifyR1Error(undefined)).toBe('unknown');
  });
});

describe('isFinalRefusal', () => {
  const final = (code: string, status: number) => isFinalRefusal(new ApiError(code, status));

  it('is true for a refusal that asking again cannot clear', () => {
    expect(final('round_expired', 409)).toBe(true);
    expect(final('round_not_admissible', 409)).toBe(true);
    expect(final('r1_attempt_not_live', 409)).toBe(true);
    expect(final('consent_required', 409)).toBe(true);
    expect(final('consent_template_stale', 409)).toBe(true);
    expect(final('r1_attempt_invalid', 404)).toBe(true);
    expect(final('r1_link_invalid_or_expired', 404)).toBe(true);
    expect(final('http_410', 410)).toBe(true);
    expect(final('http_400', 400)).toBe(true);
    expect(final('round_channel_meet', 409)).toBe(true);
  });

  it('is false for what clears: a rate limit, an outage, a dropped network, a disabled lane', () => {
    expect(final('http_429', 429)).toBe(false);
    expect(final('service_unavailable', 503)).toBe(false);
    expect(final('http_502', 502)).toBe(false);
    expect(final('r1_unavailable', 503)).toBe(false);
    expect(final('r1_disabled', 409)).toBe(false);
    expect(final('r1_paused', 409)).toBe(false);
    expect(final('r1_capacity_exhausted', 409)).toBe(false);
    expect(final('network_unreachable', 0)).toBe(false);
    expect(final('r1_malformed_response', 500)).toBe(false);
    expect(final('http_418', 418)).toBe(false);
  });

  it('is false for anything that is not an ApiError', () => {
    expect(isFinalRefusal(new Error('boom'))).toBe(false);
    expect(isFinalRefusal(undefined)).toBe(false);
    expect(isFinalRefusal('round_expired')).toBe(false);
  });

  it('names the extra final codes it relies on exactly', () => {
    expect([...R1_FINAL_REFUSAL_CODES]).toEqual(['round_not_admissible']);
  });
});

describe('r1Api.meetTileReport (the Meet tile health report)', () => {
  const TICKET = 'meet-ticket-not-a-secret_0123456789ABCDEFxy';
  const REPORT = {
    tile: 'glow' as const,
    fallback: null,
    quality: 3,
    frame_ms: 12,
    interval_ms: 80,
    raf_ms: 16,
    fx_ms: 9,
    orb_ms: 1,
    levels: 'meter' as const,
    meeting_levels: 'reported' as const,
    viewport_w: 1280,
    viewport_h: 720,
    dpr_x100: 100,
    cores: 4,
    stage: 'live' as const,
    uptime_s: 61,
    seq: 2,
    governor: null,
    audio: null,
  };
  const AUDIO = {
    samples: 30, packets_received: 2_950, packets_lost: 3, loss_x100: 10, jitter_ms: 3, jitter_ms_max: 12,
    conceal_x100: 21, conceal_events: 4, worst_x100: 160, worst_at_live_s: 2, jb_ms: 58,
    playout_synth_x100: null, playout_synth_events: null, long_tasks: 5, long_task_ms: 410,
  };
  const GOVERNOR = {
    drops: 2, climbs: 1, last_drop: 'interval' as const, ceiling: 2, first_drop_s: 44, first_drop_live_s: 23,
    l0_s: 60, l1_s: 31, l2_s: 200, l3_s: 0, l4_s: 0, l0_ms: 27, l1_ms: 19, l2_ms: 9, l3_ms: null,
  };

  it('posts the ticket and the report to its own path, keepalive, credential-free, no referrer', async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    await expect(r1Api.meetTileReport(TICKET, REPORT)).resolves.toBe(204);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url.endsWith(R1_ROUTES.meetTileReport)).toBe(true);
    expect(url).not.toContain(TICKET);
    expect(init).toMatchObject({ method: 'POST', keepalive: true, credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer' });
    expect(init.headers).toEqual({ 'Content-Type': 'application/json' });
    const { governor: _none, audio: _noAudio, ...flat } = REPORT;
    // No governor section (the classic tile) and no audio (not live yet): the keys are not sent at all.
    expect(JSON.parse(String(init.body))).toEqual({ ticket: TICKET, ...flat });
  });

  it('the glow tile governor section goes as `governor`, and is left out when told to', async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const { governor: _none, audio: _noAudio, ...flat } = REPORT;
    await r1Api.meetTileReport(TICKET, { ...REPORT, governor: GOVERNOR });
    expect(JSON.parse(String((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body))).toEqual({ ticket: TICKET, ...flat, governor: GOVERNOR });
    await r1Api.meetTileReport(TICKET, { ...REPORT, governor: GOVERNOR }, false);
    expect(JSON.parse(String((fetchMock.mock.calls[1] as unknown as [string, RequestInit])[1].body))).toEqual({ ticket: TICKET, ...flat });
    const url = (fetchMock.mock.calls[0] as unknown as [string])[0];
    expect(url).not.toContain('?');
  });

  it('the audio section goes as `audio` (its keys in order), and each section is left out when told to', async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const { governor: _none, audio: _noAudio, ...flat } = REPORT;
    const both = { ...REPORT, governor: GOVERNOR, audio: AUDIO };
    const body = (n: number) => JSON.parse(String((fetchMock.mock.calls[n] as unknown as [string, RequestInit])[1].body));
    await r1Api.meetTileReport(TICKET, both);
    expect(body(0)).toEqual({ ticket: TICKET, ...flat, governor: GOVERNOR, audio: AUDIO });
    expect(Object.keys(body(0).audio)).toEqual([...R1_MEET_TILE_AUDIO_KEYS]);
    await r1Api.meetTileReport(TICKET, both, true, false);
    expect(body(1)).toEqual({ ticket: TICKET, ...flat, governor: GOVERNOR });
    await r1Api.meetTileReport(TICKET, both, false, false);
    expect(body(2)).toEqual({ ticket: TICKET, ...flat });
    await r1Api.meetTileReport(TICKET, { ...REPORT, audio: AUDIO }, false, true);
    expect(body(3)).toEqual({ ticket: TICKET, ...flat, audio: AUDIO });
    // Only the documented keys travel, whatever the object holds.
    await r1Api.meetTileReport(TICKET, { ...REPORT, audio: { ...AUDIO, caption: 'hello' } as typeof AUDIO });
    expect(body(4).audio).toEqual(AUDIO);
  });

  it('never rejects and never logs: a throwing fetch, a refused one, an error status', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    for (const impl of [
      () => {
        throw new TypeError('sync');
      },
      async () => {
        throw new TypeError('Failed to fetch');
      },
      async () => new Response('{"error":"ticket_unknown"}', { status: 404 }),
      async () => new Response('', { status: 500 }),
    ]) {
      globalThis.fetch = vi.fn(impl) as unknown as typeof fetch;
      const answer = await r1Api.meetTileReport(TICKET, REPORT);
      expect(answer === null || answer === 404 || answer === 500).toBe(true);
    }
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    warn.mockRestore();
    error.mockRestore();
  });
});
