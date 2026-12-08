/**
 * M042 part B, S6: the Ashby update commands of scripts/ashby-partner-admin.ts. Invented data only.
 *
 * set-ashby-key reads ONE key from stdin (never argv), refuses without the sealing key or for a revoked
 * connection, seals it for THAT connection, stores it and prints and audits the fingerprint only;
 * use-home-ashby-key is refused unless the connection is the home one; pause/resume-updates;
 * rekey-ashby-keys re-seals previous-key values (optimistically) and counts; update-status prints codes and
 * times. The key never appears in stdout, stderr, an audit entry or a store argument other than the sealed
 * value.
 */
import { describe, expect, it } from 'vitest';
import {
  runAshbyPartnerAdmin,
  type AdminAudit,
  type AdminStore,
  type AdminUpdateStore,
  type UpdateStatusRow,
} from '../../scripts/ashby-partner-admin.js';
import { loadAshbyPartnerUpdatesConfig } from '../integrations/ashby-partner/config.js';
import { ashbyKeyFingerprint, openAshbyKey, sealAshbyKey } from '../integrations/ashby-partner/secrets.js';

const ACTOR = '71000000-0000-4000-8000-0000000000a1';
const CONN = '71000000-0000-4000-8000-000000000001';
const HOME = '71000000-0000-4000-8000-000000000002';
const GONE = '71000000-0000-4000-8000-000000000003';
const ASSESS = '71000000-0000-4000-8000-0000000000b1';
const SEAL = Buffer.alloc(32, 21);
const OLD_SEAL = Buffer.alloc(32, 22);
/** An invented Ashby key, built from parts. */
const ASHBY = ['inv', 'ented', '-cli-', 'q'.repeat(24)].join('');

interface Row { status: 'sandbox' | 'active' | 'suspended' | 'revoked'; isHome: boolean; source: string; sealed: string | null; fingerprint: string | null; paused: boolean }

function harness(stdin = `${ASHBY}\n`, env: NodeJS.ProcessEnv = { ASHBY_PARTNER_SECRET_KEY: SEAL.toString('base64') }) {
  const rows = new Map<string, Row>([
    [CONN, { status: 'sandbox', isHome: false, source: 'none', sealed: null, fingerprint: null, paused: false }],
    [HOME, { status: 'active', isHome: true, source: 'none', sealed: null, fingerprint: null, paused: false }],
    [GONE, { status: 'revoked', isHome: false, source: 'none', sealed: null, fingerprint: null, paused: false }],
  ]);
  const calls: Array<[string, unknown[]]> = [];
  const store: AdminUpdateStore = {
    async connectionKeyFacts(c) { calls.push(['connectionKeyFacts', [c]]); const r = rows.get(c); return r ? { status: r.status, isHome: r.isHome } : null; },
    async storeSealedKey(c, sealed, fingerprint, now) {
      calls.push(['storeSealedKey', [c, sealed, fingerprint, now]]);
      const r = rows.get(c); if (!r) return false;
      Object.assign(r, { source: 'stored', sealed, fingerprint }); return true;
    },
    async useHomeKey(c, now) {
      calls.push(['useHomeKey', [c, now]]);
      const r = rows.get(c); if (!r || !r.isHome) return false;
      Object.assign(r, { source: 'home_env', sealed: null, fingerprint: null }); return true;
    },
    async setUpdatesPaused(c, paused, now) { calls.push(['setUpdatesPaused', [c, paused, now]]); const r = rows.get(c); if (!r) return false; r.paused = paused; return true; },
    async listSealedKeys() { calls.push(['listSealedKeys', []]); return [...rows].filter(([, r]) => r.sealed !== null).map(([c, r]) => ({ connectionId: c, sealed: r.sealed! })); },
    async replaceSealedKey(c, prev, next, now) {
      calls.push(['replaceSealedKey', [c, prev, next, now]]);
      const r = rows.get(c); if (!r || r.sealed !== prev) return false; r.sealed = next; return true;
    },
    async updateStatus(a): Promise<UpdateStatusRow | null> {
      calls.push(['updateStatus', [a]]);
      return a === ASSESS ? {
        assessment_id: ASSESS, state: 'active', cancel_code: null, ashby_view_code: 'booked', ashby_sent_at: '2026-12-09T06:00:00Z',
        ashby_failed_at: null, connection: { status: 'sandbox', ashby_key_source: 'stored', ashby_key_status: 'ok', updates_paused: false },
      } : null;
    },
  };
  const audits: Array<{ command: string; metadata: Record<string, unknown> }> = [];
  const audit: AdminAudit = async (_a, command, _e, metadata) => { audits.push({ command, metadata }); };
  const out: string[] = [];
  const err: string[] = [];
  let reads = 0;
  const run = (argv: string[]) => runAshbyPartnerAdmin(argv, {
    store: {} as AdminStore,
    audit,
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    now: () => new Date('2026-12-09T06:00:00Z'),
    updates: {
      store,
      readStdin: async () => { reads += 1; return stdin; },
      config: () => loadAshbyPartnerUpdatesConfig(env),
    },
  });
  return { rows, calls, audits, out, err, run, env, reads: () => reads };
}

