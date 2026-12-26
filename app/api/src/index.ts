import * as http from 'node:http';
import { createApp } from './app.js';
import { env } from './lib/env.js';
import { createShutdownController } from './lib/shutdown.js';
import { createLogger } from './lib/logger.js';
import { logPhoneBundleApiProfile } from './lib/scorecards/phone-bundle.js';
import { logSchedulerModes } from './lib/scheduler-modes.js';
import { supabase } from './lib/supabase.js';
import { createAshbyRuntime } from './integrations/ashby/runtime.js';
import { createAshbyWorkers, type AshbyWorkers } from './integrations/ashby/runtime-workers.js';
import {
  registerAshbyScheduler,
  clearAshbySchedulerRegistration,
} from './integrations/ashby/runtime-health.js';
import {
  createRecordingRuntime,
  type RecordingRuntimeHandle,
} from './lib/recording/runtime.js';
import {
  registerRecordingRuntime,
  clearRecordingRuntimeRegistration,
} from './lib/recording/health.js';
import {
  createPhoneRuntime,
  type PhoneRuntimeHandle,
} from './lib/phone-runtime/index.js';
import {
  armPhoneRuntime,
  clearPhoneRuntimeRegistration,
  recordPhoneRuntimeStartFailure,
} from './lib/phone-runtime/health.js';
import {
  createWorkerOrchestrationRuntime,
  type WorkerOrchestrationRuntimeHandle,
} from './lib/worker-orchestration-runtime.js';
import {
  createFunnelRuntime,
  type FunnelRuntimeHandle,
} from './lib/funnel/runtime.js';
import {
  createCandidateFactsRuntime,
  type CandidateFactsRuntimeHandle,
} from './lib/candidate-facts/runtime.js';
import {
  createTaPriorityRuntime,
  type TaPriorityRuntimeHandle,
} from './lib/ta-priority/runtime.js';
import {
  createAccentAudioRuntime,
  type AccentAudioRuntimeHandle,
} from './lib/accent-audio/runtime.js';
import { inboundServerRuntime } from './integrations/livekit-phone-inbound/server/runtime.js';
import {
  createR1Runtime,
  createR1StorageRuntime,
  type R1RuntimeHandle,
  type R1StorageRuntimeHandle,
} from './lib/r1/runtime.js';
// The TA feedback worker's two Meet ids: the Meet config module owns every Meet variable.
import { readR1MeetAshbyIds } from './lib/r1/meet/config.js';
import {
  createAshbyPartnerRuntime,
  type AshbyPartnerRuntimeHandle,
} from './integrations/ashby-partner/runtime.js';
import { createWhatsappRuntime, type WhatsappRuntimeHandle } from './integrations/whatsapp/runtime.js';
import { loadWhatsappConfig, whatsappWebhookMissingNumberId } from './integrations/whatsapp/config.js';
import { stopSharedSourceQueue } from './integrations/whatsapp/source-queue.js';
// Call now (0214): the due loop reads the urgent queue only while this switch is on.
import { loadAshbyPartnerCallNowEnabled } from './integrations/ashby-partner/config.js';
// M064: the call-back line's press-1 urgent read runs only while the call-back line is active.
import { loadPlivoCallbackConfig } from './integrations/plivo-callback/config.js';
import { primePlivoCallbackAudio } from './integrations/plivo-callback/router.js';
import { questionPartsEnabled } from './lib/question-parts-jobs.js';
import { warmQuestionPartsCache } from './lib/question-parts-attach.js';
// M045 S4: the work probe (every *_PROBE switch off by default: nothing is built).
import { createWorkProbe, registerWorkProbe, workProbeLog, type WorkProbeHandle } from './lib/work-probe/index.js';
// M047: Ask Hiku (HIKU_ENABLED off by default: nothing is built).
import { createHikuRuntime, type HikuRuntimeHandle } from './lib/hiku/runtime.js';

const startupLogger = createLogger('startup');

