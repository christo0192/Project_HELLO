/**
 * Calling rules (0208): the client of /api/integrations/ashby/mission-control/routing*
 * and the words the Ashby Live Jobs page says about them. Pure apart from the
 * request functions: no React, no DOM, no clock (callers pass `now`).
 *
 * Owner vocabulary: "Cold calling (New Lead)" and "Warm calling (Hello Christy)".
 * New Lead is called only by a job's cold bot, and only people added after
 * cold calling went on. Once warm calling has been on, Hello Christy is called
 * only by a job's warm bot. Anyone moved between the two stages is not called.
 *
 * A body that is not the contract shape is refused as a whole
 * (`phone_routing_malformed`); unknown reason codes keep their row in plain
 * words that never print the code.
 */
import { ApiError, apiClient } from './api-client';
import { formatIstDateTime, formatIstTime } from './ist-datetime';

const BASE = '/api/integrations/ashby/mission-control';

export type Lane = 'cold' | 'warm';

export interface LaneSwitch {
  on: boolean;
  onAt: string | null;
  firstOnAt: string | null;
}

export interface RoutingControl {
  version: number;
  goLiveAt: string | null;
  cold: LaneSwitch;
  warm: LaneSwitch;
}

export interface JobLane {
  /** The effective agent (own column, else the job's main agent when of this type). */
  roleId: string | null;
  /** True when the job names this bot itself (not the main agent by its type). */
  own: boolean;
  ok: boolean;
  reason: string | null;
}

export interface RoutingJob {
  mappingId: string;
  externalJobId: string;
  label: string | null;
  status: string;
  /** phone_primary or browser_primary; null when the API did not say. */
  screeningMode: string | null;
  mainRoleId: string | null;
  cold: JobLane;
  warm: JobLane;
  queuedHelloChristy: number;
  queuedNewLead: number;
}

export interface RoutingTest {
  id: string;
  mappingId: string;
  lane: Lane;
  expiresAt: string;
}

export interface RoutingAgent {
  id: string;
  name: string;
  botType: Lane;
}

export type PhoneRouting =
  | { available: false; lanesEnabled: boolean; reason: string }
  | {
      available: true;
      lanesEnabled: boolean;
      control: RoutingControl;
      jobs: RoutingJob[];
      tests: RoutingTest[];
      agents: RoutingAgent[];
    };

class Malformed extends Error {
  constructor() {
    super('phone_routing_malformed');
  }
}

function obj(v: unknown): Record<string, unknown> {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) throw new Malformed();
  return v as Record<string, unknown>;
}
function str(v: unknown): string {
  if (typeof v !== 'string') throw new Malformed();
  return v;
}
function strOrNull(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  return str(v);
}
function bool(v: unknown): boolean {
  if (typeof v !== 'boolean') throw new Malformed();
  return v;
}
function count(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.trunc(v) : 0;
}
function lane(v: unknown): Lane {
  if (v !== 'cold' && v !== 'warm') throw new Malformed();
  return v;
}

function parseSwitch(v: unknown): LaneSwitch {
  const o = obj(v);
  return { on: bool(o.on), onAt: strOrNull(o.on_at), firstOnAt: strOrNull(o.first_on_at) };
}

function parseJobLane(v: unknown): JobLane {
  const o = obj(v);
  return { roleId: strOrNull(o.role_id), own: o.own === true, ok: bool(o.ok), reason: strOrNull(o.reason) };
}

/** Parse the GET /routing answer. Throws `phone_routing_malformed` on a wrong shape. */
export function parsePhoneRouting(raw: unknown): PhoneRouting {
  const o = obj(raw);
  const lanesEnabled = o.lanesEnabled !== false;
  if (o.available !== true) {
    return { available: false, lanesEnabled, reason: typeof o.reason === 'string' ? o.reason : 'read_failed' };
  }
  const c = obj(o.control);
  const version = c.version;
  if (typeof version !== 'number' || !Number.isInteger(version)) throw new Malformed();
  const control: RoutingControl = {
    version,
    goLiveAt: strOrNull(c.go_live_at),
    cold: parseSwitch(c.cold),
    warm: parseSwitch(c.warm),
  };
  if (!Array.isArray(o.jobs) || !Array.isArray(o.tests)) throw new Malformed();
  const jobs = o.jobs.map((j): RoutingJob => {
    const r = obj(j);
    return {
      mappingId: str(r.mapping_id),
      externalJobId: str(r.external_job_id),
      label: strOrNull(r.label),
      status: str(r.status),
      screeningMode: typeof r.screening_mode === 'string' ? r.screening_mode : null,
      mainRoleId: strOrNull(r.main_role_id),
      cold: parseJobLane(r.cold),
      warm: parseJobLane(r.warm),
      queuedHelloChristy: count(r.queued_hello_christy),
      queuedNewLead: count(r.queued_new_lead),
    };
  });
  const tests = o.tests.map((t): RoutingTest => {
    const r = obj(t);
    return { id: str(r.id), mappingId: str(r.mapping_id), lane: lane(r.lane), expiresAt: str(r.expires_at) };
  });
  const agents = (Array.isArray(o.agents) ? o.agents : []).flatMap((a): RoutingAgent[] => {
    const r = obj(a);
    if (r.bot_type !== 'cold' && r.bot_type !== 'warm') return [];
    return [{ id: str(r.id), name: str(r.name), botType: r.bot_type }];
  });
  return { available: true, lanesEnabled, control, jobs, tests, agents };
}