/** Everything a person could see: stdout, stderr and audit entries. */
const visible = (h: ReturnType<typeof harness>) => JSON.stringify([h.out, h.err, h.audits]);

describe('set-ashby-key', () => {
  it('reads the key from stdin, seals it for that connection, prints and audits the fingerprint only', async () => {
    const h = harness();
    expect(await h.run(['set-ashby-key', '--connection', CONN, '--actor', ACTOR])).toBe(0);
    const row = h.rows.get(CONN)!;
    expect(row.source).toBe('stored');
    expect(row.fingerprint).toBe(ashbyKeyFingerprint(ASHBY));
    expect(openAshbyKey(row.sealed!, CONN, { current: SEAL, previous: null })).toMatchObject({ ok: true, key: ASHBY });
    // Sealed for THIS connection: it does not open as another one.
    expect(openAshbyKey(row.sealed!, HOME, { current: SEAL, previous: null }).ok).toBe(false);
    expect(h.out.join('\n')).toContain(`fingerprint ${ashbyKeyFingerprint(ASHBY)}`);
    expect(h.audits).toEqual([{ command: 'set-ashby-key', metadata: {
      resource: 'partner_connection', connection_id: CONN, ashby_key_source: 'stored', ashby_key_fingerprint: ashbyKeyFingerprint(ASHBY),
    } }]);
    expect(visible(h)).not.toContain(ASHBY);
    expect(JSON.stringify(h.calls)).not.toContain(ASHBY);
  });

  it('never takes the key from argv, and never echoes it in an error', async () => {
    const h = harness();
    expect(await h.run(['set-ashby-key', '--connection', CONN, '--actor', ACTOR, ASHBY])).toBe(2);
    expect(h.reads()).toBe(0);
    expect(visible(h)).not.toContain(ASHBY);
    for (const bad of [`${ASHBY}\n${ASHBY}\n`, 'short\n', `${ASHBY}:x\n`, '']) {
      const b = harness(bad);
      expect(await b.run(['set-ashby-key', '--connection', CONN, '--actor', ACTOR])).toBe(2);
      expect(visible(b)).not.toContain(ASHBY);
      expect(b.rows.get(CONN)!.source).toBe('none');
    }
  });

  it('refuses without the sealing key, for an unknown or a revoked connection, and nothing is stored', async () => {
    const noSeal = harness(`${ASHBY}\n`, {});
    expect(await noSeal.run(['set-ashby-key', '--connection', CONN, '--actor', ACTOR])).toBe(2);
    expect(noSeal.err[0]).toContain('ASHBY_PARTNER_SECRET_KEY');
    expect(noSeal.reads()).toBe(0);
    for (const c of [GONE, '71000000-0000-4000-8000-0000000000ff']) {
      const h = harness();
      expect(await h.run(['set-ashby-key', '--connection', c, '--actor', ACTOR])).toBe(2);
      expect(h.calls.map(([n]) => n)).not.toContain('storeSealedKey');
      expect(h.audits).toEqual([]);
    }
  });
});

