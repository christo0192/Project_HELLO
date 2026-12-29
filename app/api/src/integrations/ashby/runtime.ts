/**
 * ashby/runtime.ts — the production composition root.
 *
 * Before this file, `createAshbyClient`, `createWorkflowStores`,
 * `createMappingResolver`, `createCheckpointStore`, `createAshbySignalQueue`
 * and `createPinnedHttpsTransport` were exported, tested, and NEVER constructed
 * in a running process. This is the single place that builds them.
 *
 * FAIL-CLOSED CONSTRUCTION: `createAshbyRuntime` returns `null` unless the
 * integration master switch, a usable webhook secret, the independent runtime
 * flag, AND an API key are all present. Returning null — rather than building
 * a client with an empty key and failing later — is deliberate: with the
 * defaults, no client object exists, no timer is armed, and no DB or network
 * call is ever issued. That is what makes merging this PR a no-op for the
 * running deployment.
 *
 * SECURITY: the API key is read once, handed to the AshbyClient constructor,
 * and never stored on the returned object, logged, or serialized. The resume
 * host allowlist is EMPTY by default, so `UrlPolicy.allowlistEnabled` stays
 * false and every resume fetch fails closed with `allowlist_disabled`.
 */

import { lookup } from 'node:dns/promises';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createAshbyClient, type AshbyClient } from './client.js';
import { createMetadataLogger } from './logging.js';
import {
  loadAshbyConfig,
  loadAshbyRuntimeConfig,
  isAshbyRuntimeActive,
  isAshbyReadOnlyProbeActive,
  type AshbyIntegrationConfig,
  type AshbyRuntimeConfig,
  type TaFeedbackMeetIds,
} from './config.js';
import { createReceiptStore, createCheckpointStore, createMappingResolver, createEnabledMappingLoader, createAshbySignalQueue, createExplicitImportAuthorizer, createSnapshotApplicationAuthorizer } from './stores.js';
import { createWorkflowStores, createMissionControlStore, type MissionControlStore } from './workflow-stores.js';
import { createPinnedHttpsTransport } from './resume-transport.js';
import { fetchEphemeralResume } from './resume-fetch.js';
import type { UrlPolicy } from './ssrf.js';
import { PARSE_CLASSIFIER } from './resume-ingestion.js';
import type { IngestionPorts, ParseOutput, StructuredResume } from './resume-ingestion.js';
import type { RuntimeWorkflowStores, ResolvedMapping } from './orchestration.js';
import type { MappingResolver } from './signal-worker.js';
import type { MaterializationStore, MaterializationMapping } from './materialize.js';
import type { ReceiptStore, CheckpointStore, EnabledMappingLoader } from './ports.js';
import type { Queue } from '../../lib/queue/index.js';
import { classifyScanStatus, resolveScanner, sharedClamScanGate } from '../../lib/malware-scanner.js';
import { guardUpload, UploadGuardError } from '../../lib/upload-guard.js';
import { createResumeParserPool, parseInScannersPlace, type ResumeParserPool } from '../../lib/resume-parser-pool.js';
import { fallbackParseResumeText } from '../../lib/resume-fallback.js';
import { toCandidateColumns, MODEL_STRUCTURER_VERSION } from '../../lib/candidate-phone.js';
import {
  structureResumeWithModelDetailed,
  mergeStructuredResume,
  defaultResumeModelRunner,
  type ResumeModelRunner,
  type ResumeModelFailureCategory,
} from '../../lib/resume-structurer.js';
import { createLogger } from '../../lib/logger.js';
import { createProgressStore, type ProgressStore } from './progress-worker.js';
import { createTaFeedbackStore, type TaFeedbackStore } from './ta-feedback-worker.js';
import { createProgressNudgeStore, type ProgressNudgeStore } from './progress-nudge.js';
import { ashbyRoutingLanesEnabled, createAshbyRoutingPorts, resolveShellRole, type AshbyRoutingPorts } from './routing-lanes.js';

/** Version tags recorded as ingestion provenance (never PII). */
export const ASHBY_EXTRACTOR_VERSION = 'ashby-ephemeral-1';

/**
 * The fallback-observability logger. Component-scoped so the one line the
 * degraded branch emits is greppable in isolation.
 */
const resumeModelFallbackLogger = createLogger('ashby-resume-structurer');

/** The minimal shape the fallback emitter needs — injectable for tests. */
export interface ResumeModelFallbackLog {
  warn(event: 'unknown_event', meta: { error_category: string; error_type: string }): void;
}

