/** R1's route fixture is intentionally separate from the broad OpenAPI suite:
 * these endpoints are added as an isolated lane and every mounted operation
 * must retain a documented success response before a web client is built. */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PUBLIC_ROUTES, isPublicRoute } from '../lib/auth.js';
import { r1CandidateRouter } from '../routes/r1-candidate.js';
import { r1BookRouter } from '../routes/r1-book.js';
import { R1_MEET_TILE_AUDIO_BOUNDS, r1MeetTileAudioSchema, r1MeetTileGovernorSchema } from '../lib/r1/meet/tile-report.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const spec = readFileSync(path.resolve(here, '../../openapi/openapi.yaml'), 'utf8');

const fixtures = [
  ['/api/candidates/{id}/interview-rounds', 'get', '200'],
  ['/api/candidates/{id}/interview-rounds', 'post', '201'],
  ['/api/interview-rounds/{id}/cancel', 'post', '200'],
  ['/api/interview-rounds/{id}/reissue', 'post', '200'],
  ['/api/interview-rounds/{id}/grant-retake', 'post', '200'],
  ['/api/interview-rounds/{id}/cancel-pending-reject', 'post', '200'],
  ['/api/admin/r1/settings', 'get', '200'],
  ['/api/admin/r1/settings', 'put', '200'],
  ['/api/interview-rounds/availability', 'get', '200'],
  ['/api/admin/r1/usage', 'get', '200'],
  ['/api/internal/r1/context', 'post', '200'],
  ['/api/internal/r1/usage', 'post', '201'],
  ['/api/internal/r1/admin-log', 'post', '201'],
  // PR-3: the candidate-facing surface and the worker's attempt outcome.
  ['/api/r1/status', 'post', '200'],
  ['/api/r1/consent-template', 'post', '200'],
  ['/api/r1/consent', 'post', '201'],
  ['/api/r1/consent/withdraw', 'post', '200'],
  ['/api/r1/preflight', 'post', '200'],
  ['/api/r1/attempts', 'post', '201'],
  ['/api/r1/exchange', 'post', '200'],
  // R1-Q: the candidate's "I'm ready" button, relayed by the server (the token cannot publish data).
  ['/api/r1/ready', 'post', '200'],
  ['/api/internal/r1/attempt-outcome', 'post', '201'],
  // R1-REC: the worker-facing recording routes (success is always exactly 200).
  ['/api/internal/r1/recording/prepare', 'post', '200'],
  ['/api/internal/r1/recording/part-url', 'post', '200'],
  ['/api/internal/r1/recording/object-url', 'post', '200'],
  ['/api/internal/r1/recording/complete', 'post', '200'],
  // R1-REC: the staff playback mint (viewer+) and the admin health read.
  ['/api/interview-rounds/{id}/recording', 'get', '200'],
  ['/api/admin/r1/recording-health', 'get', '200'],
  // R1 queue: the rounds across candidates, one server page at a time (viewer+).
  ['/api/interview-rounds', 'get', '200'],
  ['/api/interview-rounds/search', 'post', '200'],
  // R1 review page: one round as a reviewer sees it (viewer+).
  ['/api/interview-rounds/{id}/review', 'get', '200'],
  // M034 S05 (dark): the Meet bridge's single-use ticket exchange, a public candidate route.
  ['/api/r1/meet/exchange', 'post', '200'],
  // The bridge page's tile health report (owner 2026-12-04): 204, no body.
  ['/api/r1/meet/tile-report', 'post', '204'],
  // M034 S05 (dark): the HR read of the Meet bookings (viewer+), staff routes outside /api/r1.
  ['/api/interview-rounds/meet-bookings', 'get', '200'],
  ['/api/interview-rounds/meet-bookings/{id}', 'get', '200'],
  // M035 S06 (dark): Lexy's public booking link, seven public routes of routes/r1-book.ts
  // (r1BookRouter, mounted at /api/r1 after the candidate router).
  ['/api/r1/book/consent-template', 'get', '200'],
  ['/api/r1/book/slots', 'get', '200'],
  ['/api/r1/book', 'post', '201'],
  ['/api/r1/book/manage', 'post', '200'],
  ['/api/r1/book/manage/move', 'post', '200'],
  ['/api/r1/book/manage/cancel', 'post', '200'],
  ['/api/r1/book/manage/consent', 'post', '200'],
] as const;