// ── Requests ─────────────────────────────────────────────────────────────

export async function getPhoneRouting(): Promise<PhoneRouting> {
  return parsePhoneRouting(await apiClient.request<unknown>(`${BASE}/routing`));
}

export function setRoutingSwitch(laneName: Lane, on: boolean, expectedVersion: number): Promise<unknown> {
  return apiClient.request(`${BASE}/routing/switch`, {
    method: 'POST',
    body: JSON.stringify({ lane: laneName, on, expected_version: expectedVersion }),
  });
}

export function setMappingLanes(mappingId: string, coldRoleId: string | null, warmRoleId: string | null): Promise<unknown> {
  return apiClient.request(`${BASE}/mappings/${encodeURIComponent(mappingId)}/lanes`, {
    method: 'POST',
    body: JSON.stringify({ cold_role_id: coldRoleId, warm_role_id: warmRoleId }),
  });
}

export type TestCheck = 'found_in_stage' | 'not_in_stage' | 'no_application' | 'entered_before_live' | 'ashby_unavailable';

export interface TestArmed {
  passId: string | null;
  expiresAt: string | null;
  check: TestCheck;
  candidateName: string | null;
}

function parseCheck(v: unknown): TestCheck {
  return v === 'found_in_stage' || v === 'not_in_stage' || v === 'no_application' || v === 'entered_before_live' ? v : 'ashby_unavailable';
}

export async function armRoutingTest(input: { mappingId: string; lane: Lane; ashbyLink: string; minutes: number }): Promise<TestArmed> {
  const raw = obj(await apiClient.request<unknown>(`${BASE}/routing/tests`, {
    method: 'POST',
    body: JSON.stringify({ mapping_id: input.mappingId, lane: input.lane, ashby_link: input.ashbyLink, minutes: input.minutes }),
  }));
  const test = raw.test && typeof raw.test === 'object' ? (raw.test as Record<string, unknown>) : {};
  return {
    passId: typeof test.id === 'string' ? test.id : typeof test.pass_id === 'string' ? test.pass_id : null,
    expiresAt: typeof test.expires_at === 'string' ? test.expires_at : null,
    check: parseCheck(raw.check),
    candidateName: typeof raw.candidate_name === 'string' ? raw.candidate_name : null,
  };
}

export async function checkRoutingTest(passId: string): Promise<{ check: TestCheck; candidateName: string | null }> {
  const raw = obj(await apiClient.request<unknown>(`${BASE}/routing/tests/${encodeURIComponent(passId)}/check`, {
    method: 'POST',
    body: JSON.stringify({}),
  }));
  return { check: parseCheck(raw.check), candidateName: typeof raw.candidate_name === 'string' ? raw.candidate_name : null };
}

