/** What the bridge side of inbound calls must not do, read from its source. */
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (path: string): string => readFileSync(new URL(`../integrations/${path}`, import.meta.url), 'utf8');
const code = (path: string): string => read(path).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
const BRIDGE = readdirSync(new URL('../integrations/livekit-phone-inbound/bridge/', import.meta.url)).map((f) => `livekit-phone-inbound/bridge/${f}`);
const CALLBACK = ['inbound.ts', 'inbound-store.ts', 'inbound-wiring.ts'].map((f) => `plivo-callback/${f}`);

describe('the source', () => {
  it('is all there and survives the comment filter', () => {
    expect(BRIDGE.length).toBeGreaterThanOrEqual(3);
    for (const f of [...BRIDGE, ...CALLBACK]) expect(code(f), f).toContain('export');
  });
  it('the LiveKit side never handles a number', () => {
    for (const f of BRIDGE) {
      expect(code(f), f).not.toMatch(/phone_e164|phoneE164|phoneNumber|e164|msisdn|caller_?id|toNumber|fromNumber|p_from|\bfrom:/i);
    }
  });
  it('nothing of it can place a call, or holds a lock or a place of the dialler', () => {
    for (const f of [...BRIDGE, ...CALLBACK]) {
      expect(code(f), f).not.toMatch(/createSipParticipant|SipClient|phone-screening|admit_phone_attempt|limiter|semaphore|mutex/i);
    }
  });
  it('the SDK is loaded lazily, in one file', () => {
    for (const f of [...BRIDGE, ...CALLBACK]) {
      expect(code(f), f).not.toMatch(/from 'livekit-server-sdk'/);
      expect(code(f).includes("import('livekit-server-sdk')"), f).toBe(f.endsWith('clients.ts'));
    }
  });
  it('the router reaches the real parts only by a lazy import', () => {
    const router = code('plivo-callback/router.ts');
    expect(router).not.toMatch(/from '\.\/inbound-(wiring|store)\.js'/);
    expect(router).toMatch(/import\('\.\/inbound-wiring\.js'\)/);
    // What it does import with it: ids, waiting and types.
    expect(code('plivo-callback/inbound.ts')).not.toMatch(/import (?!type)[^;]*(supabase|livekit-phone-dial|bridge\/room|server\/index)/);
  });
  it('waits only through the helpers with an end, and logs only codes', () => {
    for (const f of [...BRIDGE, ...CALLBACK]) {
      expect(code(f), f).not.toMatch(/console\.|\berror\.message|String\(error\)|JSON\.stringify/);
    }
    // A bare wait on somebody else's work is a caller in silence.
    const flow = code('plivo-callback/inbound.ts');
    expect(flow).not.toMatch(/await d\.(server|store)\./);
    expect(flow).not.toMatch(/await (asked|taken|made)\b/);
  });
  it('no address of ours, no number and no spoken word is in the flow', () => {
    for (const f of [...BRIDGE, ...CALLBACK]) expect(code(f), f).not.toMatch(/https?:\/\/|\+91[0-9]{4}|<Speak|<Play/);
  });
});
