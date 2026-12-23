/**
 * The made-up people and records of the role suite.
 *
 * Four logins, one per kind of signed-in person, and three candidates with everything that hangs off a
 * candidate: one owned by the interviewer (`mine`), one by somebody else (`other`), one by nobody
 * (`nobody`, what every phone screening is). Whoever sees one candidate where three exist is being
 * limited to their own. Times are relative to now, because the API runs on the real clock.
 */
import { createHash } from 'node:crypto';

export const OWNERS = ['mine', 'other', 'nobody'];
const KINDS = ['user', 'login', 'identity', 'candidate', 'role', 'session', 'r1session', 'assessment', 'r1assessment', 'round', 'engagement',
  'attempt', 'appointment', 'link', 'mapping', 'note', 'review', 'criterion', 'metric', 'thread', 'question', 'application', 'turn', 'dsar'];
/** A version 4 shaped id that says what it is: kind number, then which one. */
export const idOf = (kind, n) => {
  const k = KINDS.indexOf(kind) + 1;
  if (k === 0) throw new Error(`unknown kind ${kind}`);
  return `${String(k).padStart(8, '0')}-0000-4000-8000-${String(typeof n === 'number' ? n : 10 + OWNERS.indexOf(n)).padStart(12, '0')}`;
};

const user = (n, who, name) => ({ id: idOf('user', n), sessionId: idOf('login', n), email: `suite.${who}@dexity.com`, name });
export const LOGINS = {
  admin: user(1, 'admin', 'Asha Admin'),
  interviewer: user(2, 'interviewer', 'Ishan Interviewer'),
  viewer: user(3, 'viewer', 'Vani Viewer'),
  // A company Google login that no admin ever added: the shared viewer.
  norole: user(4, 'norole', 'Nila Norole'),
};
/** Owns the `other` records; never signs in. */
const SOMEONE = user(5, 'someone', 'Somebody Else');

export const CANDIDATES = {
  mine: { id: idOf('candidate', 'mine'), name: 'Mira Own', phone: '+919000000011' },
  other: { id: idOf('candidate', 'other'), name: 'Omar Other', phone: '+919000000012' },
  nobody: { id: idOf('candidate', 'nobody'), name: 'Noor Nobody', phone: '+919000000013' },
};

/** The ratings of a phone scorecard, in the shape the scorer writes. */
const RATINGS = {
  english: { band: 'B2', grammar: 7, vocabulary: 7, fluency: 7, coherence: 7, notes: 'Clear.' },
  tone: { clarity: 7, confidence: 7, professionalism: 7, sentiment: 'positive', notes: 'Friendly.' },
  communication: { score: 7, clarity: 7, structure: 7, listening: 7, rapport: 7, notes: 'Structured.' },
  motivation: { score: 7, notes: 'Wants the job.' },
  role_fit: { score: 7, matched_skills: ['sales'], gaps: [], red_flags: [], notes: 'Fits.' },
};

const sha = (value) => createHash('sha256').update(value).digest('hex');
const HOUR = 3_600_000;
/** The value the schema itself uses for scorecards older than its provenance record. */
const PROVENANCE = {
  schema_version: 0, provider: 'legacy', requestedModel: 'unknown', workload: 'unknown', prompt_template_version: 'legacy', timestamp: '1970-01-01T00:00:00Z',
};

/** A short, silent-looking Ogg page: enough for the API's own byte check, not a playable call. */
const audioOf = (owner) => Buffer.concat([Buffer.from('OggS'), Buffer.alloc(1996, owner)]);

