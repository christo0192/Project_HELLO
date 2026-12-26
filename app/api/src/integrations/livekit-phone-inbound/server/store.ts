/**
 * livekit-phone-inbound/server/store.ts: the functions of migration 0258, by their exact names.
 *
 * Every call has a deadline of its own and fails with one bare code: a database error can quote a statement
 * and its values. The caller's number is an argument only and a pilot digest is only returned to memory;
 * neither is ever logged.
 */

export interface InboundServerStore {
  wake(i: { callUuid: string; from: string; nowMs: number }, timeoutMs: number):
    Promise<{ status: 'claimed'; machineId: string } | { status: 'busy' | 'refused' }>;
  /** The machine this call holds, or null. */
  claim(callUuid: string, timeoutMs: number): Promise<{ machineId: string; phase: string } | null>;
  release(callUuid: string, timeoutMs: number): Promise<void>;
  post(i: WorkerPost, timeoutMs: number): Promise<WorkerPostAnswer>;
  suspended(machineId: string, nowMs: number, timeoutMs: number): Promise<boolean>;
  /** A start did not work; `status` is Fly's, or null when it gave none. */
  startRefused(machineId: string, status: number | null, nowMs: number, timeoutMs: number): Promise<void>;
  /** Whether the refused start may be tried again for this call. */
  startAgain(machineId: string, callUuid: string, nowMs: number, timeoutMs: number): Promise<boolean>;
  sweepLease(owner: string, ttlSeconds: number, nowMs: number, timeoutMs: number): Promise<boolean>;
  sweep(i: { machines: ReadonlyArray<{ id: string; state: string }>; mode: string; flyReadAtMs: number; nowMs: number }, timeoutMs: number):
    Promise<Array<{ machineId: string; action: 'start' | 'stop' }>>;
  flyAuth(failed: boolean, nowMs: number, timeoutMs: number): Promise<void>;
  health(nowMs: number, timeoutMs: number): Promise<Record<string, unknown>>;
  pilotDigests(nowMs: number, timeoutMs: number): Promise<string[]>;
}

export const WORKER_EVENTS = Object.freeze([
  'loading', 'parked', 'poll', 'ask_sleep', 'registered', 'check_done', 'finishing', 'clock_bad',
] as const);
export type WorkerEvent = (typeof WORKER_EVENTS)[number];

export interface WorkerPost {
  readonly machineId: string;
  readonly bootId: string;
  readonly event: WorkerEvent;
  readonly code: string | null;
  readonly ok: boolean | null;
  readonly nowMs: number;
}
export type WorkerPostAnswer =
  | { readonly status: 'unknown' | 'stale' }
  | { readonly status: 'ok'; readonly phase: string; readonly sleep: boolean; readonly claim: { readonly call_uuid: string; readonly kind: string } | null };

/** The seam: one RPC, aborted by the signal. */
export type InboundRpc = (fn: string, args: Record<string, unknown>, signal: AbortSignal) =>
  Promise<{ data: unknown; error: unknown }>;

export const STORE_ERROR = 'phone_inbound_server_store_error';
const DIGEST_RE = /^[0-9a-f]{64}$/;

type Row = { readonly [key: string]: unknown };
const asRow = (v: unknown): Row | null =>
  (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Row) : null);
const fail = (): never => { throw new Error(STORE_ERROR); };
const iso = (ms: number): string => new Date(ms).toISOString();