describe('R1 OpenAPI route fixtures', () => {
  for (const [route, method, success] of fixtures) {
    it(`${method.toUpperCase()} ${route} documents its ${success} response`, () => {
      const start = spec.indexOf(`  ${route}:`);
      const afterStart = start === -1 ? '' : spec.slice(start + route.length + 4);
      const nextPath = afterStart.indexOf('\n  /');
      const section = nextPath === -1 ? afterStart : afterStart.slice(0, nextPath);
      expect(section, `missing ${route}`).not.toBe('');
      expect(section).toMatch(new RegExp(`^    ${method}:`, 'm'));
      expect(section).toMatch(new RegExp(`'${success}'\\s*:`, 'm'));
      expect(section).toMatch(/tags: \[r1\]/);
    });
  }
});

function sectionFor(route: string): string {
  const start = spec.indexOf(`  ${route}:`);
  const afterStart = start === -1 ? '' : spec.slice(start + route.length + 4);
  const nextPath = afterStart.indexOf('\n  /');
  return nextPath === -1 ? afterStart : afterStart.slice(0, nextPath);
}

describe('R1 candidate surface contract', () => {
  const candidate = fixtures
    .filter(([route]) => route.startsWith('/api/r1/'))
    .map(([route, method]) => ({ route, method: method.toUpperCase() }));

  it('mounts exactly the documented candidate routes, and each is public by exact path', () => {
    // Both routers mounted at /api/r1: the candidate router, then (M035 S06) Lexy's public booking
    // router. The union is what the app serves under /api/r1, and it must equal the documented set.
    const mounted = [r1CandidateRouter, r1BookRouter]
      .flatMap((router) => (router as unknown as {
        stack: Array<{ route?: { path: string; methods: Record<string, boolean> } }>;
      }).stack)
      .filter((layer) => layer.route)
      .flatMap((layer) => Object.keys(layer.route!.methods)
        .map((method) => `${method.toUpperCase()} /api/r1${layer.route!.path}`))
      .sort();
    // No operation is served by both routers.
    expect(new Set(mounted).size).toBe(mounted.length);
    const documented = candidate.map(({ route, method }) => `${method} ${route}`).sort();
    expect(mounted).toEqual(documented);
    for (const { route, method } of candidate) {
      expect(isPublicRoute(method, route), `${method} ${route}`).toBe(true);
    }
    const publicR1 = PUBLIC_ROUTES
      .filter((entry) => entry.path.startsWith('/api/r1/'))
      .map((entry) => `${entry.method} ${entry.path}`)
      .sort();
    expect(publicR1).toEqual(documented);
  });

  it('marks every candidate route security: [] and documents its failure modes', () => {
    for (const { route } of candidate) {
      expect(sectionFor(route), route).toMatch(/security: \[\]/);
    }
    for (const route of ['/api/r1/status', '/api/r1/consent', '/api/r1/consent/withdraw']) {
      expect(sectionFor(route), route).toMatch(/'404'\s*:/);
    }
    expect(sectionFor('/api/r1/preflight')).toMatch(/'429'\s*:/);
    expect(sectionFor('/api/r1/exchange')).toMatch(/'202'\s*:/);
    const ready = sectionFor('/api/r1/ready');
    expect(ready).toMatch(/'429'\s*:/);
    expect(ready).toMatch(/'404'\s*:/);
    expect(ready).toMatch(/\bnot_live\b/);
    // M034 S05: the Meet bridge answers 202 (with a resume token), 425 and 410, and its section
    // names every code the bridge page tells apart (S07's R1_MEET_EXCHANGE_ERROR_CODES).
    const meet = sectionFor('/api/r1/meet/exchange');
    for (const status of ['200', '202', '400', '404', '409', '410', '425', '429', '503']) {
      expect(meet, status).toMatch(new RegExp(`'${status}'\\s*:`));
    }
    for (const code of [
      'invalid_request',
      'ticket_unknown',
      'ticket_already_claimed',
      'ticket_not_yet_valid',
      'ticket_expired',
      'round_not_live',
      'meet_disabled',
    ]) {
      expect(meet, code).toMatch(new RegExp(`\\b${code}\\b`));
    }
    expect(meet).toMatch(/\bresume_token\b/);
    expect(meet).toMatch(/operationId: exchangeR1MeetTicket/);
    // The tile health report: 204 with no body, and an unknown, unclaimed or late ticket is the
    // exchange's own ticket_unknown.
    const tile = sectionFor('/api/r1/meet/tile-report');
    for (const status of ['204', '400', '404', '429', '503']) {
      expect(tile, status).toMatch(new RegExp(`'${status}'\\s*:`));
    }
    for (const code of ['invalid_request', 'ticket_unknown', 'meet_disabled', 'r1_meet_tile_report']) {
      expect(tile, code).toMatch(new RegExp(`\\b${code}\\b`));
    }
    expect(tile).toMatch(/operationId: reportR1MeetTileHealth/);
    expect(tile).toMatch(/additionalProperties: false/);
    // 2026-12-07: the optional governor section, closed, with exactly the API schema's keys, and
    // NOT required (a page cached from before omits it).
    const governorKeys = Object.keys(r1MeetTileGovernorSchema.shape);
    const governorBlock = tile.slice(tile.indexOf('                governor:'), tile.indexOf('      responses:'));
    expect(governorBlock).toMatch(/type: object\s+additionalProperties: false/);
    expect(governorBlock).toContain(`required: [${governorKeys.join(', ')}]`);
    for (const key of governorKeys) expect(governorBlock, key).toMatch(new RegExp(`\n {20}${key}:\n`));
    expect(governorBlock).toContain('enum: [cost, interval]');
    const required = tile.match(/required: \[ticket[^\]]*\]/)![0];
    expect(required).not.toContain('governor');
    expect(tile).toMatch(/\bglow_q2_meter_meter_d3_cost\b/);
    // 2026-12-07 (0161): the optional audio section, closed, with exactly the API schema's keys in
    // its order and bounds, NOT required, and the word's audio suffix.
    const audioKeys = Object.keys(r1MeetTileAudioSchema.shape);
    const audioBlock = tile.slice(tile.indexOf('                audio:'), tile.indexOf('      responses:'));
    expect(audioBlock).toMatch(/^ {16}audio:\n {18}type: object\n {18}additionalProperties: false/);
    expect(audioBlock).toContain(`required: [${audioKeys.join(', ')}]`);
    const documented = [...audioBlock.matchAll(/\n {20}(\w+):\n/g)].map((m) => m[1]);
    expect(documented).toEqual(audioKeys);
    const b = R1_MEET_TILE_AUDIO_BOUNDS;
    const maxima: Record<string, number> = {
      samples: b.samples, packets_received: b.packets, packets_lost: b.packets, loss_x100: b.x100, jitter_ms: b.ms,
      jitter_ms_max: b.ms, conceal_x100: b.x100, conceal_events: b.events, worst_x100: b.x100, worst_at_live_s: b.seconds,
      jb_ms: b.ms, playout_synth_x100: b.x100, playout_synth_events: b.events, long_tasks: b.events, long_task_ms: b.longTaskMs,
    };
    const NULLABLE = new Set(['worst_x100', 'worst_at_live_s', 'jb_ms', 'playout_synth_x100', 'playout_synth_events', 'long_tasks', 'long_task_ms']);
    for (const key of audioKeys) {
      const from = audioBlock.indexOf(`\n                    ${key}:\n`);
      expect(from, key).toBeGreaterThan(-1);
      const next = audioBlock.slice(from + 1).search(/\n {20}\w+:\n/);
      const entry = `${next === -1 ? audioBlock.slice(from) : audioBlock.slice(from, from + 1 + next)}\n`;
      expect(entry, key).toContain('type: integer');
      expect(entry, key).toContain('minimum: 0');
      expect(entry, key).toContain(`maximum: ${maxima[key]}\n`);
      expect(entry.includes('nullable: true'), key).toBe(NULLABLE.has(key));
    }
    expect(required).not.toContain('audio');
    expect(tile).toMatch(/\bglow_q2_meter_meter_d3_cost_a01\b/);
    expect(tile).toMatch(/\b_axx\b/);
    // M035 S06: each booking route documents its statuses and names every section-6 word it can
    // answer INSIDE its own path block (the web contract test reads them per route).
    const book: Array<[string, string, string[], string[]]> = [
      ['/api/r1/book/consent-template', 'r1BookConsentTemplate', ['200', '400', '429', '503'],
        ['booking_disabled', 'temporarily_unavailable', 'invalid_request']],
      ['/api/r1/book/slots', 'r1BookSlots', ['200', '400', '429', '503'],
        ['booking_disabled', 'temporarily_unavailable', 'invalid_request', 'grid_token', 'fully_booked']],
      ['/api/r1/book', 'r1Book', ['201', '400', '404', '409', '429', '503'],
        ['booking_disabled', 'temporarily_unavailable', 'invalid_request', 'not_found', 'already_booked',
          'slot_unavailable', 'consent_stale', 'template_version', 'request_id', 'website', 'in_india']],
      ['/api/r1/book/manage', 'r1BookManage', ['200', '400', '404', '429', '503'],
        ['booking_disabled', 'temporarily_unavailable', 'invalid_request', 'not_found', 'in_progress', 'moves_left',
          'consent_current']],
      ['/api/r1/book/manage/move', 'r1BookMove', ['200', '400', '404', '409', '429', '503'],
        ['booking_disabled', 'temporarily_unavailable', 'invalid_request', 'not_found', 'slot_unavailable',
          'move_not_allowed', 'moved']],
      ['/api/r1/book/manage/cancel', 'r1BookCancel', ['200', '400', '404', '409', '429', '503'],
        ['booking_disabled', 'temporarily_unavailable', 'invalid_request', 'not_found', 'cancel_not_allowed',
          'withdraw_consent', 'cancelled']],
      ['/api/r1/book/manage/consent', 'r1BookConsent', ['200', '400', '404', '409', '429', '503'],
        ['booking_disabled', 'temporarily_unavailable', 'invalid_request', 'not_found', 'consent_stale',
          'cancel_not_allowed', 'template_version', 'consented']],
    ];
    for (const [route, operationId, statuses, words] of book) {
      const section = sectionFor(route);
      expect(section, route).toMatch(new RegExp(`operationId: ${operationId}\\b`));
      expect(section, route).toMatch(/security: \[\]/);
      expect(section, route).toMatch(/Cache-Control:/);
      expect(section, route).toMatch(/enum: \[no-store\]/);
      expect(section, route).toMatch(/enum: \[60\]/);
      for (const status of statuses) expect(section, `${route} ${status}`).toMatch(new RegExp(`'${status}'\\s*:`));
      for (const word of words) expect(section, `${route} ${word}`).toMatch(new RegExp(`\\b${word}\\b`));
      // Lexy, never the retired interviewer name, in what the spec says about her link.
      expect(section, route).not.toMatch(/\bDex\b/);
    }
  });

  it('keeps near misses out of the public allowlist (exact method and path only)', () => {
    for (const [method, path] of [
      ['GET', '/api/r1/status'],
      // The notice is a POST (the link token rides in the body): a GET is not public.
      ['GET', '/api/r1/consent-template'],
      ['POST', '/api/r1/status/'],
      ['POST', '/api/r1/exchange/extra'],
      ['GET', '/api/r1/ready'],
      ['POST', '/api/r1/ready/'],
      ['POST', '/api/r1/ready/extra'],
      ['POST', '/api/r1'],
      ['POST', '/api/internal/r1/attempt-outcome'],
      ['GET', '/api/interview-rounds/x/cancel'],
      ['POST', '/api/r1/consent/withdraw/'],
      // M034 S05: the Meet bridge exchange is public as exactly POST /api/r1/meet/exchange.
      ['GET', '/api/r1/meet/exchange'],
      ['POST', '/api/r1/meet/exchange/'],
      ['POST', '/api/r1/meet/exchange/extra'],
      ['POST', '/api/r1/meet'],
      ['GET', '/api/r1/meet/tile-report'],
      ['POST', '/api/r1/meet/tile-report/'],
      ['POST', '/api/r1/meet/tile-report/extra'],
      // M035 S06: the seven booking operations are public by exact method and path only.
      ['HEAD', '/api/r1/book/slots'],
      ['HEAD', '/api/r1/book/consent-template'],
      ['POST', '/api/r1/book/slots'],
      ['POST', '/api/r1/book/consent-template'],
      ['GET', '/api/r1/book'],
      ['PUT', '/api/r1/book'],
      ['GET', '/api/r1/book/manage'],
      ['PATCH', '/api/r1/book/manage'],
      ['DELETE', '/api/r1/book/manage/cancel'],
      ['GET', '/api/r1/book/manage/consent'],
      ['POST', '/api/r1/book/'],
      ['GET', '/api/r1/book/slots/'],
      ['POST', '/api/r1/book/manage/'],
      ['POST', '/api/r1/book/manage/move/extra'],
      ['POST', '/api/r1/booking'],
      ['POST', '/api/r1/book/manage/moves'],
      ['POST', '/api/r1/BOOK'],
      ['GET', '/api/r1/book/slots.json'],
      ['POST', '/api/internal/r1/book'],
    ] as const) {
      expect(isPublicRoute(method, path), `${method} ${path}`).toBe(false);
    }
  });
});
