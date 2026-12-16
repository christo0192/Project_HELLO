/**
 * A bare Express app with the Ashby partner router on its production prefix, a fake store with two
 * customer connections (A active, B sandbox) and the HOME connection (H, whose applications the
 * custom integration imports), the HIKU mail settings (switch, provider, invitation keys), a pinned
 * clock and a captured log. Invented data only (example.com).
 */

import express from 'express';
import { createAshbyPartnerRouter } from '../../integrations/ashby-partner/routes.js';
import type { AshbyPartnerConfig, HikuMailConfig, PartnerProduct } from '../../integrations/ashby-partner/config.js';
import { mintPartnerApiKey } from '../../integrations/ashby-partner/keys.js';
import { FakePartnerStore } from './ashby-partner-fake-store.js';

export const MOUNT = '/api/integrations/ashby-partner';
export const CONN_A = '6a000000-0000-4000-8000-00000000000a';
export const CONN_B = '6a000000-0000-4000-8000-00000000000b';
export const CONN_H = '6a000000-0000-4000-8000-00000000000c';
export const TYPE_A = '6a000000-0000-4000-8000-0000000000a1';
export const TYPE_A_OFF = '6a000000-0000-4000-8000-0000000000a2';
export const TYPE_B = '6a000000-0000-4000-8000-0000000000b1';
export const TYPE_H = '6a000000-0000-4000-8000-0000000000c1';
/** Christy's phone screening type on the HOME connection (0213); offered only with `phone` on. */
export const TYPE_HP = '6a000000-0000-4000-8000-0000000000c2';
export const PHONE_TYPE_NAME = 'AI phone screening (Christy)';
/** The Ashby job the phone tests set up for Christy (startBody's job). */
export const PHONE_JOB = 'job-example-0001';
export const TYPE_NAME = 'AI Sales Mock Call Interview (20 min)';
/** 2026-12-08 11:30 IST. */
export const NOW_MS = Date.parse('2026-12-08T06:00:00.000Z');

/** An Ashby application id (Ashby's ids are UUIDs; a /book booking needs one). */
export function appId(n: number): string {
  return `6a00a000-0000-4000-8000-${String(n).padStart(12, '0')}`;
}
export const APP_1 = appId(1);

export function basicUser(key: string): string {
  return `Basic ${Buffer.from(`${key}:`).toString('base64')}`;
}
export function basicPass(key: string): string {
  return `Basic ${Buffer.from(`:${key}`).toString('base64')}`;
}

export function startBody(overrides: {
  type?: string;
  application?: string;
  status?: string;
  jobName?: string;
  email?: string;
  candidate?: string;
} = {}): Record<string, unknown> {
  return {
    assessment_type_id: overrides.type ?? TYPE_A,
    candidate: {
      ashby_id: overrides.candidate ?? 'cand-example-0001',
      first_name: 'Asha',
      last_name: 'Example',
      email: overrides.email ?? 'asha.example@example.com',
      ashby_profile_url: 'https://app.ashbyhq.com/candidates/cand-example-0001',
    },
    application: { ashby_id: overrides.application ?? APP_1, status: overrides.status ?? 'Active' },
    job: {
      ashby_id: 'job-example-0001',
      name: overrides.jobName ?? 'Inside Sales Associate',
      ashby_job_url: 'https://app.ashbyhq.com/jobs/job-example-0001',
      req_id: 'REQ-EXAMPLE-1',
      hiringTeam: [{
        userId: '6a000000-0000-4000-8000-0000000000f1',
        firstName: 'Riya',
        lastName: 'Example',
        email: 'riya.example@example.com',
        role: 'Recruiter',
      }],
    },
    additional_fields: { india_location: true },
  };
}

export interface PartnerMailSwitches {
  enabled: boolean;
  provider: 'fake' | 'resend' | null;
  from: string | null;
  /** The invitation key (>= 32 bytes) or null. */
  key: Buffer | null;
  previous: Buffer | null;
}

export interface PartnerWorld {
  app: express.Express;
  store: FakePartnerStore;
  keyA: string;
  keyA2: string;
  keyB: string;
  keyH: string;
  clock: { now: number };
  env: { enabled: boolean; products: Set<PartnerProduct> };
  /** ASHBY_PARTNER_UPDATES_ENABLED as the router reads it (off, as shipped). */
  updates: { enabled: boolean };
  /** ASHBY_PARTNER_CALL_NOW_ENABLED as the router reads it (off, as shipped; 0214). */
  callNow: { enabled: boolean };
  r1: { enabled: boolean };
  mail: PartnerMailSwitches;
  /** The next invitation ids the router uses (a queue; random when empty). */
  inviteIds: string[];
  lines: string[];
  ip: { value: string };
}