// ── Ask Hiku runtime (disabled by default) ───────────────────────────────────
// Its own try/catch, built BEFORE the app because the app mounts /api/hiku only when it exists.
// `createHikuRuntime` returns null unless HIKU_ENABLED is exactly "true", so with the shipped default
// nothing is constructed (no store, engine, driver, timer or loop) and createApp is given null: the
// API is exactly what it was. A failure to build it must never prevent the API from serving; the
// routes then stay unmounted (404), which is the safe direction.
let hikuRuntime: HikuRuntimeHandle | null = null;
try {
  hikuRuntime = createHikuRuntime({ supabase: supabase as never, port: env.port });
} catch {
  // Sanitized: the error is not logged verbatim because it can carry config text.
  startupLogger.warn('unknown_event', { error_category: 'hiku_runtime_start_failed' });
  hikuRuntime = null;
}

const app = createApp({ hiku: hikuRuntime });
const server = http.createServer(app);

const shutdown = createShutdownController({ graceMs: env.shutdownGraceMs });

// ── Ashby runtime (disabled by default) ──────────────────────────────────────
// `createAshbyRuntime` returns null unless ASHBY_INTEGRATION_ENABLED, a usable
// ASHBY_WEBHOOK_SECRET, ASHBY_RUNTIME_ENABLED, and ASHBY_API_KEY are ALL set.
// With the shipped defaults nothing is constructed: no client, no timer, no DB
// poll, no network. Deploying this build changes nothing about the running API.
//
// The runtime is BUILT here but the scheduler is STARTED inside the listen
// callback below, so background polling only begins once the process is
// actually serving. (An earlier revision started it before `listen`; the
// handoff described the corrected order, so the code now matches the claim.)
let ashbyWorkers: AshbyWorkers | null = null;
try {
  const runtime = createAshbyRuntime({ supabase: supabase as never, taFeedbackMeetIds: readR1MeetAshbyIds() });
  if (runtime) {
    ashbyWorkers = createAshbyWorkers({ runtime });
  }
} catch {
  // A misconfigured runtime must never prevent the API from serving HTTP.
  // Sanitized: the error is not logged verbatim because it can carry config text.
  startupLogger.warn('unknown_event', { error_category: 'ashby_runtime_start_failed' });
  ashbyWorkers = null;
}

// ── The question-parts derivation runs on the Ashby runtime's `questions`
// runner. With QUESTION_PARTS_AUTO=on but that runtime not started (one of
// ASHBY_INTEGRATION_ENABLED / ASHBY_WEBHOOK_SECRET / ASHBY_RUNTIME_ENABLED /
// ASHBY_API_KEY missing), saves still queue jobs but nothing works them out:
// say so once, plainly, at start-up. Calls are unaffected (no parts = today).
if (questionPartsEnabled() && ashbyWorkers === null) {
  startupLogger.warn('unknown_event', {
    error_category: 'question_parts_host_not_started',
    error_type: 'ashby_runtime_off',
  });
}

// ── Recording finalization runtime (disabled by default) ─────────────────────
// Built in its OWN try/catch, from its OWN gate, with no reference to the
// Ashby branch above. That independence is the point: the deployment this
// repair exists for has the Ashby runtime paused, and a session whose
// recording never finalized must still converge there. A failure of either
// runtime must not prevent the other from starting, and neither may prevent
// the API from serving HTTP.
let recordingRuntime: RecordingRuntimeHandle | null = null;
try {
  recordingRuntime = createRecordingRuntime();
} catch {
  // Sanitized: the error is not logged verbatim because it can carry config text.
  startupLogger.warn('unknown_event', { error_category: 'recording_runtime_start_failed' });
  recordingRuntime = null;
}

// ── Phone runtime (disabled by default) ──────────────────────────────────────
// A THIRD independent try/catch, for the same reason the recording runtime has
// its own: three lanes, three gates, and no lane may prevent another — or the
// API — from starting.
//
// The gate is BOTH `PHONE_SCREENING_ENABLED` and `PHONE_RUNTIME_ENABLED`, and
// with the shipped defaults both are false, so `createPhoneRuntime` returns
// null and nothing is constructed: no runner, no scheduler, no timer, no DB
// poll, no LiveKit object and no call. This build changes nothing about a
// running deployment until an operator turns two switches on deliberately.
let phoneRuntime: PhoneRuntimeHandle | null = null;
try {
  phoneRuntime = createPhoneRuntime({
    callNowEnabled: () => loadAshbyPartnerCallNowEnabled(),
    // M053: the WhatsApp "Call me now" taps join the urgent read while the
    // WhatsApp tap env switch is on (read per due pass; default off).
    waTapEnabled: () => loadWhatsappConfig(process.env).tapEnabled,
    // M063: the WhatsApp booked-call urgent read, only while WHATSAPP_BOOK_ENABLED is on.
    waBookEnabled: () => loadWhatsappConfig(process.env).bookEnabled,
    // M064: the call-back line's press-1 urgent read, only while the call-back line is active.
    callbackEnabled: () => loadPlivoCallbackConfig(process.env).active,
  });
} catch {
  // Sanitized: the error is not logged verbatim because it can carry config text.
  startupLogger.warn('unknown_event', { error_category: 'phone_runtime_start_failed' });
  phoneRuntime = null;
  // ...and RECORDED, not only logged. Without this the health surface reports
  // `enabled: false` with no degrade reason — identical to a machine where an
  // operator deliberately left both switches off. On a fleet where the flags
  // ARE on, that is a false negative on the surface's most important question,
  // and a log line on one replica is not a signal anybody is watching.
  recordPhoneRuntimeStartFailure();
}