describe('use-home-ashby-key, pause-updates, resume-updates', () => {
  it('use-home-ashby-key only for the home connection', async () => {
    const h = harness();
    expect(await h.run(['use-home-ashby-key', '--connection', CONN, '--actor', ACTOR])).toBe(2);
    expect(h.err[0]).toBe('only the home connection may use the home Ashby key');
    expect(h.rows.get(CONN)!.source).toBe('none');
    expect(await h.run(['use-home-ashby-key', '--connection', HOME, '--actor', ACTOR])).toBe(0);
    expect(h.rows.get(HOME)!.source).toBe('home_env');
    expect(h.audits).toEqual([{ command: 'use-home-ashby-key', metadata: { resource: 'partner_connection', connection_id: HOME, ashby_key_source: 'home_env' } }]);
  });

  it('pause and resume, audited', async () => {
    const h = harness();
    expect(await h.run(['pause-updates', '--connection', CONN, '--actor', ACTOR])).toBe(0);
    expect(h.rows.get(CONN)!.paused).toBe(true);
    expect(await h.run(['resume-updates', '--connection', CONN, '--actor', ACTOR])).toBe(0);
    expect(h.rows.get(CONN)!.paused).toBe(false);
    expect(h.audits.map((a) => [a.command, a.metadata.updates_paused])).toEqual([['pause-updates', true], ['resume-updates', false]]);
    expect(await h.run(['pause-updates', '--connection', '71000000-0000-4000-8000-0000000000ff', '--actor', ACTOR])).toBe(2);
  });
});

describe('rekey-ashby-keys', () => {
  it('re-seals previous-key values under the current key, leaves current ones, counts and audits', async () => {
    const env: NodeJS.ProcessEnv = { ASHBY_PARTNER_SECRET_KEY: SEAL.toString('base64'), ASHBY_PARTNER_SECRET_KEY_PREVIOUS: OLD_SEAL.toString('base64') };
    const h = harness(`${ASHBY}\n`, env);
    const old = sealAshbyKey(ASHBY, CONN, OLD_SEAL);
    const current = sealAshbyKey(ASHBY, HOME, SEAL);
    if (!old.ok || !current.ok) throw new Error('seal');
    Object.assign(h.rows.get(CONN)!, { source: 'stored', sealed: old.sealed, fingerprint: old.fingerprint });
    Object.assign(h.rows.get(HOME)!, { source: 'stored', sealed: current.sealed, fingerprint: current.fingerprint });
    expect(await h.run(['rekey-ashby-keys', '--actor', ACTOR])).toBe(0);
    expect(h.out.at(-1)).toBe('1 re-sealed, 1 already current, 0 failed');
    expect(openAshbyKey(h.rows.get(CONN)!.sealed!, CONN, { current: SEAL, previous: null })).toMatchObject({ ok: true, sealedWith: 'current' });
    expect(h.rows.get(HOME)!.sealed).toBe(current.sealed);
    expect(h.audits).toEqual([{ command: 'rekey-ashby-keys', metadata: { resource: 'partner_connection', resealed: 1, unchanged: 1, failed: 0 } }]);
    expect(visible(h)).not.toContain(ASHBY);
  });

  it('a value it cannot open is reported by code and fails the run', async () => {
    const h = harness();
    const foreign = sealAshbyKey(ASHBY, CONN, Buffer.alloc(32, 99));
    if (!foreign.ok) throw new Error('seal');
    Object.assign(h.rows.get(CONN)!, { source: 'stored', sealed: foreign.sealed });
    expect(await h.run(['rekey-ashby-keys', '--actor', ACTOR])).toBe(1);
    expect(h.err).toEqual([`connection ${CONN}: not re-sealed (unknown_sealing_key)`]);
    expect(h.rows.get(CONN)!.sealed).toBe(foreign.sealed);
  });
});

describe('update-status', () => {
  it('prints codes and times only', async () => {
    const h = harness();
    expect(await h.run(['update-status', '--assessment', ASSESS])).toBe(0);
    const printed = JSON.parse(h.out.join('\n'));
    expect(printed).toEqual({
      assessment_id: ASSESS, state: 'active', cancel_code: null, ashby_view_code: 'booked', ashby_sent_at: '2026-12-09T06:00:00Z',
      ashby_failed_at: null, connection: { status: 'sandbox', ashby_key_source: 'stored', ashby_key_status: 'ok', updates_paused: false },
    });
    expect(h.audits).toEqual([]);
    expect(await h.run(['update-status', '--assessment', '71000000-0000-4000-8000-0000000000ff'])).toBe(2);
  });

  it('without the update deps the commands answer unavailable', async () => {
    const err: string[] = [];
    const code = await runAshbyPartnerAdmin(['update-status', '--assessment', ASSESS], {
      store: {} as AdminStore, audit: async () => undefined, out: () => undefined, err: (l) => err.push(l),
    });
    expect(code).toBe(2);
    expect(err[0]).toBe('the Ashby update commands are not available in this run');
  });
});
