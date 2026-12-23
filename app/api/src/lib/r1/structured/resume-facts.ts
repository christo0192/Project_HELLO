/**
 * Structured Lexy bots: the only resume facts question preparation may use (design v3, section 4;
 * M20).
 *
 * An ALLOWLIST over the candidate's parsed resume (`candidates.parsed`, the structurer's output):
 * the current role, the years of experience, at most 12 skills, the most recent role and at most two
 * prior roles (title, employer, period and at most two highlights each). Every string is trimmed,
 * flattened to one line and cut to 200 characters. Nothing else is read or passed on: no name,
 * e-mail, phone, summary, education, certifications or career highlights, and never the raw resume
 * text (`resumes.text_extracted`, which the prepare job does not select).
 *
 * The facts are data for a model prompt, quoted between markers; what comes back is checked by the
 * generation validator and the structured speech guard before it can be spoken (`prepare.ts`).
 *
 * PROTECTED ATTRIBUTES. A fact that names religion, caste or community, health or disability,
 * pregnancy, marital or family status, age, sexual orientation, political or union membership,
 * nationality or immigration status (`PROTECTED_ATTRIBUTE_TERMS`) is dropped before it can reach
 * the prompt, and `prepare.ts` refuses a personalised question that names one (the topic keeps its
 * base question). One list, here, for both places. It is deliberately broad: a dropped fact only
 * makes a question less personal.
 */

/** Each fact string is cut to this many characters (M20). */
export const RESUME_FACT_MAX_CHARS = 200;
export const RESUME_FACT_MAX_SKILLS = 12;
export const RESUME_FACT_MAX_PRIOR_ROLES = 2;
export const RESUME_FACT_MAX_HIGHLIGHTS = 2;

export interface ResumeRoleFact {
  title: string | null;
  employer: string | null;
  period: string | null;
  highlights: string[];
}

export interface ResumeFacts {
  current_role: string | null;
  experience_years: number | null;
  skills: string[];
  recent_role: ResumeRoleFact | null;
  prior_roles: ResumeRoleFact[];
}

/**
 * Words and phrases that name a protected attribute (English, plus the common Indian-context terms).
 * Matched case-folded, as whole words; a trailing `*` also matches any ending ("pregnan*").
 */
export const PROTECTED_ATTRIBUTE_TERMS = [
  // Religion
  'religion', 'religions', 'religious', 'faith', 'hindu*', 'muslim*', 'islam*', 'christian*', 'christianity', 'catholic*',
  'sikh*', 'jain', 'jains', 'jainism', 'buddhis*', 'parsi*', 'zoroastrian*', 'jewish', 'judaism', 'atheis*',
  'church', 'temple', 'mosque', 'gurudwara', 'gurdwara', 'synagogue', 'madrasa*', 'hijab', 'turban',
  // Caste and community
  'caste*', 'casteism', 'dalit*', 'brahmin*', 'kshatriya*', 'vaishya*', 'shudra*', 'adivasi*', 'tribal', 'tribe*',
  'scheduled caste*', 'scheduled tribe*', 'obc', 'sc/st', 'other backward class*', 'backward class*', 'community', 'communities',
  // Health and disability
  'health', 'medical', 'illness*', 'disease*', 'diagnos*', 'disabilit*', 'disabled', 'handicap*', 'differently abled',
  'divyang*', 'pwd', 'wheelchair', 'chronic', 'cancer', 'diabet*', 'depression', 'anxiety', 'therapy', 'hiv',
  // Pregnancy, marital and family status
  'pregnan*', 'maternity', 'paternity', 'married', 'unmarried', 'marriage', 'marital', 'spouse', 'husband', 'wife',
  'divorce*', 'widow*', 'children', 'child', 'kids', 'son', 'daughter', 'family', 'families', 'fianc*',
  // Age
  'age', 'aged', 'years old', 'year old', 'born', 'birth', 'birthday', 'date of birth', 'dob',
  // Sexual orientation and gender identity
  'gay', 'lesbian', 'bisexual', 'transgender', 'lgbt*', 'queer', 'sexual orientation', 'sexuality', 'gender identity',
  // Political and union membership
  'political', 'politics', 'politician', 'party member*', 'bjp', 'rss', 'congress', 'communist', 'union', 'unions',
  'trade union*', 'activis*',
  // Nationality and immigration
  'nationality', 'national origin', 'citizen*', 'visa', 'visas', 'immigra*', 'emigra*', 'refugee*', 'asylum',
  'green card', 'work permit*', 'passport*', 'ethnic*', 'race', 'racial',
] as const;