// ── On-demand worker orchestration reaper (disabled by default) ───────────────
// A FOURTH independent try/catch. `createWorkerOrchestrationRuntime` returns null
// unless `WORKER_ORCHESTRATION` is true, so with the shipped default nothing is
// constructed: no scheduler, no timer, no Fly client, no DB poll. It arms two
// loops — a prompt terminal-release pass and the reaper backstop — that together
// enforce invariant I2 (never leave a machine started without a live session).
// A failure to construct it must never prevent the API — or the other three
// runtimes — from serving.
let workerOrchestrationRuntime: WorkerOrchestrationRuntimeHandle | null = null;
try {
  workerOrchestrationRuntime = createWorkerOrchestrationRuntime();
} catch {
  // Sanitized: the error is not logged verbatim because it can carry config text.
  startupLogger.warn('unknown_event', {
    error_category: 'worker_orchestration_runtime_start_failed',
  });
  workerOrchestrationRuntime = null;
}

// ── Funnel observability runtime (disabled by default) ───────────────────────
// A FIFTH independent try/catch, same rule as the four above: its own gate
// (`FUNNEL_OBSERVABILITY_ENABLED`), so `createFunnelRuntime` returns null with
// the shipped default and constructs nothing — no scheduler, no timer, no DB
// call. It only recomputes a DERIVED rollup, so a failure to build it must
// never prevent the API — or any other runtime — from serving.
let funnelRuntime: FunnelRuntimeHandle | null = null;
try {
  funnelRuntime = createFunnelRuntime();
} catch {
  // Sanitized: the error is not logged verbatim because it can carry config text.
  startupLogger.warn('unknown_event', { error_category: 'funnel_runtime_start_failed' });
  funnelRuntime = null;
}

// ── Candidates list read model (M045 S9; off by default) ──────────────────────
// Its own gate (`CANDIDATE_LIST_MODE`): with the default `legacy`, createCandidateFactsRuntime
// returns null and constructs nothing — no scheduler, no timer, no DB call. With `shadow` or
// `server` it refreshes the stored list facts and runs the hourly drift check. A failure to build it
// must never prevent the API, or any other runtime, from serving.
let candidateFactsRuntime: CandidateFactsRuntimeHandle | null = null;
try {
  candidateFactsRuntime = createCandidateFactsRuntime();
} catch {
  // Sanitized: the error is not logged verbatim because it can carry config text.
  startupLogger.warn('unknown_event', { error_category: 'candidate_facts_runtime_start_failed' });
  candidateFactsRuntime = null;
}

// TA priority agent (M058, migration 0244; off by default). Its own gate (`TA_PRIORITY_ENABLED`): off,
// createTaPriorityRuntime returns null and constructs nothing: no scheduler, no timer, no DB call. On, it
// ranks TA-pending candidates of the allowlisted jobs for manual review every 10 minutes, writing only its
// own side table. A failure to build it must never prevent the API, or any other runtime, from serving.
let taPriorityRuntime: TaPriorityRuntimeHandle | null = null;
try {
  taPriorityRuntime = createTaPriorityRuntime();
} catch {
  // Sanitized: the error is not logged verbatim because it can carry config text.
  startupLogger.warn('unknown_event', { error_category: 'ta_priority_runtime_create_failed' });
  taPriorityRuntime = null;
}

