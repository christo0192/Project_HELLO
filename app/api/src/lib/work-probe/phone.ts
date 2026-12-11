/**
 * lib/work-probe/phone.ts: the phone part of the probe's answer and its strict reading (M045 S5b).
 *
 * Migration 0193 fills work_probe's reserved `phone` key with work_probe_phone(...): the halt
 * switch, the test gate, and one boolean per phone loop, each a copy of the WHERE of the read or
 * sweep it stands for (see the migration's header). It is read here exactly as answer.ts reads
 * the other groups: a missing key or a value of the wrong type makes the WHOLE answer unreadable,
 * which counts as a probe error (fail-safe 1). A partial answer is never half-used.
 *
 * Nothing here decides whether a call may be placed: the due pass still reads the halt itself and
 * admission decides every offer. The probe only says when a phone loop has something to look at.
 *
 * PRIVACY. Booleans and the halt reason (a closed vocabulary) only: no id, no number.
 */

/** The phone sweeps the probe reports on, as the SQL names them. */
export const PHONE_PROBE_SWEEPS = ['dayroll', 'sameday', 'orphansess', 'stranded', 'recstrand', 'partialfin'] as const;
export type PhoneProbeSweep = (typeof PHONE_PROBE_SWEEPS)[number];
/** The sweeps read only on the `full` probe (0193): their work waits behind a long grace. */
export const PHONE_FULL_PROBE_SWEEPS: readonly PhoneProbeSweep[] = ['dayroll', 'sameday', 'orphansess', 'stranded', 'recstrand'];

export interface PhoneProbeAnswer {
  controlPresent: boolean;
  halted: boolean;
  haltReason: string | null;
  testGate: boolean;
  dueExists: boolean;
  expiredAttemptLeases: boolean;
  appointmentsOverdue: boolean;
  /**
   * null: not looked at on this probe. The five long-grace sweeps (`PHONE_FULL_PROBE_SWEEPS`) are read
   * only on the once-a-minute `full` probe; on every other probe they answer "not looked at", which the
   * phone map reads as work that waits (neither a wake nor a "no"). `partialfin` is always a boolean.
   */
  sweeps: Readonly<Record<PhoneProbeSweep, boolean | null>>;
  liveAttempts: boolean;
}

/**
 * The knobs the phone keys need from the phone runtime's own configuration, so the probe and the
 * loops can never disagree (numbers only: the probe's request carries finite numbers only).
 */
export interface PhoneProbeParams {
  /** 1 when the due pass reads list_phone_due (PHONE_DUE_READ_MODE=dialable), else 0. */
  phone_due_dialable?: number;
  /** 1 while the M017 hold drops phone_parsing rows from the due read, else 0. */
  phone_exclude_phone_parsing?: number;
  phone_reconnect_backoff_seconds?: number;
  phone_partial_finalize_grace_seconds?: number;
  phone_reconcile_min_age_seconds?: number;
  phone_reconcile_lookback_seconds?: number;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const bool = (v: unknown): boolean | null => (typeof v === 'boolean' ? v : null);

/** Read the `phone` value of an answer, or null when it is missing, partial or of the wrong type. Never throws. */
export function parsePhoneProbeAnswer(raw: unknown): PhoneProbeAnswer | null {
  try {
    if (!isObj(raw)) return null;
    const controlPresent = bool(raw.control_present);
    const halted = bool(raw.halted);
    const reason = raw.halt_reason;
    const testGate = bool(raw.test_gate);
    const dueExists = bool(raw.due_exists);
    const expired = bool(raw.expired_attempt_leases);
    const overdue = bool(raw.appointments_overdue);
    const live = bool(raw.live_attempts);
    if (controlPresent === null || halted === null || testGate === null || dueExists === null
      || expired === null || overdue === null || live === null) return null;
    if (!(reason === null || typeof reason === 'string')) return null;
    if (!isObj(raw.sweeps)) return null;
    const sweeps = {} as Record<PhoneProbeSweep, boolean | null>;
    for (const name of PHONE_PROBE_SWEEPS) {
      const value = raw.sweeps[name];
      // null only for a full-probe sweep (not looked at on this probe); a missing key never.
      if (value === null && PHONE_FULL_PROBE_SWEEPS.includes(name)) {
        sweeps[name] = null;
        continue;
      }
      const v = bool(value);
      if (v === null) return null;
      sweeps[name] = v;
    }
    return {
      controlPresent,
      halted,
      haltReason: reason,
      testGate,
      dueExists,
      expiredAttemptLeases: expired,
      appointmentsOverdue: overdue,
      sweeps: Object.freeze(sweeps),
      liveAttempts: live,
    };
  } catch {
    return null;
  }
}