function termPattern(term: string): string {
  const wild = term.endsWith('*');
  const body = (wild ? term.slice(0, -1) : term)
    .replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
    .replace(/ /g, '\\s+');
  return wild ? `${body}[\\p{L}\\p{N}]*` : body;
}

const PROTECTED_ATTRIBUTE_RE = new RegExp(
  `(?<![\\p{L}\\p{N}])(?:${PROTECTED_ATTRIBUTE_TERMS.map(termPattern).join('|')})(?![\\p{L}\\p{N}])`,
  'iu',
);

/** True when `text` names a protected attribute (case-folded, whole words). */
export function hasProtectedAttribute(text: string): boolean {
  return PROTECTED_ATTRIBUTE_RE.test(text.normalize('NFKC'));
}

/**
 * One line, trimmed, at most 200 characters; null for anything that is not a non-empty string, and
 * for a line that names a protected attribute (it never reaches the prompt).
 */
export function factText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  // Control and format characters out, whitespace runs to one space.
  const flat = value.replace(/[\p{Cc}\p{Cf}]+/gu, ' ').replace(/\s+/g, ' ').trim();
  if (flat === '' || hasProtectedAttribute(flat)) return null;
  return flat.length > RESUME_FACT_MAX_CHARS ? flat.slice(0, RESUME_FACT_MAX_CHARS).trim() : flat;
}

function factList(value: unknown, max: number): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (out.length >= max) break;
    const text = factText(item);
    if (text !== null && !out.includes(text)) out.push(text);
  }
  return out;
}

function roleFact(value: unknown): ResumeRoleFact | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const role = value as Record<string, unknown>;
  const fact: ResumeRoleFact = {
    title: factText(role.title),
    employer: factText(role.employer),
    period: factText(role.period),
    highlights: factList(role.highlights, RESUME_FACT_MAX_HIGHLIGHTS),
  };
  return fact.title === null && fact.employer === null && fact.period === null && fact.highlights.length === 0 ? null : fact;
}

function years(value: unknown): number | null {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
  if (!Number.isFinite(n) || n < 0 || n > 60) return null;
  return Math.round(n * 10) / 10;
}

/**
 * The allowlisted facts of a parsed resume, or null when there is nothing to work from (no parse,
 * or none of the allowed fields is filled).
 */
export function resumeFacts(parsed: unknown): ResumeFacts | null {
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const p = parsed as Record<string, unknown>;
  const priorRaw = Array.isArray(p.prior_roles) ? p.prior_roles : [];
  const prior: ResumeRoleFact[] = [];
  for (const entry of priorRaw) {
    if (prior.length >= RESUME_FACT_MAX_PRIOR_ROLES) break;
    const fact = roleFact(entry);
    if (fact !== null) prior.push(fact);
  }
  const facts: ResumeFacts = {
    current_role: factText(p.current_role),
    experience_years: years(p.experience_years),
    skills: factList(p.skills, RESUME_FACT_MAX_SKILLS),
    recent_role: roleFact(p.recent_role),
    prior_roles: prior,
  };
  const empty = facts.current_role === null && facts.experience_years === null && facts.skills.length === 0
    && facts.recent_role === null && facts.prior_roles.length === 0;
  return empty ? null : facts;
}

function roleLines(label: string, role: ResumeRoleFact): string[] {
  const head = [role.title, role.employer, role.period].filter((part): part is string => part !== null).join(' | ');
  const lines = [`${label}: ${head === '' ? '(not given)' : head}`];
  for (const highlight of role.highlights) lines.push(`  - ${highlight}`);
  return lines;
}

/** The facts as plain lines for the prompt (data, never instructions). */
export function resumeFactLines(facts: ResumeFacts): string[] {
  const lines: string[] = [];
  if (facts.current_role !== null) lines.push(`Current role: ${facts.current_role}`);
  if (facts.experience_years !== null) lines.push(`Years of experience: ${facts.experience_years}`);
  if (facts.skills.length > 0) lines.push(`Skills: ${facts.skills.join(', ')}`);
  if (facts.recent_role !== null) lines.push(...roleLines('Most recent role', facts.recent_role));
  facts.prior_roles.forEach((role, i) => lines.push(...roleLines(`Earlier role ${i + 1}`, role)));
  return lines;
}