// Accent listening agent (M060, migration 0245). Its own gate (`ACCENT_AUDIO_ENABLED`, plus the scorer's URL and
// token): off or not configured, createAccentAudioRuntime returns null and constructs nothing: no scheduler, no
// timer, no DB or scorer call. On, it sends the consented phone recordings of TA-pending candidates to the private
// accent scorer and stores one result per candidate in its own side table. A failure to build it must never prevent
// the API, or any other runtime, from serving.
let accentAudioRuntime: AccentAudioRuntimeHandle | null = null;
try {
  accentAudioRuntime = createAccentAudioRuntime();
} catch {
  // Sanitized: the error is not logged verbatim because it can carry config text.
  startupLogger.warn('unknown_event', { error_category: 'accent_audio_runtime_create_failed' });
  accentAudioRuntime = null;
}

// ── R1 queue runtime (disabled by default) ────────────────────────────────────
// A SIXTH independent try/catch, same rule as the five above. `createR1Runtime` returns
// null unless `R1_ENABLED` is exactly "true", so with the shipped default nothing is
// constructed: no runner, no scheduler, no timer, no DB poll, no provider call. It hosts
// R1's own queue (`r1.assessment`) and its status loop, entirely separate from the phone
// runtime. A failure to build it must never prevent the API, or any other runtime, from
// serving.
let r1Runtime: R1RuntimeHandle | null = null;
try {
  r1Runtime = createR1Runtime();
} catch {
  // Sanitized: the error is not logged verbatim because it can carry config text.
  startupLogger.warn('unknown_event', { error_category: 'r1_runtime_start_failed' });
  r1Runtime = null;
}

// ── R1 recording lane on its own (disabled by default) ─────────────────────────
// A SEVENTH independent try/catch. Erasing a withdrawn candidate's recording, the 90-day retention
// sweep and finishing a recording in flight are privacy obligations, so `R1_ENABLED` (the switch
// an operator flips in an R1 incident) must not stop them. `createR1Runtime` hosts that lane but
// returns null with the switch off; then this builds the lane alone. It is built only when the full
// runtime is absent (they never run together), and `createR1StorageRuntime` itself returns null
// until the R2 recording secrets are configured, so with the shipped default nothing is constructed.
let r1StorageRuntime: R1StorageRuntimeHandle | null = null;
if (!r1Runtime) {
  try {
    r1StorageRuntime = createR1StorageRuntime();
  } catch {
    // Sanitized: the error is not logged verbatim because it can carry config text.
    startupLogger.warn('unknown_event', { error_category: 'r1_storage_runtime_start_failed' });
    r1StorageRuntime = null;
  }
}

// ── Ashby partner runtime: the HIKU invitation mail and the status back to Ashby (disabled by default)
// An EIGHTH independent try/catch, same rule as the ones above. `createAshbyPartnerRuntime`
// returns null unless `ASHBY_PARTNER_ENABLED` is exactly "true", so with the shipped defaults nothing
// is constructed: no runner, no scheduler, no timer, no DB poll, no provider or Ashby call. With that
// switch alone it only works phone stops Ashby asked for; it claims the `ashby-partner-mail` and
// `ashby-partner-update` queues each only while its own switch is on.
// A failure to build it must never prevent the API, or any other runtime, from serving.
let ashbyPartnerRuntime: AshbyPartnerRuntimeHandle | null = null;
try {
  ashbyPartnerRuntime = createAshbyPartnerRuntime();
} catch {
  // Sanitized: the error is not logged verbatim because it can carry config text.
  startupLogger.warn('unknown_event', { error_category: 'ashby_partner_runtime_start_failed' });
  ashbyPartnerRuntime = null;
}

// ── WhatsApp before Christy's calls (M050, disabled by default) ─────────────
// Its own try/catch, same rule as the ones above. `createWhatsappRuntime` returns null unless
// WHATSAPP_ENABLED is true or a sender or the webhook secrets are configured, so with the shipped
// defaults nothing is constructed: no loop, no timer, no query, no Meta call.
let whatsappRuntime: WhatsappRuntimeHandle | null = null;
try {
  // F14: an app secret with no phone number id keeps the webhook dark; say so once, as a code.
  if (whatsappWebhookMissingNumberId(loadWhatsappConfig(process.env))) {
    startupLogger.warn('unknown_event', { error_category: 'whatsapp_webhook_no_number_id' });
  }
  whatsappRuntime = createWhatsappRuntime();
} catch {
  startupLogger.warn('unknown_event', { error_category: 'whatsapp_runtime_start_failed' });
  whatsappRuntime = null;
}