/**
 * Emit ONE structured line for a résumé that silently degraded to the
 * deterministic extractor (RCA 2026-09-07: one of three identical résumés
 * fell back with no trace of why).
 *
 * CATEGORY ONLY, never content: `error_type` carries the sanitized machine
 * code from the structurer (`timeout`, `protocol:502`, `parse_error`,
 * `shape_rejected`, `circuit_open`, `slot_timeout`, …) — a closed set that by
 * construction holds no résumé text, no model echo, no PII. The underlying
 * allowlist logger would drop anything else anyway; this function simply never
 * offers it more.
 */
export function emitResumeModelFallback(
  category: ResumeModelFailureCategory,
  log: ResumeModelFallbackLog = resumeModelFallbackLogger,
): void {
  try {
    log.warn('unknown_event', {
      error_category: 'resume_model_fallback',
      error_type: category,
    });
  } catch {
    // Observability must never fail an ingestion.
  }
}

/**
 * Emit ONE line when the model named a callable number that is not in the
 * resume, so the number was dropped. A fixed code only: never the number, the
 * text or an id. It exists to be counted: more than a few in a hundred
 * resumes means the comparison is refusing real numbers and should be looked at.
 */
export function emitResumePhoneNotInText(log: ResumeModelFallbackLog = resumeModelFallbackLogger): void {
  try {
    log.warn('unknown_event', {
      error_category: 'resume_phone_not_in_text',
      error_type: 'number_dropped',
    });
  } catch {
    // Observability must never fail an ingestion.
  }
}

/**
 * The DETERMINISTIC structurer tag — the regex extractor, and NOT on the
 * dialable allowlist in `lib/candidate-phone.ts`.
 *
 * Still the tag for every parse where the model produced no usable answer, so
 * a provider outage degrades to exactly the pre-model behaviour: fields are
 * still extracted, the candidate is still populated, and nothing becomes
 * dialable. The name is unchanged so existing rows keep their meaning.
 */
export const ASHBY_STRUCTURER_VERSION = 'deterministic-fallback-1';

/** Bounded text length persisted with an Ashby-originated resume row. */
const MAX_TEXT_PERSIST = 50_000;

export interface AshbyRuntime {
  config: AshbyIntegrationConfig;
  runtimeConfig: AshbyRuntimeConfig;
  client: AshbyClient;
  queue: Queue;
  stores: RuntimeWorkflowStores;
  receipts: ReceiptStore;
  checkpoints: CheckpointStore;
  missionControl: MissionControlStore;
  materialization: MaterializationStore;
  /** Current per-job mapping activity (status + AI stage) for the signal gate. */
  mappings: MappingResolver;
  /**
   * One bounded load of the ENABLED mappings, used by reconciliation to admit
   * application.list rows BEFORE any receipt/enqueue — the tenant-wide storm
   * guard. Rebuilt every run; never cached across runs.
   */
  enabledMappings: EnabledMappingLoader;
  isExplicitImportAuthorized?: (input: { runId: string; applicationId: string; jobId: string; stageId: string }) => Promise<boolean>;
  isSnapshotApplicationAuthorized?: (input: { applicationId: string; jobId: string; stageId: string }) => Promise<boolean>;
  /** SSRF policy derived from config. `allowlistEnabled` false when empty. */
  urlPolicy: UrlPolicy;
  /** Full mapping config for the import decision (status + stage + mode). */
  resolveMappingByJobId(externalJobId: string): Promise<ResolvedMapping>;
  resolveMappingForLink(applicationLinkId: string): Promise<MaterializationMapping | null>;
  buildIngestionPorts(input: {
    applicationLinkId: string;
    onState: IngestionPorts['onState'];
  }): Promise<IngestionPortsResult>;
  /**
   * The M031 progress worker's tables, through the 0139 functions (writes the
   * 0138 tables only). Optional so a runtime built by hand (tests) without it
   * leaves the `ashby-progress` loop idle.
   */
  progress?: ProgressStore;
  /**
   * The M031 S4 webhook nudge's one call (0141; writes the progress table
   * only). Optional so a runtime built by hand (tests) without it wires no
   * nudge. The signal handler uses it only while ASHBY_PROGRESS_ENABLED is on.
   */
  progressNudge?: ProgressNudgeStore;
  /**
   * The TA feedback worker's tables, through the 0205 functions. Absent (a runtime built by hand)
   * leaves the `ashby-ta-feedback` loop idle.
   */
  taFeedback?: TaFeedbackStore;
  /**
   * 0208 routing: the cold lanes (New Lead), the go-live / New Lead stage ids,
   * the link's routing columns and the shell role. Absent (a runtime built by
   * hand, or ASHBY_ROUTING_LANES=off) = today's intake exactly.
   */
  routing?: AshbyRoutingPorts;
  /** Release pooled resources (parser child processes). Idempotent. */
  shutdown(): Promise<void>;
}