export function endRoutingTest(passId: string): Promise<unknown> {
  return apiClient.request(`${BASE}/routing/tests/${encodeURIComponent(passId)}/end`, {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

// ── Words ────────────────────────────────────────────────────────────────

export const LANE_TITLE: Record<Lane, string> = {
  cold: 'Cold calling (New Lead)',
  warm: 'Warm calling (Hello Christy)',
};
export const LANE_STAGE: Record<Lane, string> = { cold: 'New Lead', warm: 'Hello Christy' };
export const LANE_BOT: Record<Lane, string> = { cold: 'Cold bot', warm: 'Warm bot' };

/** Calling hours, said on the test dialog (phone calls are live 09:00-21:00 IST). */
export const CALLING_HOURS_NOTE = 'Calls are made only between 09:00 and 21:00 IST. Every other calling rule still applies.';
export const NO_RESUME_NOTE = 'Without a resume it can take about 15 minutes before the call.';
/** 0208: a warm test pass governs that person for good. */
export const WARM_TEST_AFTER_NOTE =
  'After this test the person stays with the warm bot: they are not called again until Warm calling is on.';

/** What a switch does right now, in one line. */
export function switchLine(which: Lane, control: RoutingControl): string {
  const s = control[which];
  const since = s.onAt ? ` since ${formatIstDateTime(s.onAt)}` : '';
  if (which === 'cold') {
    return s.on
      ? `On${since}. People added to New Lead after that are called by each job's cold bot.`
      : 'Off. Nobody in New Lead is called.';
  }
  if (s.on) return `On${since}. Hello Christy is called only by each job's warm bot.`;
  if (!s.firstOnAt) return "Off. Hello Christy is still called by today's agent until you turn this on.";
  return 'Off. Nobody in Hello Christy is called.';
}

/** "On" / "Off", always shown as text beside the action. */
export function switchState(which: Lane, control: RoutingControl): 'On' | 'Off' {
  return control[which].on ? 'On' : 'Off';
}

/** Why a lane of a job cannot call, in plain words (never a code). */
export function laneProblem(which: Lane, reason: string | null): string {
  const stage = LANE_STAGE[which];
  const bot = which === 'cold' ? 'cold' : 'warm';
  switch (reason) {
    case 'no_agent':
      return `No ${bot} bot attached: nobody in ${stage} will be called`;
    case 'wrong_type':
      return `${which === 'cold' ? 'Cold' : 'Warm'} bot is not a ${bot} agent: nobody in ${stage} will be called`;
    case 'agent_archived':
      return `${which === 'cold' ? 'Cold' : 'Warm'} bot is archived: nobody in ${stage} will be called`;
    case 'job_not_live':
      return 'Paused: nobody on this job is called';
    default:
      return `${which === 'cold' ? 'Cold' : 'Warm'} bot cannot call: nobody in ${stage} will be called`;
  }
}

/** A job that is not live calls nobody, said with its own state. */
export function notLiveLine(status: string): string {
  if (status === 'paused') return 'Paused: nobody on this job is called';
  if (status === 'drift') return 'Out of sync: nobody on this job is called';
  return 'Not live: nobody on this job is called';
}

/** The always-visible line of one job's lane. */
export function jobLaneLine(which: Lane, job: RoutingJob, control: RoutingControl, agentName: (id: string | null) => string): string {
  const laneState = job[which];
  const stage = LANE_STAGE[which];
  if (job.status !== 'enabled') return notLiveLine(job.status);
  if (job.screeningMode !== null && job.screeningMode !== 'phone_primary') {
    return 'This job does not screen by phone: the bots do not call here';
  }
  if (which === 'warm' && !control.warm.firstOnAt) {
    return laneState.ok
      ? `Hello Christy: today's agent calls until warm calling is on. Then: ${agentName(laneState.roleId)}.`
      : `Hello Christy: today's agent calls until warm calling is on. ${laneProblem('warm', laneState.reason)} after that.`;
  }
  if (!laneState.ok) return laneProblem(which, laneState.reason);
  const name = agentName(laneState.roleId);
  return control[which].on
    ? `${stage}: called by ${name}.`
    : `${stage}: ${name}. ${which === 'cold' ? 'Cold' : 'Warm'} calling is off.`;
}

/** "the Program Advisor job", "2 jobs: A, B" */
function jobList(names: string[]): string {
  if (names.length === 0) return 'none';
  return names.join(', ');
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** The confirmation of a switch, with the real counts of live jobs. */
export function switchConfirmation(
  which: Lane,
  on: boolean,
  routing: { control: RoutingControl; jobs: RoutingJob[] },
  jobName: (job: RoutingJob) => string,
): string {
  const live = routing.jobs.filter((j) => j.status === 'enabled');
  if (!on) {
    return which === 'cold'
      ? 'Turn off cold calling? Nobody in New Lead is called until you turn it on again. A call already ringing finishes.'
      : 'Turn off warm calling? Nobody in Hello Christy is called until you turn it on again. It does not go back to today\'s rules. A call already ringing finishes.';
  }
  const calling = live.filter((j) => j[which].ok).map(jobName);
  const silent = live.filter((j) => !j[which].ok).map(jobName);
  if (which === 'cold') {
    return [
      `Turn on cold calling? It starts on ${plural(calling.length, 'live job', 'live jobs')}: ${jobList(calling)}.`,
      `${plural(silent.length, 'live job', 'live jobs')} will not call (no cold bot)${silent.length ? `: ${jobList(silent)}` : ''}.`,
      'Only people added to New Lead from now on are called; people already in New Lead are left alone.',
    ].join(' ');
  }
  const queued = live.reduce((sum, j) => sum + (j.warm.ok ? j.queuedHelloChristy : 0), 0);
  const stranded = live.reduce((sum, j) => sum + (j.warm.ok ? 0 : j.queuedHelloChristy), 0);
  const parts = [
    `Turn on warm calling? From now on Hello Christy is called only by the warm bot, on ${plural(calling.length, 'live job', 'live jobs')}: ${jobList(calling)}.`,
    `${plural(silent.length, 'live job', 'live jobs')} will not call anyone in Hello Christy${silent.length ? `: ${jobList(silent)} (no warm bot)` : ''}.`,
    `The ${queued} ${queued === 1 ? 'person' : 'people'} already queued in Hello Christy ${queued === 1 ? 'is' : 'are'} handed to the warm bot.`,
  ];
  if (stranded > 0) {
    parts.push(`${plural(stranded, 'person', 'people')} queued on jobs with no warm bot will not be called.`);
  }
  if (!routing.control.warm.firstOnAt) {
    parts.push("This cannot go back to today's rules: turning warm calling off later means nobody in Hello Christy is called.");
  }
  return parts.join(' ');
}

/** The test line of a job: "Test running for one candidate until 14:30 IST". */
export function testLine(test: RoutingTest): string {
  return `${test.lane === 'cold' ? 'Cold' : 'Warm'} bot test running for one candidate until ${formatIstTime(test.expiresAt)}`;
}

/** What a test lookup found, in plain words. */
export function testCheckText(check: TestCheck, which: Lane): string {
  const stage = LANE_STAGE[which];
  switch (check) {
    case 'found_in_stage':
      return `Found in ${stage}. The call will be queued within a minute and is made within calling hours.`;
    case 'entered_before_live':
      return 'They entered Hello Christy before this job went live in HIKU, so they were never imported and will not be called. Move them out of Hello Christy and back in, then press Check again, or test with another person.';
    case 'not_in_stage':
      return `Not in ${stage} on this job yet. Add them to ${stage}, then press Check again.`;
    case 'no_application':
      return `No application on this job yet. Add them to this job in ${stage}, then press Check again.`;
    default:
      return 'Ashby could not be read just now. Press Check again in a minute.';
  }
}

const ERROR_COPY: Record<string, string> = {
  version_conflict: 'Someone changed the calling rules a moment ago. The panel has been refreshed: check it and try again.',
  routing_lanes_disabled: 'Calling rules are switched off on the server (ASHBY_ROUTING_LANES).',
  routing_unavailable: 'Calling rules need the database update first.',
  new_lead_stage_unknown: 'No New Lead stage is known yet. Refresh the stage catalogue in Mission Control, then try again.',
  cold_role_not_cold: 'That agent is not a cold agent.',
  warm_role_not_warm: 'That agent is not a warm agent.',
  wrong_type: 'That agent is not the right type for this lane.',
  agent_archived: 'That agent is archived.',
  no_agent: 'Attach a bot for this lane first.',
  not_screening: 'This job is not a TA screening job.',
  not_phone_primary: 'This job does not screen by phone.',
  archived: 'This job was deleted.',
  not_found: 'This job is no longer listed. Refresh the page.',
  mapping_not_found: 'This job is no longer listed. Refresh the page.',
  job_not_live: 'Resume the job first: a paused job calls nobody.',
  lane_on: 'This lane is already on for everyone, so there is nothing to test.',
  already_running: 'A test is already running for this job and lane. End it first.',
  minutes_out_of_range: 'Pick a test length between 10 minutes and 12 hours.',
  cold_role_not_found: 'That cold agent no longer exists.',
  cold_role_archived: 'That cold agent is archived.',
  warm_role_not_found: 'That warm agent no longer exists.',
  warm_role_archived: 'That warm agent is archived.',
  actor_required: 'Sign in again, then try again.',
  invalid: 'Something in the form is not valid. Check it and try again.',
  test_running: 'A test is already running for this job and lane. End it first.',
  ashby_link_invalid: "Copy the candidate's own page link from Ashby (it has /candidates/ in it), or paste the candidate id. A job or application link will not work.",
  candidate_not_found: 'Ashby has no candidate with that link. Copy the link from the candidate\'s page in Ashby and try again.',
  ashby_unavailable: 'Ashby could not be reached, so nothing was started. Try again in a minute.',
  pass_not_active: 'This test has ended.',
  pass_not_found: 'This test has ended.',
  invalid_body: 'Something in the form is not valid. Check it and try again.',
};

export function routingErrorCopy(err: unknown): string {
  const code = err instanceof ApiError ? err.code : null;
  if (code && ERROR_COPY[code]) return ERROR_COPY[code];
  if (err instanceof ApiError && err.status === 403) return 'Only an admin can change calling rules.';
  return 'Could not save. Try again.';
}