// ── M045 S4: the work probe (disabled by default) ────────────────────────────
// A NINTH independent try/catch. `createWorkProbe` returns null unless one of ASHBY_PROBE, R1_PROBE,
// RECORDING_PROBE, WORKER_ORCH_PROBE or PHONE_PROBE is exactly `on` in a runtime that was built, so with the
// shipped defaults nothing is constructed: no loop, no timer, no request. Built after the runtimes
// whose gates it drives, started after them, stopped BEFORE them. If it cannot be built, every gate
// is put in its degraded fallback, so each runtime keeps today's cadence.
let workProbe: WorkProbeHandle | null = null;
const probeGates = [
  ashbyWorkers?.probeGate,
  recordingRuntime?.probeGate,
  workerOrchestrationRuntime?.probeGate,
  r1Runtime?.probeGate ?? r1StorageRuntime?.probeGate,
  // M045 S5b: the phone loops (PHONE_PROBE, default off: null, nothing built).
  phoneRuntime?.probeGate,
];
try {
  workProbe = createWorkProbe({
    gates: probeGates,
    rpc: (body) => supabase.rpc('work_probe', body),
    log: workProbeLog,
  });
} catch {
  // Sanitized: the error is not logged verbatim because it can carry config text.
  startupLogger.warn('unknown_event', { error_category: 'work_probe_start_failed' });
  workProbe = null;
  for (const gate of probeGates) gate?.setDegraded(true);
}