/**
 * Why this is a discriminated result and not `IngestionPorts | null`.
 *
 * The old signature collapsed three genuinely different outcomes into one
 * `null`: the link row is missing, the application carried NO resume handle,
 * and the provider gave us a `file.info` payload with no resolvable URL. The
 * ingestion handler treated all three as "nothing to do" and completed the
 * job SUCCESSFULLY, so a real provider failure was reported as success and
 * the durable ingestion row was left in `queued` forever with no signal
 * anywhere. Naming the three cases is what makes a durable `failed_review`
 * reachable for the two that are failures, while keeping the genuine
 * no-resume case a non-failure.
 */
export type IngestionPortsResult =
  | { status: 'ok'; ports: IngestionPorts }
  /** The application carried no resume file handle — nothing to ingest. */
  | { status: 'no_resume' }
  /** The application link row could not be read. */
  | { status: 'link_missing' }
  /** `file.info` returned no resolvable presigned URL — a provider failure. */
  | { status: 'url_unresolved' };

export interface CreateAshbyRuntimeOptions {
  supabase: SupabaseClient;
  config?: AshbyIntegrationConfig;
  runtimeConfig?: AshbyRuntimeConfig;
  /**
   * The TA feedback worker's two Meet ids, read by the caller from the Meet config module (this
   * folder never reads a Meet variable). Used only when `runtimeConfig` is not given.
   */
  taFeedbackMeetIds?: TaFeedbackMeetIds;
  /** Test seam: fully replaces the network for the Ashby client. */
  transport?: Parameters<typeof createAshbyClient>[0]['transport'];
  /** Test seam: DNS resolution for the resume fetch. */
  resolveHost?: (host: string) => Promise<string[]>;
  /** Test seam: single-hop resume transport (redirects disabled). */
  resumeTransport?: ReturnType<typeof createPinnedHttpsTransport>;
  parserPool?: ResumeParserPool;
  /**
   * Test seam: the bounded model structuring call.
   *
   * Injectable so no test ever reaches a provider — every test supplies its
   * own runner, and the default is the shared bounded path. This is a seam,
   * not configuration: there is no flag, no key and no endpoint here.
   */
  modelRunner?: ResumeModelRunner;
}

/** Longer than the scanner can be held by one shared run and the scans after it (4 minutes). The lease is renewed meanwhile. */
const PARSER_TURN_WAIT_MS = 300_000;

/** Defensive extraction of a presigned URL from an opaque `file.info` payload. */
export function extractFileUrl(results: unknown): string | null {
  if (results === null || typeof results !== 'object') return null;
  const rec = results as Record<string, unknown>;
  for (const key of ['url', 'downloadUrl', 'fileUrl', 'signedUrl']) {
    const v = rec[key];
    if (typeof v === 'string' && v.startsWith('https://')) return v;
  }
  const nested = rec.file;
  if (nested !== null && typeof nested === 'object') {
    return extractFileUrl(nested);
  }
  return null;
}

/** Default DNS resolver: A/AAAA addresses for a hostname. */
async function defaultResolveHost(host: string): Promise<string[]> {
  const answers = await lookup(host, { all: true });
  return answers.map((a) => a.address);
}

