/**
 * ashby-partner/mail/fake.ts — the in-memory HIKU mail adapter, for tests only (M042 part B, S2).
 *
 * Refused outside NODE_ENV=test (it would silently drop real invitations). It behaves like a provider
 * that honours idempotency keys: a second send with a key it already accepted answers the first id
 * and delivers nothing new. `next` queues scripted answers (a failure, or a "lost answer": the message
 * is accepted and then the call throws, as a network cut after the provider committed).
 */

import type { DeliveryEvent, HikuMailMessage, HikuMailPort, HikuMailSendResult } from './port.js';

export type FakeMailScript =
  | { kind: 'fail'; result: Extract<HikuMailSendResult, { ok: false }> }
  | { kind: 'lose_answer' };

export interface FakeMailPort extends HikuMailPort {
  readonly provider: 'fake';
  /** Messages accepted (one per idempotency key). */
  readonly delivered: HikuMailMessage[];
  /** Every send call, in order (including duplicates and failures). */
  readonly calls: HikuMailMessage[];
  readonly next: FakeMailScript[];
  readonly events: Map<string, DeliveryEvent>;
}

export function createFakeMailPort(nodeEnv: string | undefined = process.env.NODE_ENV): FakeMailPort {
  if (nodeEnv !== 'test') throw new Error('hiku_mail_fake_refused');
  const delivered: HikuMailMessage[] = [];
  const calls: HikuMailMessage[] = [];
  const next: FakeMailScript[] = [];
  const byKey = new Map<string, string>();
  const events = new Map<string, DeliveryEvent>();
  let counter = 0;
  return {
    provider: 'fake',
    delivered,
    calls,
    next,
    events,
    async send(message) {
      calls.push(message);
      const script = next.shift();
      if (script?.kind === 'fail') return script.result;
      let id = byKey.get(message.idempotencyKey);
      if (id === undefined) {
        counter += 1;
        id = `fake-${String(counter).padStart(6, '0')}`;
        byKey.set(message.idempotencyKey, id);
        delivered.push(message);
      }
      if (script?.kind === 'lose_answer') throw new Error('fake_lost_answer');
      return { ok: true, providerMessageId: id };
    },
    async status(id) {
      return events.get(id) ?? null;
    },
  };
}