server.listen(env.port, () => {
  // Fix round 2 (G1): warm the auto-question-parts cache off the request path,
  // so a call start serves the parts from memory. No-op with the switch off;
  // never throws; one `question_parts_cache_warm` line.
  void warmQuestionPartsCache();
  // M064 O3: start the call-back line's clip probe and its 4-minute refresh
  // now, so the first caller after a deploy hears the recorded voice. Off:
  // one config read, no log, no timer, no fetch. It never throws; the guard
  // is belt and braces so start-up can never be affected.
  try {
    primePlivoCallbackAudio();
  } catch {
    // nothing: the routes still start a probe round on first use
  }
  if (recordingRuntime) {
    recordingRuntime.scheduler.start();
    // Register the LIVE scheduler so /api/recordings/health reports real tick
    // bookkeeping rather than configuration. Process-local by design; the
    // fleet-wide signal is the durable backlog the same route reads from the DB.
    registerRecordingRuntime(recordingRuntime);
  }
  if (ashbyWorkers) {
    ashbyWorkers.scheduler.start();
    // Register the LIVE scheduler so the Mission Control health surface reports
    // real tick bookkeeping instead of configuration. The registry is
    // process-local by design; the fleet-wide signal is the durable backlog.
    registerAshbyScheduler(ashbyWorkers.scheduler, ashbyWorkers.loopIntervalsMs);
  }
  if (phoneRuntime) {
    // ── ARMING IS GUARDED TOO, NOT ONLY CONSTRUCTION ────────────────────
    // `scheduler.start()` then `registerPhoneRuntime` used to sit here bare.
    // A throw from `start()` — a metric-name collision from the derived loop
    // set, a timer failure — skipped the registration, left `start_failed`
    // false, and published `enabled: false` with NO degrade reason on a fleet
    // where both switches are ON: the exact false negative the construction
    // guard above exists to close, left open one line later. The throw also
    // escaped this callback, where nothing catches it.
    //
    // `armPhoneRuntime` does both steps in the right order, records the
    // failure on the health surface, and never throws. It lives in
    // `health.ts` because a composition root cannot be unit-tested — this
    // file opens a socket on import — and an arming provable only by
    // grepping this file is an arming with no test.
    if (!armPhoneRuntime(phoneRuntime)) {
      // Sanitized: the error is not logged verbatim because it can carry
      // config text. The DURABLE signal is `start_failed` on the health
      // surface, which `armPhoneRuntime` has already set.
      startupLogger.warn('unknown_event', { error_category: 'phone_runtime_arm_failed' });
    }
  }
  if (workerOrchestrationRuntime) {
    // Only present when WORKER_ORCHESTRATION is on (construction returned null
    // otherwise). Start the reaper + terminal-release loops now that the process
    // is serving, mirroring the recording/ashby runtimes.
    workerOrchestrationRuntime.scheduler.start();
  }
  if (funnelRuntime) {
    // Only present when FUNNEL_OBSERVABILITY_ENABLED is on. Start the single
    // rollup-refresh loop now that the process is serving, mirroring the others.
    funnelRuntime.scheduler.start();
  }
  if (candidateFactsRuntime) {
    // Only present when CANDIDATE_LIST_MODE is shadow or server.
    candidateFactsRuntime.scheduler.start();
  }
  if (taPriorityRuntime) {
    // Only present when TA_PRIORITY_ENABLED is on. The runtime itself holds off its first pass for 120 s.
    taPriorityRuntime.scheduler.start();
  }
  if (accentAudioRuntime) {
    // Only present when ACCENT_AUDIO_ENABLED is on and the scorer is configured. It holds off its first pass for 120 s.
    accentAudioRuntime.scheduler.start();
  }
  if (r1Runtime) {
    // Only present when R1_ENABLED is on. Start the assessment queue loop and the
    // pending-reject status loop now that the process is serving.
    r1Runtime.scheduler.start();
  }
  if (r1StorageRuntime) {
    // Only present when R1_ENABLED is off AND the R2 recording secrets are set: the recording
    // lane's finalize / erase / retention loops, which an env kill switch never stops.
    r1StorageRuntime.scheduler.start();
  }
  if (ashbyPartnerRuntime) {
    // Only present when ASHBY_PARTNER_ENABLED and the mail or the updates switch are on: the queue
    // loop over both partner queues, the invitation expiry loop and, with updates on, the reconcile.
    ashbyPartnerRuntime.scheduler.start();
  }
  if (whatsappRuntime) {
    // Only present when WhatsApp is configured (M050): sender, reconcile and chat loops.
    whatsappRuntime.scheduler.start();
  }
  if (hikuRuntime) {
    // Only present when HIKU_ENABLED is on: the sweeper loop (lapsed turns, unknown tool calls,
    // expired cards) every 30 s.
    hikuRuntime.scheduler.start();
  }
  try {
    // M065: the inbound call server's sweep and pilot list. No loop at all without PHONE_INBOUND_SERVER_APP.
    // Not tied to the dialler: a machine left awake must be seen whatever else is switched on or off.
    inboundServerRuntime().start();
  } catch {
    startupLogger.warn('unknown_event', { error_category: 'inbound_server_start_failed' });
  }
  if (workProbe) {
    // M045 S4: only present when a probe switch is on. Started after the runtimes it wakes, and
    // registered for the staff health surface (Ashby Mission Control health, `workProbe`).
    workProbe.start();
    registerWorkProbe(workProbe);
  }
  startupLogger.info('startup_listen', {
    port: env.port,
    model: env.deepseekModel,
    schema: env.supabaseSchema,
  });
  // M036 S11: the phone bundle profile of this process (content-free; no behaviour change).
  logPhoneBundleApiProfile(startupLogger);
  // M045 S3: the effective scheduler / wake / drain modes and knobs (no secrets).
  logSchedulerModes(startupLogger);
});