/** Service-role adapters for candidate/session/invite materialization. */
export function createMaterializationStore(client: SupabaseClient): MaterializationStore {
  return {
    async insertResume(input) {
      const { data, error } = await client
        .from('resumes')
        .insert({
          // file_path stays NULL: the Ashby original is ephemeral and is never
          // written to the resume bucket. Only derived text/fields persist.
          file_path: null,
          file_name: null,
          mime_type: null,
          text_extracted: input.textExtracted ? input.textExtracted.slice(0, MAX_TEXT_PERSIST) : null,
          parsed: input.parsed,
        })
        .select('id')
        .single();
      if (error || !data) throw new Error('ashby_resume_insert_error');
      return { id: (data as { id: string }).id };
    },
    async insertCandidate(input) {
      // ── consent_at is deliberately NOT set (review finding L1) ──────────
      // The recruiter upload path sets `consent_source='job_application'` and
      // `consent_at=now()` because a human just watched a candidate submit an
      // application. An Ashby import has no such moment: the applicant
      // consented in the TENANT's system, at a time only the tenant knows.
      //
      // Writing `now()` here would fabricate a consent timestamp — recording
      // when WE imported the row as if it were when the candidate agreed.
      // Leaving it null is the honest state and is also the SAFE one: the
      // column default keeps `consent_source='job_application'`, so the
      // recording/outbound gates in lib/dsar.ts stay exactly as restrictive as
      // they are for every other candidate. Nothing is over-permitted; what is
      // lost is only the ability to report a capture time, and DSAR export
      // correctly shows `consent_at: null` rather than a fiction.
      //
      // Setting a real value requires the tenant/legal evidence that the
      // implementation contract explicitly placed out of scope (Legal D-010).
      // See docs/runbooks/ashby-runtime-activation.md §8.
      const p = input.parsed;
      const { data, error } = await client
        .from('candidates')
        .insert({
          role_id: input.roleId,
          owner_id: input.ownerId,
          resume_id: input.resumeId,
          name: p.name,
          email: p.email,
          // ── DIALABILITY IS DECIDED UPSTREAM, AND FAILS CLOSED HERE ──────
          // `input.phone` is the decision `lib/candidate-phone.ts` made from
          // the extracted string AND the structurer provenance. When it is
          // absent — an older caller, or any path that did not decide — the
          // coalescing below writes exactly the pre-change shape: the raw
          // string is preserved for the recruiter, and nothing is dialable.
          // The live path is TWO-TIER, and `structurerVersion` arrives as one
          // of exactly three values (see the parse port in
          // `buildIngestionPorts`, and the matching note in
          // `runtime-workers.ts`):
          //
          //   MODEL_STRUCTURER_VERSION             → the phone came from the
          //                                          bounded model structurer.
          //                                          DIALABLE.
          //   MODEL_STRUCTURER_VERSION+'+fallback' → the model answered, but
          //                                          the phone was rescued
          //                                          from the regex. NOT.
          //   ASHBY_STRUCTURER_VERSION             → no model answer at all.
          //                                          NOT.
          //
          // An earlier revision of this comment said the live path produced
          // null/false "by construction". That stopped being true the moment
          // the model tier was wired — the same stale claim its sibling in
          // `runtime-workers.ts` was already rewritten to disown. What remains
          // unconditionally true is the fail-closed default below: no decision
          // supplied ⇒ nothing dialable.
          phone_raw: input.phone ? input.phone.raw : p.phone,
          // `toCandidateColumns` re-applies the strict gate HERE, at the write,
          // so a hand-built decision object cannot put a non-strict value in
          // the column the opt-out digest depends on. Absent ⇒ undialable.
          ...toCandidateColumns(input.phone),
          skills: p.skills ?? [],
          experience_years: p.experience_years,
          parsed: p,
          status: 'new',
          ats_source: 'ashby',
        })
        .select('id')
        .single();
      if (error || !data) throw new Error('ashby_candidate_insert_error');
      return { id: (data as { id: string }).id };
    },
    async insertCandidateShell(input) {
      // ── PII-MINIMAL BY CONSTRUCTION ─────────────────────────────────────
      // Every candidate-derived column is left at its NULL/empty default.
      // Nothing here is read from Ashby: `role_id`/`owner_id` come from OUR
      // job mapping, and no external/provider identifier is written as
      // identity (`ats_external_id` stays null — the application link owns
      // that relationship, and copying a provider id onto the candidate would
      // create a second, unversioned join key).
      //
      // `status: 'queued'` is the honest funnel position for "imported,
      // awaiting screening" and is already a member of `chk_candidates_status`
      // (0004) — no status vocabulary is widened by this change.
      //
      // `consent_at` stays null for exactly the reason documented on
      // `insertCandidate` below: an import is not a consent event.
      const { data, error } = await client
        .from('candidates')
        .insert({
          role_id: input.roleId,
          owner_id: input.ownerId,
          resume_id: null,
          name: null,
          email: null,
          phone_raw: null,
          phone_e164: null,
          phone_valid: false,
          skills: [],
          experience_years: null,
          parsed: null,
          status: 'queued',
          ats_source: 'ashby',
        })
        .select('id')
        .single();
      if (error || !data) throw new Error('ashby_candidate_shell_insert_error');
      return { id: (data as { id: string }).id };
    },
    async updateCandidateFromParse(input) {
      // CAS on `resume_id is null`. Running the ready path twice therefore
      // writes ONCE: the second run matches zero rows, the caller drops the
      // resume it created, and no duplicate accumulates.
      //
      // The update list is an ALLOWLIST of parse-derived fields. `role_id`,
      // `owner_id`, `status` and `ats_source` are absent on purpose: ownership
      // and funnel position were decided at import, and a parse completing is
      // not an event that may revise either.
      const p = input.parsed;

      // ── STEP 1: THE PHONE, FIRST, AND NEVER OVER A VALID NUMBER ─────────
      // A number that is already valid (resume model, HR-verified, or the
      // Ashby profile applied once under ADR-0018) outranks whatever this
      // parse found. The phone therefore has its own update, under the same
      // `resume_id is null` CAS PLUS `phone_valid = false`: a shell already
      // holding a valid number matches zero rows here and keeps it.
      //
      // `phone_raw` follows the parse, fail-closed exactly as `insertCandidate`
      // above. The dialable pair is written only when `toCandidateColumns`
      // approves it, so an undialable parse records the raw string and leaves
      // the row undialable; it can neither invent a number nor downgrade one.
      //
      // Running this BEFORE the parse fields makes a retry safe: the step is
      // idempotent, and step 2's CAS still decides the outcome.
      const phoneColumns = toCandidateColumns(input.phone);
      const { error: phoneError } = await client
        .from('candidates')
        .update({
          phone_raw: input.phone ? input.phone.raw : p.phone,
          ...(phoneColumns.phone_valid ? phoneColumns : {}),
        })
        .eq('id', input.candidateId)
        .is('resume_id', null)
        .eq('phone_valid', false);
      if (phoneError) throw new Error('ashby_candidate_phone_write_error');

      // ── STEP 2: THE PARSE FIELDS, UNDER THE CAS ─────────────────────────
      // No phone key: step 1 owns those columns. A replay matches zero rows.
      const { data, error } = await client
        .from('candidates')
        .update({
          resume_id: input.resumeId,
          name: p.name,
          email: p.email,
          skills: p.skills ?? [],
          experience_years: p.experience_years,
          parsed: p,
          updated_at: new Date().toISOString(),
        })
        .eq('id', input.candidateId)
        .is('resume_id', null)
        .select('id')
        .maybeSingle();
      if (error) throw new Error('ashby_candidate_populate_error');
      return { updated: data != null };
    },
    async bindLinkColumn(input) {
      // Compare-and-set: only bind when the column is still null. Zero rows
      // means a concurrent runner won — re-read and adopt its value so an
      // application can never end up with two candidates/sessions/invites.
      const { data, error } = await client
        .from('ashby_application_links')
        .update({ [input.column]: input.value, updated_at: new Date().toISOString() })
        .eq('id', input.applicationLinkId)
        .is(input.column, null)
        .select(input.column)
        .maybeSingle();
      if (error) throw new Error('ashby_link_bind_error');
      if (data) return { bound: input.value, wonRace: true };

      const { data: current, error: readErr } = await client
        .from('ashby_application_links')
        .select(input.column)
        .eq('id', input.applicationLinkId)
        .maybeSingle();
      if (readErr || !current) throw new Error('ashby_link_bind_error');
      const existing = (current as unknown as Record<string, unknown>)[input.column];
      if (typeof existing !== 'string') throw new Error('ashby_link_bind_error');
      return { bound: existing, wonRace: false };
    },
    async deleteOrphan(table, id) {
      const { error } = await client.from(table).delete().eq('id', id);
      if (error) throw new Error('ashby_orphan_cleanup_error');
    },
    async createSession(input) {
      const { data, error } = await client
        .from('call_sessions')
        .insert({
          candidate_id: input.candidateId,
          role_id: input.roleId,
          owner_id: input.ownerId,
          mode: 'browser',
          status: 'created',
        })
        .select('id')
        .single();
      if (error || !data) throw new Error('ashby_session_insert_error');
      return { id: (data as { id: string }).id };
    },
    async findActiveInvite(sessionId, nowIso) {
      // Active = not consumed, not revoked, not expired.
      const { data, error } = await client
        .from('candidate_invites')
        .select('id')
        .eq('session_id', sessionId)
        .is('consumed_at', null)
        .is('revoked_at', null)
        .gt('expires_at', nowIso)
        .limit(1)
        .maybeSingle();
      if (error) throw new Error('ashby_invite_read_error');
      return data ? { id: (data as { id: string }).id } : null;
    },
    async insertInvite(input) {
      const { data, error } = await client
        .from('candidate_invites')
        .insert({
          // DIGEST ONLY. The plaintext never reaches this seam.
          token_digest: input.tokenDigest,
          candidate_id: input.candidateId,
          session_id: input.sessionId,
          created_by: input.createdBy,
          expires_at: input.expiresAt,
        })
        .select('id')
        .single();
      if (error || !data) throw new Error('ashby_invite_insert_error');
      return { id: (data as { id: string }).id };
    },
  };
}

