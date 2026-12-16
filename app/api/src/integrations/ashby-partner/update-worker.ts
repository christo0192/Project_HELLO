/**
 * ashby-partner/update-worker.ts — the `ashby-partner-update` job handler (M042 part B, S6; design 5.3).
 *
 * ORDER, for one job `{ kind: 'update', assessment_id }`:
 *   0  `ASHBY_PARTNER_ENABLED` and `ASHBY_PARTNER_UPDATES_ENABLED` off -> defer (the runtime does not
 *      even claim the queue then).
 *   1  the assessment's connection (by the job's own id); every read and write after this one is
 *      scoped by that connection id.
 *   2  `partner_assessment_view`: gone -> done; connection `revoked` -> done, nothing sent.
 *   3  compute the view (view.ts; Christy's phone rows through view-phone.ts); nothing to send
 *      (cancelled by Ashby, or a settled phone row whose facts are no longer final: ruling R-B) ->
 *      done, an info line, no retry; no usable report link, or phone facts that do not parse -> defer
 *      1 h with an error line; its digest equals what Ashby was last told -> done.
 *   4  `updates_paused` -> defer 1 h.
 *   5  the key: source `none` -> defer 1 h and ONE alert (`hiku_ashby_key_missing`, raised only on the
 *      first failure since the last success); status `invalid` -> defer 1 h; `stored` -> opened with
 *      the sealing keys (missing or unreadable -> defer 1 h, one alert); `home_env` -> only while the
 *      custom integration's own write switches are on (else defer 1 h, no alert: that is the
 *      documented "stop all Ashby writes" rollback), with its `ASHBY_API_KEY` (missing -> one alert).
 *   6  send. ok -> record the view code, the digest and the time (`partner_update_record_sent`; a
 *      result or "not scored" also completes the assessment), mark a new key `ok`, then read the view
 *      again and send again if it changed meanwhile (at most three sends, then defer a minute).
 *   7  failures: 401/403 (or a permission code) -> the key is marked `invalid` (only if it is still
 *      the key that was used), the failure recorded, alert `hiku_ashby_key_invalid`, job ends; 429 ->
 *      defer by Retry-After (bounded 10 min); 5xx, timeout, network -> the queue retries with backoff,
 *      and on the job's last attempt the failure is recorded (`retry_exhausted`); any other answer ->
 *      the failure recorded, alert `hiku_ashby_update_rejected` with a sanitised code, job ends. The
 *      runtime's backstop queues a recorded failure again after an hour.
 *
 * LOGS. One `hiku_ashby_<outcome>` line per decision: a closed code, the view code, the HTTP status
 * and the first 8 hex of the assessment id. Never a body, a key, a name, an address or a link.
 */

import type { QueueJob } from '../../lib/queue/types.js';
import type { QueueHandler, QueueHandlerResult } from '../../lib/queue/runner.js';
import { createLogger, type LoggerDeps } from '../../lib/logger.js';
import type { AshbyPartnerUpdatesConfig } from './config.js';
import type { AshbyUpdateClient } from './ashby-update.js';
import { openAshbyKey } from './secrets.js';
import type { AshbyKeySource, PartnerUpdateStore } from './store.js';
import { ashbyUpdateRequest, ashbyViewDigest, computeAshbyView } from './view.js';

export const HIKU_UPDATE_QUEUE = 'ashby-partner-update';
export const HIKU_UPDATE_SWITCH_DEFER_SEC = 600;
export const HIKU_UPDATE_WAIT_DEFER_SEC = 3600;
export const HIKU_UPDATE_RATE_LIMIT_MAX_SEC = 600;
export const HIKU_UPDATE_MAX_SENDS = 3;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface HikuUpdateLogLine {
  level: 'info' | 'warn' | 'error';
  /** `update_sent`, `key_missing`, `key_invalid`, `update_rejected`, ... (closed). */
  outcome: string;
  code?: string;
  view?: string;
  /** First 8 hex of the assessment id. */
  assessment?: string;
  httpStatus?: number;
}