export function buildSeed(now = Date.now()) {
  const ago = (hours) => new Date(now - hours * HOUR).toISOString();
  const ahead = (hours) => ago(-hours);
  const istDate = (hoursAgo) => new Date(now - hoursAgo * HOUR + 5.5 * HOUR).toISOString().slice(0, 10);
  // Tomorrow at 11:00 in India: inside calling hours on whatever day the suite runs.
  const tomorrow11 = Date.parse(`${istDate(-24)}T05:30:00Z`);
  const at = (ms) => new Date(ms).toISOString();

  /** In insert order. */
  const rows = [];
  const files = new Map();
  const add = (table, ...list) => rows.push([table, list]);
  const everyone = [...Object.values(LOGINS), SOMEONE];

  add('auth.users', ...everyone.map((u) => ({
    id: u.id, email: u.email, email_confirmed_at: ago(900), is_anonymous: false, raw_app_meta_data: { provider: 'google', providers: ['google'] },
    raw_user_meta_data: { full_name: u.name }, created_at: ago(900), updated_at: ago(1), aud: 'authenticated', role: 'authenticated',
  })));
  add('auth.identities', ...everyone.map((u, n) => ({
    id: idOf('identity', n + 1), user_id: u.id, provider: 'google', provider_id: `google-${n + 1}`, email: u.email,
    identity_data: { email: u.email, email_verified: true, custom_claims: { hd: 'dexity.com' } },
  })));
  const signedIn = Object.values(LOGINS);
  add('auth.sessions', ...signedIn.map((u) => ({ id: u.sessionId, user_id: u.id, aal: 'aal1', created_at: ago(1), updated_at: ago(1) })));
  add('auth.mfa_amr_claims', ...signedIn.map((u, n) => ({ id: idOf('identity', n + 101), session_id: u.sessionId, authentication_method: 'oauth' })));
  // What Mission Control writes when an admin adds somebody. The link and the membership are left for the
  // API to make at the first request, as at a real first sign-in. `norole` has no entry on purpose.
  add('screening_v2.email_allowlist', ...['admin', 'interviewer', 'viewer'].map((role) => ({
    email: LOGINS[role].email, email_normalized: LOGINS[role].email, role, active: true,
  })), { email: SOMEONE.email, email_normalized: SOMEONE.email, role: 'interviewer', active: true });

  OWNERS.forEach((owner, n) => {
    const id = (kind) => idOf(kind, owner);
    const ownerId = { mine: LOGINS.interviewer.id, other: SOMEONE.id, nobody: null }[owner];
    const person = CANDIDATES[owner];
    const staff = ownerId ?? LOGINS.admin.id;

    add('screening_v2.roles', {
      id: id('role'), title: `Advisor ${owner}`, agent_name: `Agent ${owner}`, jd: 'Speak with learners and explain the programme.', required_skills: ['sales'],
      is_active: true, owner_id: ownerId, created_at: ago(900 - n), updated_at: ago(800 - n),
      screening_template: [{ id: 'q1', question: 'Why do you want this job?', weight: 1, mandatory: true }],
    });
    add('screening_v2.candidates', {
      id: person.id, role_id: id('role'), name: person.name, email: `${owner}@candidate.example`, phone_raw: person.phone, phone_e164: person.phone, phone_valid: true,
      skills: ['sales'], experience_years: 3, parsed: { summary: `Sales work of ${owner}.` }, status: 'screened', consent_source: 'job_application', consent_at: ago(700),
      owner_id: ownerId, created_at: ago(700 + n), updated_at: ago(20 + n),
    });
    add('screening_v2.ashby_job_mappings', {
      id: id('mapping'), external_job_id: `suite-job-${owner}`, role_id: id('role'), ai_screening_stage_id: `suite-ai-${owner}`, ta_screening_stage_id: `suite-ta-${owner}`,
      owner_id: staff, delivery_mode: 'manual', status: 'enabled', label: `Job ${owner}`, screening_mode: 'phone_primary', created_at: ago(900), updated_at: ago(800),
    });
    add('screening_v2.ashby_application_links', {
      id: id('link'), external_application_id: id('application'), external_candidate_id: `suite-person-${owner}`, external_job_id: `suite-job-${owner}`,
      external_stage_id: `suite-ai-${owner}`, job_mapping_id: id('mapping'), candidate_id: person.id, lifecycle: 'completed', created_at: ago(700), updated_at: ago(20),
      submitted_at: ago(701), stage_synced_at: ago(20),
    });
    // The phone screening: its call, transcript, scorecard and audio.
    const audio = audioOf(owner);
    const key = `phone-${id('attempt')}-egress.ogg`;
    const manifest = Buffer.from(JSON.stringify({
      schema_version: 1, object_key: key, content_type: 'audio/ogg', sha256: sha(audio), size_bytes: audio.length, egress_id: null,
    }));
    files.set(key, { bytes: audio, type: 'audio/ogg' });
    files.set(`${key}.json`, { bytes: manifest, type: 'application/json' });
    add('screening_v2.call_sessions', {
      id: id('session'), candidate_id: person.id, role_id: id('role'), mode: 'live', provider: 'livekit-phone', status: 'completed', external_call_id: `suite-phone-${owner}`,
      current_question_index: 1, started_at: ago(48), ended_at: ago(47.8), duration_sec: 600, created_at: ago(48), updated_at: ago(47), owner_id: ownerId,
      phone_engagement_id: id('engagement'), recording_object_key: key, recording_sha256: sha(audio), recording_size_bytes: audio.length, recording_content_type: 'audio/ogg',
      recording_captured_duration_sec: 600, recording_integrity_verified_at: ago(46),
    });
    // The next call of `mine` and `other` is booked; `nobody` finished screening, as most people have.
    const booked = owner !== 'nobody';
    add('screening_v2.phone_engagements', {
      id: id('engagement'), application_link_id: id('link'), candidate_id: person.id, role_id: id('role'), state: booked ? 'scheduled' : 'completed', epoch: 1, version: 2,
      no_answer_attempts: 0, next_eligible_at: booked ? at(tomorrow11 + n * HOUR) : null, last_attempt_at: ago(48), terminal_at: booked ? null : ago(47),
      session_id: id('session'), created_at: ago(60), updated_at: ago(20),
    });
    add('screening_v2.phone_call_attempts', {
      id: id('attempt'), engagement_id: id('engagement'), attempt_seq: 1, epoch: 1, kind: 'initial', state: 'ended', outcome_class: 'completed', prior_engagement_state: 'eligible',
      ist_date: istDate(48), session_id: id('session'), admitted_at: ago(48.02), answered_at: ago(48), classified_at: ago(48), ended_at: ago(47.8), created_at: ago(48.02),
      recording_object_key: key, recording_manifest_key: `${key}.json`, recording_role: 'authoritative', recording_sha256: sha(audio), recording_size_bytes: audio.length,
      recording_content_type: 'audio/ogg', recording_ready: true, recording_session_id: id('session'), recording_duration_ms: 600_000,
    });
    add('screening_v2.transcript_turns', ...['bot', 'candidate'].map((speaker, i) => ({
      id: idOf('turn', 100 * (n + 1) + i), session_id: id('session'), turn_index: i, speaker,
      text: speaker === 'bot' ? 'Why do you want this job?' : `Phone answer of ${person.name}.`, created_at: ago(47.9), turn_started_at_ms: now - 48 * HOUR + i * 5000,
    })));
    add('screening_v2.assessments', {
      id: id('assessment'), session_id: id('session'), candidate_id: person.id, source: 'phone', overall_score: 72, recommendation: 'advance', ...RATINGS,
      summary: `Phone summary of ${person.name}.`, schema_version: 1, revision: 1, scoring_status: 'complete', raw: { overall_score: 72, recommendation: 'advance' },
      provenance: PROVENANCE, created_at: ago(46), updated_at: ago(46),
    });
    add('screening_v2.hiku_candidate_reviews', {
      id: id('review'), candidate_id: person.id, session_id: id('session'), assessment_id: id('assessment'), assessment_revision: 1, role_id: id('role'), packet_sha256: sha(`packet ${owner}`),
      packet_version: 1, reviewer_prompt_sha256: sha('suite prompt'), model: 'suite', effort: 'low', verdict: 'select', scorer_recommendation: 'advance', agreement: 'agrees', confidence: 'high',
      summary: `Hiku summary of ${person.name}.`, created_at: ago(40),
    });

    // The R1 interview.
    // A retake is still owed, so whoever may run rounds is offered it.
    add('screening_v2.interview_rounds', {
      id: id('round'), candidate_id: person.id, role_id: id('role'), kind: 'sales_r1', status: 'completed', link_token_digest: sha(`link ${owner}`), expires_at: ahead(48), attempts_allowed: 2,
      attempts_counted: 1, starts_used: 1, recommendation: 'hold', overall: 64, created_by: staff, created_at: ago(30 + n), updated_at: ago(22), charged_attempt_number: 1,
      candidate_status_at_send: 'screened',
    });
    add('screening_v2.call_sessions', {
      id: id('r1session'), candidate_id: person.id, role_id: id('role'), mode: 'live', provider: 'livekit-r1', status: 'completed', external_call_id: `suite-r1-${owner}`, current_question_index: 0,
      started_at: ago(24), ended_at: ago(23.7), duration_sec: 1200, created_at: ago(24), updated_at: ago(23), owner_id: ownerId, interview_round_id: id('round'),
    });
    add('screening_v2.interview_round_attempts', {
      session_id: id('r1session'), round_id: id('round'), attempt_number: 1, persona_id: 'p1_career_switcher', persona_version: 1, persona_variant: 'a', counted: true, outcome: 'complete',
      nonce_digest: sha(`nonce ${owner}`), created_at: ago(24),
    });
    add('screening_v2.transcript_turns', ...['bot', 'candidate'].map((speaker, i) => ({
      id: idOf('turn', 100 * (n + 1) + 50 + i), session_id: id('r1session'), turn_index: i, speaker,
      text: speaker === 'bot' ? 'Shall we begin?' : `R1 answer of ${person.name}.`, created_at: ago(23.9), turn_started_at_ms: now - 24 * HOUR + i * 5000,
    })));
    add('screening_v2.assessments', {
      id: id('r1assessment'), session_id: id('r1session'), candidate_id: person.id, source: 'r1', overall_score: 64, recommendation: 'hold', summary: `R1 summary of ${person.name}.`, schema_version: 1,
      revision: 1, scoring_status: 'complete', raw: { overall_score: 64, recommendation: 'hold' }, provenance: PROVENANCE, created_at: ago(22), updated_at: ago(22),
    });
    rows.push(['sql', `update screening_v2.interview_rounds set assessment_id = '${id('r1assessment')}' where id = '${id('round')}';
      update screening_v2.ashby_application_links set session_id = '${id('session')}', assessment_id = '${id('assessment')}' where id = '${id('link')}';`]);

    if (booked) {
      add('screening_v2.phone_appointments', {
        id: id('appointment'), engagement_id: id('engagement'), starts_at: at(tomorrow11 + n * HOUR), ends_at: at(tomorrow11 + n * HOUR + HOUR / 2), ist_date: istDate(-24),
        status: 'scheduled', source: 'hr_manual', created_by: staff, created_at: ago(20), updated_at: ago(20),
      });
    }
    add('screening_v2.recruiter_notes', { id: id('note'), candidate_id: person.id, author_id: staff, note: `Staff note on ${person.name}.`, created_at: ago(10) });
    add('screening_v2.data_subject_requests', { id: id('dsar'), candidate_id: person.id, request_type: 'export', requested_by: LOGINS.admin.id, created_at: ago(5), updated_at: ago(5) });
    add('screening_v2.whatsapp_threads', {
      id: id('thread'), application_link_id: id('link'), candidate_id: person.id, lane: 'warm', recipient_sha256: sha(person.phone), question_sent_at: ago(50), last_outbound_at: ago(50),
      last_activity_at: ago(50), created_at: ago(50), updated_at: ago(50),
    });
  });

  add('screening_v2.ashby_stage_catalog', ...OWNERS.flatMap((owner) => [
    { stage_id: `suite-ai-${owner}`, interview_plan_id: `suite-plan-${owner}`, title: 'Hello Christy', stage_type: 'Active', order_in_plan: 1, milestone: 'christy', milestone_source: 'default' },
    { stage_id: `suite-ta-${owner}`, interview_plan_id: `suite-plan-${owner}`, title: 'TA Screen', stage_type: 'Active', order_in_plan: 2, milestone: 'other', milestone_source: 'default' },
  ]));
  add('screening_v2.scorecard_metric_library', {
    id: idOf('metric', 1), key: 'suite_listening', name: 'Suite listening', default_instruction: 'Does the person listen?', rubric: { 1: 'no', 2: 'weak', 3: 'good', 4: 'strong' },
    created_by: LOGINS.admin.id,
  });
  // The R1 agent every R1 round runs on.
  rows.push(['sql', `insert into screening_v2.roles (id, title, jd, is_active, interview_kind)
      select '${idOf('role', 1)}', 'Suite R1 agent', 'Sell', true, 'sales_r1' where not exists (select 1 from screening_v2.roles where interview_kind = 'sales_r1');
    update screening_v2.r1_settings set enabled = true, paused = false;
    update screening_v2.hiku_runtime_state set login_state = 'ok', brain_last_ok_at = now(), allowance_utilization = 0.1;`]);
  return { rows, files };
}

const quote = (value) => `'${String(value).replaceAll("'", "''")}'`;

/**
 * Tables whose own triggers only let a record be born new and move step by step. The seed writes finished
 * ones, so their triggers are off for exactly those inserts; every other table's run as in production.
 */
const BORN_FINISHED = new Set(['screening_v2.call_sessions']);

/** The seed as one SQL transaction. Only the columns a row names are written; the rest keep their defaults. */
export function seedSql(rows) {
  const statements = rows.flatMap(([table, list]) => {
    if (table === 'sql') return [list];
    return list.map((row) => {
      const columns = Object.keys(row).map((c) => `"${c}"`).join(', ');
      const [off, on] = BORN_FINISHED.has(table) ? ['set local session_replication_role = replica;\n', '\nset local session_replication_role = origin;'] : ['', ''];
      return `\\echo ${table}\n${off}insert into ${table} (${columns}) select ${columns} from jsonb_populate_record(null::${table}, ${quote(JSON.stringify(row))}::jsonb);${on}`;
    });
  });
  return `begin;\n${statements.join('\n')}\ncommit;\nanalyze;`;
}