export function partnerWorld(): PartnerWorld {
  const store = new FakePartnerStore();
  store.connections.set(CONN_A, { id: CONN_A, status: 'active', products: ['r1'], dailyStartCap: 20 });
  store.connections.set(CONN_B, { id: CONN_B, status: 'sandbox', products: ['r1'], dailyStartCap: 20 });
  store.connections.set(CONN_H, { id: CONN_H, status: 'active', products: ['r1'], dailyStartCap: 20, isHome: true });
  const mint = (connectionId: string, rowId: string) => {
    const k = mintPartnerApiKey();
    store.keys.set(rowId, { id: rowId, keyId: k.keyId, secretSha256: k.secretSha256, status: 'active', connectionId, lastUsedAt: null });
    return k.plaintext;
  };
  const keyA = mint(CONN_A, '6a000000-0000-4000-8000-0000000000c1');
  const keyA2 = mint(CONN_A, '6a000000-0000-4000-8000-0000000000c2');
  const keyB = mint(CONN_B, '6a000000-0000-4000-8000-0000000000c3');
  const keyH = mint(CONN_H, '6a000000-0000-4000-8000-0000000000c4');
  store.types.set(TYPE_A, { id: TYPE_A, connectionId: CONN_A, name: TYPE_NAME, description: 'A 20 minute mock sales call.', product: 'r1', active: true });
  store.types.set(TYPE_A_OFF, { id: TYPE_A_OFF, connectionId: CONN_A, name: 'Retired type', description: null, product: 'r1', active: false });
  store.types.set(TYPE_B, { id: TYPE_B, connectionId: CONN_B, name: TYPE_NAME, description: null, product: 'r1', active: true });
  store.types.set(TYPE_H, { id: TYPE_H, connectionId: CONN_H, name: TYPE_NAME, description: null, product: 'r1', active: true });
  store.types.set(TYPE_HP, {
    id: TYPE_HP,
    connectionId: CONN_H,
    name: PHONE_TYPE_NAME,
    description: 'Reports Christy\'s AI phone screening. Starting it does not place a call.',
    product: 'phone',
    active: true,
  });

  const clock = { now: NOW_MS };
  const env = { enabled: true, products: new Set<PartnerProduct>(['r1']) };
  const r1 = { enabled: true };
  const updates = { enabled: false };
  const callNow = { enabled: false };
  // Built from parts: a test key is never a long literal.
  const mail: PartnerMailSwitches = {
    enabled: true,
    provider: 'fake',
    from: ['HIKU <invites', 'mail.example.com>'].join('@'),
    key: Buffer.alloc(32, 5),
    previous: null,
  };
  const inviteIds: string[] = [];
  const lines: string[] = [];
  const ip = { value: '203.0.113.7' };
  const config = (): AshbyPartnerConfig => ({
    enabled: env.enabled,
    products: env.products,
    ipSalt: 'fixture-ip-salt-0123456789abcdef',
    ipSaltConfigured: true,
  });
  const mailConfig = (): HikuMailConfig => ({
    mailEnabled: mail.enabled,
    provider: mail.provider,
    resendApiKey: null,
    from: mail.from,
    dailyCap: 100,
    inviteKey: mail.key,
    inviteKeyPrevious: mail.previous,
  });

  const app = express();
  app.use(MOUNT, createAshbyPartnerRouter({
    config,
    store,
    mailConfig,
    nowMs: () => clock.now,
    r1Enabled: () => r1.enabled,
    updatesEnabled: () => updates.enabled,
    callNowEnabled: () => callNow.enabled,
    newInviteId: () => inviteIds.shift() ?? globalThis.crypto.randomUUID(),
    ip: () => ip.value,
    logger: { writer: (line) => lines.push(line), clock: () => new Date(clock.now).toISOString() },
  }));
  // What would sit behind the router in app.ts: if anything fell through, this would answer.
  app.use((_req, res) => res.status(418).json({ fell_through: true }));
  return { app, store, keyA, keyA2, keyB, keyH, clock, env, updates, callNow, r1, mail, inviteIds, lines, ip };
}