export type HikuUpdateWorkerStore = Pick<
  PartnerUpdateStore,
  'assessmentConnection' | 'readAssessmentView' | 'readKeyMaterial' | 'recordSent' | 'recordFailed' | 'setKeyStatus'
>;

export interface HikuUpdateWorkerDeps {
  store: HikuUpdateWorkerStore;
  /** `ASHBY_PARTNER_ENABLED`, read per job. */
  partnerEnabled: () => boolean;
  /** The update switch and the sealing keys, read per job. */
  updatesConfig: () => AshbyPartnerUpdatesConfig;
  /** The custom integration's "stop all Ashby writes" switches (config.ts copy), read per job. */
  homeWritesActive: () => boolean;
  /** `ASHBY_API_KEY` when usable, read per job. */
  homeApiKey: () => string | null;
  /** `R1_VERDICT_ALWAYS_ACTS`, read per job. */
  alwaysActs: () => boolean;
  /** `ASHBY_PARTNER_CALL_NOW_ENABLED` (0214), read per job. Absent: off, no Call now line (N20). */
  callNowEnabled?: () => boolean;
  /** WEB_ORIGIN, read per job. */
  webOrigin: () => string;
  client: AshbyUpdateClient;
  now: () => Date;
  log: (line: HikuUpdateLogLine) => void;
}

/** Logger-backed sink: closed values only (the logger allow-list drops anything else). */
export function hikuUpdateLogSink(loggerDeps?: LoggerDeps): (line: HikuUpdateLogLine) => void {
  const logger = createLogger('hiku-ashby-update', loggerDeps);
  return (line) => {
    logger[line.level]('unknown_event', {
      error_category: `hiku_ashby_${line.outcome}`,
      ...(line.code === undefined ? {} : { error_type: line.code }),
      ...(line.view === undefined ? {} : { phase: line.view }),
      ...(line.assessment === undefined ? {} : { rejection_reason: `assessment_${line.assessment}` }),
      ...(line.httpStatus === undefined ? {} : { http_status: line.httpStatus }),
    });
  };
}

function assessmentIdOf(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null;
  const p = payload as { kind?: unknown; assessment_id?: unknown };
  if (p.kind !== 'update' || typeof p.assessment_id !== 'string') return null;
  const id = p.assessment_id.toLowerCase();
  return UUID_RE.test(id) ? id : null;
}

function defer(reasonCode: string, delaySeconds: number): QueueHandlerResult {
  return { outcome: 'defer', reasonCode, delaySeconds };
}

type KeyAnswer =
  | { ok: true; apiKey: string; used: { source: AshbyKeySource; fingerprint: string | null }; keyStatus: string }
  | { ok: false; result: QueueHandlerResult };