export function createInboundServerStore(rpc: InboundRpc): InboundServerStore {
  async function call(fn: string, args: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const late = new Promise<never>((_, reject) => {
        timer = setTimeout(() => { controller.abort(); reject(new Error(STORE_ERROR)); }, Math.max(1, timeoutMs));
      });
      const answer = await Promise.race([
        Promise.resolve().then(() => rpc(fn, args, controller.signal)),
        late,
      ]);
      if (answer === null || typeof answer !== 'object' || answer.error) return fail();
      return answer.data;
    } catch {
      return fail();
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    async wake(i, timeoutMs) {
      const row = asRow(await call('phone_inbound_wake',
        { p_call_uuid: i.callUuid, p_from: i.from, p_now: iso(i.nowMs) }, timeoutMs));
      if (row?.status === 'claimed' && typeof row.machine_id === 'string') {
        return { status: 'claimed', machineId: row.machine_id };
      }
      if (row?.status === 'busy') return { status: 'busy' };
      if (row?.status === 'refused' || row?.status === 'invalid') return { status: 'refused' };
      return fail();
    },
    async claim(callUuid, timeoutMs) {
      const data = await call('phone_inbound_server_claim', { p_call_uuid: callUuid }, timeoutMs);
      if (data === null) return null;
      const row = asRow(data);
      if (typeof row?.machine_id !== 'string' || typeof row.phase !== 'string') return fail();
      return { machineId: row.machine_id, phase: row.phase };
    },
    async release(callUuid, timeoutMs) {
      await call('phone_inbound_server_release', { p_call_uuid: callUuid }, timeoutMs);
    },
    async post(i, timeoutMs) {
      const row = asRow(await call('phone_inbound_server_post', {
        p_machine_id: i.machineId, p_boot_id: i.bootId, p_event: i.event, p_code: i.code, p_ok: i.ok, p_now: iso(i.nowMs),
      }, timeoutMs));
      if (row?.status === 'unknown' || row?.status === 'stale') return { status: row.status };
      if (row?.status !== 'ok' || typeof row.phase !== 'string') return fail();
      const claim = asRow(row.claim);
      return {
        status: 'ok',
        phase: row.phase,
        sleep: row.sleep === true,
        claim: typeof claim?.call_uuid === 'string' && typeof claim.kind === 'string'
          ? { call_uuid: claim.call_uuid, kind: claim.kind } : null,
      };
    },
    async suspended(machineId, nowMs, timeoutMs) {
      return (await call('phone_inbound_server_suspended', { p_machine_id: machineId, p_now: iso(nowMs) }, timeoutMs)) === true;
    },
    async startRefused(machineId, status, nowMs, timeoutMs) {
      await call('phone_inbound_server_start_refused', { p_machine_id: machineId, p_status: status, p_now: iso(nowMs) }, timeoutMs);
    },
    async startAgain(machineId, callUuid, nowMs, timeoutMs) {
      return (await call('phone_inbound_server_start_again',
        { p_machine_id: machineId, p_call_uuid: callUuid, p_now: iso(nowMs) }, timeoutMs)) === true;
    },
    async sweepLease(owner, ttlSeconds, nowMs, timeoutMs) {
      const row = asRow(await call('claim_phone_sweep',
        { p_sweep: 'inbound_server', p_owner: owner, p_ttl_seconds: ttlSeconds, p_now: iso(nowMs) }, timeoutMs));
      if (row?.status === 'ok') return true;
      if (row?.status === 'held_by_other') return false;
      return fail();
    },
    async sweep(i, timeoutMs) {
      const data = await call('phone_inbound_server_sweep', {
        p_machines: i.machines.map((m) => ({ id: m.id, state: m.state })),
        p_mode: i.mode, p_fly_read_at: iso(i.flyReadAtMs), p_now: iso(i.nowMs),
      }, timeoutMs);
      if (!Array.isArray(data)) return fail();
      return data.flatMap((e) => {
        const row = asRow(e);
        return typeof row?.machine_id === 'string' && (row.action === 'start' || row.action === 'stop')
          ? [{ machineId: row.machine_id, action: row.action }] : [];
      });
    },
    async flyAuth(failed, nowMs, timeoutMs) {
      await call('phone_inbound_server_fly_auth', { p_failed: failed, p_now: iso(nowMs) }, timeoutMs);
    },
    async health(nowMs, timeoutMs) {
      return asRow(await call('phone_inbound_server_health', { p_now: iso(nowMs) }, timeoutMs)) as Record<string, unknown> | null
        ?? fail();
    },
    async pilotDigests(nowMs, timeoutMs) {
      const data = await call('phone_inbound_pilot_digests', { p_now: iso(nowMs) }, timeoutMs);
      if (!Array.isArray(data) || !data.every((d) => typeof d === 'string' && DIGEST_RE.test(d))) return fail();
      return data as string[];
    },
  };
}