/**
 * Build ONLY the outbound Ashby client, or null when any gate is closed.
 *
 * The read-only probe route needs a client and nothing else. Building a whole
 * runtime for it allocated a resume parser pool whose `shutdown()` the route
 * never called (review finding L3) — harmless today because the pool spawns
 * children lazily and the probe never parses, but it is a resource the caller
 * had no way to release. This factory owns no resources at all.
 */
export function createAshbyProbeClient(options: {
  config?: AshbyIntegrationConfig;
  runtimeConfig?: AshbyRuntimeConfig;
  transport?: Parameters<typeof createAshbyClient>[0]['transport'];
}): AshbyClient | null {
  const config = options.config ?? loadAshbyConfig();
  const runtimeConfig = options.runtimeConfig ?? loadAshbyRuntimeConfig();
  if (!isAshbyReadOnlyProbeActive(config, runtimeConfig)) return null;
  return createAshbyClient({
    apiKey: runtimeConfig.apiKey,
    transport: options.transport,
    logger: createMetadataLogger('ashby-probe'),
  });
}

/**
 * Build the runtime, or return null when any gate is closed. Constructing
 * nothing in the disabled configuration is the contract, not an optimisation.
 */
export function createAshbyRuntime(options: CreateAshbyRuntimeOptions): AshbyRuntime | null {
  const config = options.config ?? loadAshbyConfig();
  const runtimeConfig = options.runtimeConfig ?? loadAshbyRuntimeConfig(process.env, options.taFeedbackMeetIds);

  if (!isAshbyRuntimeActive(config, runtimeConfig)) return null;

  const supabase = options.supabase;
  const client = createAshbyClient({
    apiKey: runtimeConfig.apiKey,
    transport: options.transport,
    logger: createMetadataLogger('ashby-runtime'),
  });

  const stores = createWorkflowStores(supabase);
  const materialization = createMaterializationStore(supabase);
  const mappings = createMappingResolver(supabase);
  // 0208: built only while the kill switch is on. Every seam answers "no
  // routing" on a database before 0208, which is today's behaviour.
  const routing = ashbyRoutingLanesEnabled(process.env)
    ? createAshbyRoutingPorts(supabase, { enabled: true, logger: createLogger('ashby-runtime') })
    : undefined;
  // Several résumés are ingested at a time, but with one child process at a time: a scan (of all that wait) or a parse.
  const parserPool = options.parserPool ?? createResumeParserPool({
    maxConcurrency: 1,
    parse: parseInScannersPlace(sharedClamScanGate, PARSER_TURN_WAIT_MS),
  });
  const scanner = resolveScanner();
  const resumeTransport = options.resumeTransport ?? createPinnedHttpsTransport();
  const resolveHost = options.resolveHost ?? defaultResolveHost;
  // Resolved once at composition, like every other seam. No flag gates it: the
  // structurer either answers or it does not, and "does not" is already a
  // safe, tested path.
  const modelRunner = options.modelRunner ?? defaultResumeModelRunner;

  // EMPTY allowlist ⇒ disabled ⇒ every fetch fails closed. Exact hosts only.
  const urlPolicy: UrlPolicy = {
    allowlistEnabled: runtimeConfig.resumeHosts.length > 0,
    allowedHosts: runtimeConfig.resumeHosts,
    allowedPorts: [443],
  };

  async function resolveMappingByJobId(externalJobId: string): Promise<ResolvedMapping> {
    const { data, error } = await supabase
      .from('ashby_job_mappings')
      .select('id, status, ai_screening_stage_id, delivery_mode, screening_mode, activation_at, activation_epoch, config_version, mapping_kind')
      .eq('provider', 'ashby')
      .eq('external_job_id', externalJobId)
      // LIVE rows only (0109). An archived ("deleted") mapping keeps its row,
      // and re-adding the job inserts a NEW one, so a job can own an archived
      // row beside its live one — uniqueness is over live rows alone (partial
      // index uq_ashby_job_mappings_live_job). Unfiltered, `maybeSingle`
      // errors on the pair (failing every import for a re-added job), and a
      // job whose only row is archived would resolve to that frozen row
      // instead of to "no mapping".
      .is('archived_at', null)
      .maybeSingle();
    if (error) throw new Error('ashby_mapping_read_error');
    if (!data) return { status: 'unknown', id: null, deliveryMode: 'manual' };
    const r = data as Record<string, unknown>;
    // 0152: an AI Interview mapping exists only so candidates can book R1. To the screening flow
    // it is no mapping at all, so no import, ingestion, profile step or call can start from it.
    if (r.mapping_kind === 'r1_interview') return { status: 'unknown', id: null, deliveryMode: 'manual' };
    const status = r.status;
    const mode = r.delivery_mode;
    return {
      status:
        status === 'enabled' || status === 'paused' || status === 'drift'
          ? (status as ResolvedMapping['status'])
          : 'unknown',
      aiScreeningStageId: (r.ai_screening_stage_id as string | null) ?? null,
      id: String(r.id),
      deliveryMode: mode === 'email' || mode === 'both' ? (mode as 'email' | 'both') : 'manual',
      screeningMode: r.screening_mode === 'phone_primary' ? 'phone_primary' : 'browser_primary',
      activationAt: typeof r.activation_at === 'string' ? r.activation_at : null,
      activationEpoch: typeof r.activation_epoch === 'number' ? r.activation_epoch : 0,
      configVersion: typeof r.config_version === 'number' ? r.config_version : 0,
    };
  }

  async function resolveMappingForLink(applicationLinkId: string): Promise<MaterializationMapping | null> {
    const { data, error } = await supabase
      .from('ashby_application_links')
      .select('job_mapping_id, ashby_job_mappings ( id, role_id, owner_id, delivery_mode, status, mapping_kind )')
      .eq('id', applicationLinkId)
      .maybeSingle();
    if (error || !data) return null;
    const raw = (data as Record<string, unknown>).ashby_job_mappings;
    const m = (Array.isArray(raw) ? raw[0] : raw) as Record<string, unknown> | null | undefined;
    if (!m) return null;
    // Only an ENABLED mapping may drive materialization. A pause landing
    // mid-flight therefore stops new work at execution time, not just at enqueue.
    if (m.status !== 'enabled') return null;
    // 0152: an AI Interview mapping never materializes screening rows, and a missing role is never
    // turned into the string "null".
    if (m.mapping_kind === 'r1_interview' || typeof m.role_id !== 'string' || m.role_id === '') return null;
    const mode = m.delivery_mode;
    // 0208: the agent of the link's lane (cold bot for a New Lead link, the
    // warm bot once Hello Christy is governed). A non-cold link falls back to
    // the mapping's role on any error; a cold link throws so the job retries.
    const roleId = routing ? await resolveShellRole(routing.links, applicationLinkId, m.role_id) : m.role_id;
    return {
      id: String(m.id),
      roleId,
      ownerId: String(m.owner_id),
      deliveryMode: mode === 'email' || mode === 'both' ? (mode as 'email' | 'both') : 'manual',
    };
  }

  async function buildIngestionPorts(input: {
    applicationLinkId: string;
    onState: IngestionPorts['onState'];
  }): Promise<IngestionPortsResult> {
    const { data, error } = await supabase
      .from('ashby_application_links')
      .select('external_resume_file_handle')
      .eq('id', input.applicationLinkId)
      .maybeSingle();
    if (error || !data) return { status: 'link_missing' };
    const handle = (data as { external_resume_file_handle: string | null }).external_resume_file_handle;
    // No resume handle ⇒ nothing to ingest. This is the ONLY one of the three
    // early exits that is not a failure.
    if (!handle) return { status: 'no_resume' };

    // Resolve the presigned URL at the LAST possible moment: these URLs are
    // short-lived, and holding one longer than necessary widens the window in
    // which a leaked log line would matter. It is never persisted.
    //
    // A throw from `fileInfo` propagates deliberately: it carries the client's
    // sanitized category/code and its `retriable` flag, and the caller is what
    // classifies it into "fail this job once, permanently" versus "retry".
    const info = await client.fileInfo(handle);
    const presignedUrl = extractFileUrl(info.results);
    if (!presignedUrl) return { status: 'url_unresolved' };

    const ports: IngestionPorts = {
      presignedUrl,
      policy: urlPolicy,
      fetch: (url, policy) =>
        fetchEphemeralResume(url, policy, { resolve: resolveHost, transport: resumeTransport }),
      scan: async (bytes) => {
        // resolveScanner() never throws by contract, but a fail-closed wrapper
        // costs nothing and guarantees a not-safe verdict on any surprise.
        try {
          const r = await scanner.scan(bytes);
          return { safe: r.safe, status: r.status };
        } catch {
          return { safe: false, status: 'scanner_error' };
        }
      },
      guard: (bytes, contentType) => {
        try {
          // The declared filename/MIME are OURS, not tenant-controlled: the
          // guard re-derives the canonical MIME from the magic bytes, so a
          // mislabelled payload still fails closed.
          const r = guardUpload(bytes, contentType ?? 'application/pdf', 'resume.pdf');
          return { ok: true, mime: r.mime };
        } catch (err) {
          return {
            ok: false,
            reason: err instanceof UploadGuardError ? err.code : 'guard_rejected',
          };
        }
      },
      parse: async (bytes, mime): Promise<ParseOutput> => {
        // The document parse (child process, bounded, pooled) is UNCHANGED and
        // still the only step that touches the bytes. Structuring is what
        // follows, and it is now two-tier.
        const parsed = await parserPool.submit(bytes, mime);

        // ── TIER 1: the bounded model structurer ────────────────────────────
        // Never throws: a provider outage, an open breaker, a timeout or a
        // malformed shape all surrender with a sanitized failure CATEGORY.
        // Ingestion must not fail because model structuring failed — the
        // document was fetched, screened and parsed successfully, and that is
        // still true.
        const modelOutcome = await structureResumeWithModelDetailed(parsed.text, modelRunner);
        const modelled = modelOutcome.structured;
        if (modelOutcome.phoneNotInText) emitResumePhoneNotInText();

        // ── TIER 2: the deterministic extractor, run ALWAYS ────────────────
        // Not an else-branch. It is the floor: whatever the regex can find is
        // what the pre-model path produced, and no model answer may take a
        // field away. Cheap — a handful of regexes over text that is already
        // extracted and in memory.
        const deterministic: StructuredResume = fallbackParseResumeText(parsed.text);

        if (!modelled) {
          // No model answer at all. Exactly the pre-change behaviour, tagged
          // NON-dialable: a model outage costs a phone call, not a candidate.
          //
          // ONE structured line, CATEGORY only (see emitResumeModelFallback):
          // the silent-degradation RCA showed a fallback row at rest is
          // visible but not diagnosable — the category is the diagnosis, and
          // it still carries no résumé content and no PII.
          emitResumeModelFallback(modelOutcome.failure ?? 'unknown');
          return {
            text: parsed.text,
            structured: deterministic,
            structurerVersion: ASHBY_STRUCTURER_VERSION,
          };
        }

        // The model wins per FIELD; the regex fills every gap it left.
        const merged = mergeStructuredResume(modelled, deterministic);
        return {
          text: parsed.text,
          structured: merged.structured,
          // THE DIALING DECISION, and it follows the PHONE alone. A phone the
          // model produced carries the dialable tag. A phone rescued from the
          // regex carries `+fallback`, which `isDialableStructurer` refuses —
          // so a merge can never launder a digit-run false positive into a
          // call, no matter how model-authored the rest of the row is.
          structurerVersion: merged.phoneFromModel
            ? MODEL_STRUCTURER_VERSION
            : `${MODEL_STRUCTURER_VERSION}+fallback`,
        };
      },
      fallbackFromText: (text) => fallbackParseResumeText(text),
      // Tells the ingestion orchestrator which not-safe statuses are ANSWERS
      // about the file (terminal) and which are an absence of screening
      // (deferrable). Without it the orchestrator defaults to treating every
      // not-safe status as a verdict — the pre-repair behaviour.
      classifyScan: (status) =>
        classifyScanStatus(status as Parameters<typeof classifyScanStatus>[0]),
      // Tells the ingestion orchestrator which PARSE failures are answers
      // about the document (terminal) and which mean the parser was simply
      // unavailable (deferrable). Unwired, the orchestrator treats every parse
      // failure as a verdict — the pre-repair behaviour, byte for byte.
      classifyParse: PARSE_CLASSIFIER,
      // The completeness observation was defined by the orchestrator but never
      // wired here, so "the document parsed and every role was lost" happened
      // in silence for every Ashby ingestion. One CATEGORY-only line — no
      // content, no length, no identifier — so the degrade is countable.
      onCompleteness: (signal) => {
        try {
          resumeModelFallbackLogger.warn('unknown_event', {
            error_category: signal.category,
            error_type: signal.structurerVersion.replace(/[^a-zA-Z0-9_:.-]/g, '_').slice(0, 64),
          });
        } catch { /* observability must never fail an ingestion */ }
      },
      onState: input.onState,
      extractorVersion: ASHBY_EXTRACTOR_VERSION,
    };
    return { status: 'ok', ports };
  }

  let shut = false;
  return {
    config,
    runtimeConfig,
    client,
    queue: createAshbySignalQueue(supabase),
    stores,
    receipts: createReceiptStore(supabase),
    checkpoints: createCheckpointStore(supabase),
    enabledMappings: createEnabledMappingLoader(supabase),
    isExplicitImportAuthorized: createExplicitImportAuthorizer(supabase),
    isSnapshotApplicationAuthorized: createSnapshotApplicationAuthorizer(supabase),
    missionControl: createMissionControlStore(supabase),
    materialization,
    urlPolicy,
    resolveMappingByJobId,
    resolveMappingForLink,
    buildIngestionPorts,
    mappings,
    progress: createProgressStore(supabase),
    progressNudge: createProgressNudgeStore(supabase),
    taFeedback: createTaFeedbackStore(supabase),
    ...(routing ? { routing } : {}),
    async shutdown() {
      if (shut) return;
      shut = true;
      try { await parserPool.drain(); } catch { /* best effort */ }
    },
  };
}