export function createHikuUpdateHandler(deps: HikuUpdateWorkerDeps): QueueHandler {
  return async (job: QueueJob<unknown>): Promise<QueueHandlerResult> => {
    const assessmentId = assessmentIdOf(job.payload);
    if (assessmentId === null) {
      deps.log({ level: 'warn', outcome: 'update_bad_payload' });
      return;
    }
    const prefix = assessmentId.slice(0, 8);
    const finalAttempt = job.attempts >= job.maxAttempts;

    // 0. Switches.
    if (!deps.partnerEnabled() || !deps.updatesConfig().updatesEnabled) {
      deps.log({ level: 'info', outcome: 'update_deferred', code: 'switch_off', assessment: prefix });
      return defer('hiku_update_switch_off', HIKU_UPDATE_SWITCH_DEFER_SEC);
    }

    // 1. The connection of the job's own assessment.
    const connectionId = await deps.store.assessmentConnection(assessmentId);
    if (connectionId === null) {
      deps.log({ level: 'info', outcome: 'update_not_found', assessment: prefix });
      return;
    }

    /** Records a failure; true when it is the first since the last success (alert once). */
    const markFailed = async (): Promise<boolean> => {
      const answer = await deps.store.recordFailed(connectionId, assessmentId, deps.now().toISOString());
      return answer.status === 'ok' ? answer.first : false;
    };
    const keyProblem = async (outcome: string, code: string, view: string): Promise<KeyAnswer> => {
      const first = await markFailed();
      deps.log({ level: first ? 'error' : 'info', outcome, code, view, assessment: prefix });
      return { ok: false, result: defer(`hiku_update_${code}`, HIKU_UPDATE_WAIT_DEFER_SEC) };
    };

    const resolveKey = async (view: string, isHome: boolean): Promise<KeyAnswer> => {
      const material = await deps.store.readKeyMaterial(connectionId);
      if (material === null) throw new Error('hiku_update_key_read_error');
      if (material.source === 'none') return keyProblem('key_missing', 'key_none', view);
      if (material.status === 'invalid') {
        deps.log({ level: 'info', outcome: 'update_deferred', code: 'key_invalid', view, assessment: prefix });
        return { ok: false, result: defer('hiku_update_key_invalid', HIKU_UPDATE_WAIT_DEFER_SEC) };
      }
      const used = { source: material.source, fingerprint: material.fingerprint };
      if (material.source === 'home_env') {
        if (!isHome || !material.isHome) return keyProblem('key_missing', 'key_not_home', view);
        if (!deps.homeWritesActive()) {
          deps.log({ level: 'warn', outcome: 'update_deferred', code: 'home_writes_off', view, assessment: prefix });
          return { ok: false, result: defer('hiku_update_home_writes_off', HIKU_UPDATE_WAIT_DEFER_SEC) };
        }
        const apiKey = deps.homeApiKey();
        if (apiKey === null) return keyProblem('key_missing', 'home_key_missing', view);
        return { ok: true, apiKey, used, keyStatus: material.status };
      }
      const config = deps.updatesConfig();
      if (config.secretKey === null && config.secretKeyPrevious === null) return keyProblem('key_missing', 'sealing_key_missing', view);
      if (material.sealed === null) return keyProblem('key_missing', 'key_none', view);
      const opened = openAshbyKey(material.sealed, connectionId, { current: config.secretKey, previous: config.secretKeyPrevious });
      if (!opened.ok) return keyProblem('key_unreadable', opened.code, view);
      return { ok: true, apiKey: opened.key, used, keyStatus: material.status };
    };

    for (let sends = 0; ; ) {
      // 2. The view, scoped to the connection.
      const read = await deps.store.readAssessmentView(connectionId, assessmentId);
      if (read.status === 'not_found') {
        deps.log({ level: 'info', outcome: 'update_not_found', assessment: prefix });
        return;
      }
      if (read.status !== 'ok') throw new Error('hiku_update_view_error');
      const view = read.view;
      if (view.connection.status === 'revoked') {
        deps.log({ level: 'info', outcome: 'update_skipped', code: 'connection_revoked', assessment: prefix });
        return;
      }

      // 3. What Ashby should show now.
      const computed = computeAshbyView({
        view,
        alwaysActs: deps.alwaysActs(),
        webOrigin: deps.webOrigin(),
        callNow: deps.callNowEnabled?.() === true,
      });
      if (computed.body === null) {
        if (computed.code === 'report_link_unavailable') {
          deps.log({ level: 'error', outcome: 'update_deferred', code: 'report_link_unavailable', assessment: prefix });
          return defer('hiku_update_report_link', HIKU_UPDATE_WAIT_DEFER_SEC);
        }
        // 0213: phone facts that do not parse are never guessed at; the next read may parse.
        if (computed.code === 'phone_facts_unreadable') {
          deps.log({ level: 'error', outcome: 'update_deferred', code: 'phone_facts_unreadable', assessment: prefix });
          return defer('hiku_update_phone_facts', HIKU_UPDATE_WAIT_DEFER_SEC);
        }
        deps.log({ level: 'info', outcome: 'update_nothing_to_send', view: computed.code, assessment: prefix });
        return;
      }
      const digest = ashbyViewDigest(computed.body);
      if (digest === view.assessment.ashbyViewDigest) {
        if (sends === 0) deps.log({ level: 'info', outcome: 'update_unchanged', view: computed.code, assessment: prefix });
        return;
      }
      if (sends >= HIKU_UPDATE_MAX_SENDS) {
        deps.log({ level: 'warn', outcome: 'update_deferred', code: 'still_changing', view: computed.code, assessment: prefix });
        return defer('hiku_update_still_changing', 60);
      }

      // 4. The operator's pause.
      if (view.connection.updatesPaused) {
        deps.log({ level: 'info', outcome: 'update_deferred', code: 'paused', view: computed.code, assessment: prefix });
        return defer('hiku_update_paused', HIKU_UPDATE_WAIT_DEFER_SEC);
      }

      // 5. The key.
      const key = await resolveKey(computed.code, view.connection.isHome);
      if (!key.ok) return key.result;

      // 6. Send.
      const result = await deps.client.send(key.apiKey, ashbyUpdateRequest(computed.body, deps.now().getTime()));
      switch (result.kind) {
        case 'ok': {
          const recorded = await deps.store.recordSent({
            connectionId,
            assessmentId,
            viewCode: computed.code,
            viewDigest: digest,
            complete: computed.complete,
            now: deps.now().toISOString(),
          });
          if (recorded.status !== 'ok') {
            deps.log({ level: 'error', outcome: 'update_record_error', code: recorded.status, view: computed.code, assessment: prefix });
            throw new Error('hiku_update_record_error');
          }
          deps.log({ level: 'info', outcome: 'update_sent', view: computed.code, httpStatus: result.httpStatus, assessment: prefix });
          if (key.keyStatus !== 'ok') {
            try {
              await deps.store.setKeyStatus(connectionId, key.used, 'ok', deps.now().toISOString());
            } catch {
              deps.log({ level: 'warn', outcome: 'update_key_status_error', assessment: prefix });
            }
          }
          sends += 1;
          continue;
        }
        case 'auth': {
          let marked = false;
          try {
            marked = await deps.store.setKeyStatus(connectionId, key.used, 'invalid', deps.now().toISOString());
          } catch {
            marked = false;
          }
          await markFailed();
          deps.log({ level: 'error', outcome: 'key_invalid', code: marked ? 'marked_invalid' : 'key_changed', view: computed.code, httpStatus: result.httpStatus, assessment: prefix });
          return;
        }
        case 'rate_limited': {
          const wait = Math.min(HIKU_UPDATE_RATE_LIMIT_MAX_SEC, Math.max(1, result.retryAfterSec ?? 60));
          deps.log({ level: 'warn', outcome: 'update_deferred', code: 'rate_limited', view: computed.code, httpStatus: result.httpStatus, assessment: prefix });
          return defer('hiku_update_rate_limited', wait);
        }
        case 'unavailable': {
          const http = result.httpStatus === null ? {} : { httpStatus: result.httpStatus };
          if (finalAttempt) {
            await markFailed();
            deps.log({ level: 'error', outcome: 'update_failed', code: 'retry_exhausted', view: computed.code, ...http, assessment: prefix });
            return;
          }
          deps.log({ level: 'warn', outcome: 'update_retry', code: 'unavailable', view: computed.code, ...http, assessment: prefix });
          throw new Error('hiku_ashby_update_unavailable');
        }
        case 'rejected':
        case 'bad_response': {
          const first = await markFailed();
          const code = result.kind === 'rejected' ? result.code : 'bad_response';
          deps.log({ level: first ? 'error' : 'warn', outcome: 'update_rejected', code, view: computed.code, httpStatus: result.httpStatus, assessment: prefix });
          return;
        }
        default:
          throw new Error('hiku_update_unexpected_result');
      }
    }
  };
}