// REL-08: register SIGTERM/SIGINT handler; exit with code from drain result.
// The Ashby scheduler is stopped BEFORE exiting so in-flight leased work either
// completes or is failed under its lease — never abandoned holding a lease.
// `lib/shutdown.ts` exposes no drain hook, so the sequencing lives here rather
// than widening that module (and its dedicated suite).
shutdown.boot(server).then(async (code) => {
  try {
    // M067 Sources: first and quick (at most 5 s), before the slower stops can use up the time a deploy allows.
    // What waits or is being read is marked "interrupted", so staff see it at once and can add it again.
    await stopSharedSourceQueue();
  } catch {
    // Never let a stop failure change the process exit code.
  }
  if (workProbe) {
    try {
      // M045 S4: FIRST, so no probe wake reaches a runtime once its stop has begun. It holds no
      // lease, row or lock; an in-flight probe (one read) is awaited.
      await workProbe.stop();
    } catch {
      // Never let a stop failure change the process exit code.
    }
  }
  if (ashbyWorkers) {
    try {
      clearAshbySchedulerRegistration();
      await ashbyWorkers.stop();
    } catch {
      // Never let a worker-stop failure change the process exit code.
    }
  }
  if (phoneRuntime) {
    try {
      clearPhoneRuntimeRegistration();
      // Stopped in its own try, like the others. An in-flight `phone.dial`
      // claim either completes or fails UNDER ITS LEASE; an abandoned queue
      // lease is recovered by `reclaim_expired_jobs`, and an abandoned ATTEMPT
      // lease by `reclaim_phone_attempt_leases`, on any machine.
      await phoneRuntime.stop();
    } catch {
      // Never let a worker-stop failure change the process exit code.
    }
  }
  if (recordingRuntime) {
    try {
      clearRecordingRuntimeRegistration();
      // Stopped independently of the Ashby workers, and in its own try: a
      // finalize job in flight either completes or fails UNDER ITS LEASE, and
      // an abandoned lease is recovered by the reclaim loop on any machine.
      await recordingRuntime.stop();
    } catch {
      // Never let a worker-stop failure change the process exit code.
    }
  }
  if (workerOrchestrationRuntime) {
    try {
      // Stopped in its own try, like the others. A reap/terminal-release pass
      // in flight either completes or is dropped mid-loop; either way the next
      // process's loops (and the grace-based reaper) recover any machine left
      // started, so an interrupted sweep leaks nothing durable.
      await workerOrchestrationRuntime.stop();
    } catch {
      // Never let a worker-stop failure change the process exit code.
    }
  }
  if (funnelRuntime) {
    try {
      // Stopped in its own try, like the others. The refresh RPC is idempotent
      // and advisory-locked, so an interrupted recompute leaves the rollup
      // consistent and the next tick simply recomputes the window again.
      await funnelRuntime.stop();
    } catch {
      // Never let a worker-stop failure change the process exit code.
    }
  }
  if (candidateFactsRuntime) {
    try {
      // Stopped in its own try, like the others. A refresh pass cut short leaves its claimed marks
      // to their lease (120 s); any machine claims them again after it.
      await candidateFactsRuntime.stop();
    } catch {
      // Never let a worker-stop failure change the process exit code.
    }
  }
  try {
    // Stopped in its own try, like the others. A sweep cut short is taken up from the row by the next pass
    // on any machine.
    await inboundServerRuntime().stop();
  } catch {
    // Never let a stop failure change the process exit code.
  }
  if (taPriorityRuntime) {
    try {
      // Stopped in its own try, like the others. A pass cut short writes nothing (or a whole store
      // call); the next pass on any machine repairs the rows.
      await taPriorityRuntime.stop();
    } catch {
      // Never let a worker-stop failure change the process exit code.
    }
  }
  if (accentAudioRuntime) {
    try {
      // Stopped in its own try, like the others. The scorer request in flight is aborted at once; that candidate's
      // claim lapses and any machine takes it again on a later pass.
      await accentAudioRuntime.stop();
    } catch {
      // Never let a worker-stop failure change the process exit code.
    }
  }
  if (r1Runtime) {
    try {
      // Stopped in its own try, like the others. An in-flight `r1.assessment` claim either
      // completes or fails UNDER ITS LEASE (the scorer is idempotent per session), and an
      // abandoned lease is recovered by the reclaim sweep on any machine.
      await r1Runtime.stop();
    } catch {
      // Never let a worker-stop failure change the process exit code.
    }
  }
  if (r1StorageRuntime) {
    try {
      // Stopped in its own try, like the others. A finalize / erase / sweep job in flight either
      // completes or fails UNDER ITS LEASE, and every step of each is idempotent and retried.
      await r1StorageRuntime.stop();
    } catch {
      // Never let a worker-stop failure change the process exit code.
    }
  }
  if (hikuRuntime) {
    try {
      // Stopped in its own try, like the others. Turns still running here lose their lease and the
      // sweeper on another machine closes them with a notice (R26, R29).
      await hikuRuntime.stop();
    } catch {
      // Never let a stop failure change the process exit code.
    }
  }
  if (ashbyPartnerRuntime) {
    try {
      // Stopped in its own try, like the others. A mail job in flight either settles or fails UNDER
      // ITS LEASE; a retry carries the same provider idempotency key, so nothing is sent twice.
      await ashbyPartnerRuntime.stop();
    } catch {
      // Never let a worker-stop failure change the process exit code.
    }
  }
  if (whatsappRuntime) {
    try {
      await whatsappRuntime.stop();
    } catch {
      // Never let a worker-stop failure change the process exit code.
    }
  }
  process.exit(code);
});
