/**
 * Ask Hiku, slice M (design M3): the areas a "My Hiku agent" may use, and what they mean for the tools.
 *
 * An agent's areas ONLY NARROW. A tool is usable under an agent when the user's role and the switches
 * already allow it (the registry decides that, unchanged) AND its area is ticked. Nothing an agent holds can
 * switch a tool on, lift a role check, or skip the Confirm card: live tools stay live tools.
 *
 *   candidates  candidates.*, candidate.*, lexy.rounds, lexy.meet_bookings
 *   agents      agents.*, scorecard.*, scorebar.*, attachments.*, lexy.settings, lexy.usage
 *   calling     phone.*, dialler.*, recordings.*
 *   ashby       ashby.* (the two Ashby writes are live tools, so they also need actions)
 *   ashby AND calling  changes.list (the change log shows Ashby changes and calling changes)
 *   candidates AND calling  job.pipeline (a job's groups, and why its in-process people wait for a call)
 *   reports     report.*, audit.*, candidates.summary
 *   (all data)  db.* reads every view, so only when candidates, agents, calling, Ashby AND reports are all on
 *               (ashby.read is the Ashby area, by its prefix)
 *   actions     every live or draft tool (each still needs its own area too, and its card)
 *
 * Always usable, whatever is ticked: hiku.status, calc.compute, memory.propose,
 * agents_mine.propose, and the tools that STOP calls (HIKU_STOP_CALL_TOOLS, ruling R63): an agent can never
 * stand between a person and the emergency stop.
 *
 * A tool this table does not know is refused under an agent (fail closed); a test pins every registered
 * tool to an area, so a new tool must be placed here before it ships.
 */

import { HIKU_STOP_CALL_TOOLS, type HikuToolClass } from '../tools/registry.js';

export const AGENT_AREAS = ['candidates', 'agents', 'calling', 'ashby', 'reports', 'actions'] as const;
export type HikuAgentArea = (typeof AGENT_AREAS)[number];
export type HikuAgentAreas = Readonly<Record<HikuAgentArea, boolean>>;

/** Tools any agent may use (no data of an area, or a stop). */
export const AGENT_ALWAYS_TOOLS: ReadonlySet<string> = new Set([
  'hiku.status',
  'calc.compute',
  'memory.propose',
  'agents_mine.propose',
  ...HIKU_STOP_CALL_TOOLS,
]);

const EXACT: Readonly<Record<string, Exclude<HikuAgentArea, 'actions'>>> = Object.freeze({
  // Review N1: the list is mostly about candidates; its calling and Ashby items follow those areas.
  'attention.today': 'candidates',
  'lexy.rounds': 'candidates',
  'lexy.meet_bookings': 'candidates',
  'lexy.settings': 'agents',
  'lexy.usage': 'agents',
  'candidates.summary': 'reports',
});

/** Tools that show data of more than one area: every listed area must be on (R71: the change log). */
const MULTI: Readonly<Record<string, ReadonlyArray<Exclude<HikuAgentArea, 'actions'>>>> = Object.freeze({
  'changes.list': ['ashby', 'calling'],
  // Calibration slice 1: where everyone in a job is (candidates) and why the in-process ones wait (calling).
  'job.pipeline': ['candidates', 'calling'],
});

const PREFIX: ReadonlyArray<readonly [string, Exclude<HikuAgentArea, 'actions'>]> = [
  ['candidates.', 'candidates'],
  ['candidate.', 'candidates'],
  // A bucket is a saved set of candidates. Its two writes are live tools, so under a "My Hiku agent" they also need Actions.
  ['bucket.', 'candidates'],
  ['agents.', 'agents'],
  ['scorecard.', 'agents'],
  ['scorebar.', 'agents'],
  ['attachments.', 'agents'],
  ['phone.', 'calling'],
  ['dialler.', 'calling'],
  ['recordings.', 'calling'],
  ['ashby.', 'ashby'],
  ['report.', 'reports'],
  ['audit.', 'reports'],
];

/** The data areas db.* needs, all of them (it reads everything). */
const ALL_DATA: ReadonlyArray<Exclude<HikuAgentArea, 'actions'>> = ['candidates', 'agents', 'calling', 'ashby', 'reports'];

/** The data area of a tool, 'always' for the tools above, or null when the tool is not placed. */
export function toolArea(name: string): Exclude<HikuAgentArea, 'actions'> | 'always' | 'all_data' | 'multi' | null {
  if (AGENT_ALWAYS_TOOLS.has(name)) return 'always';
  if (name.startsWith('db.')) return 'all_data';
  if (Object.prototype.hasOwnProperty.call(MULTI, name)) return 'multi';
  if (Object.prototype.hasOwnProperty.call(EXACT, name)) return EXACT[name];
  for (const [prefix, area] of PREFIX) if (name.startsWith(prefix)) return area;
  return null;
}

/** All areas on but actions (the form's starting point and the database default). */
export const DEFAULT_AGENT_AREAS: HikuAgentAreas = Object.freeze({
  candidates: true,
  agents: true,
  calling: true,
  ashby: true,
  reports: true,
  actions: false,
});

/** A complete areas object from untrusted input: every key present and boolean, or null. */
export function parseAreas(value: unknown): HikuAgentAreas | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (Object.keys(v).length !== AGENT_AREAS.length) return null;
  const out = {} as Record<HikuAgentArea, boolean>;
  for (const a of AGENT_AREAS) {
    if (typeof v[a] !== 'boolean') return null;
    out[a] = v[a] as boolean;
  }
  return Object.freeze(out);
}

/**
 * The narrowing predicate for one agent: given a tool's name and class, may the model use it under this
 * agent? It never answers true for a tool the registry would refuse: the registry checks role and switch
 * first, and this only takes away.
 */
export function agentToolFilter(areas: HikuAgentAreas, classOf: (name: string) => HikuToolClass | null): (name: string) => boolean {
  return (name: string) => {
    const area = toolArea(name);
    if (area === 'always') return true;
    if (area === 'all_data') {
      if (!ALL_DATA.every((a) => areas[a] === true)) return false;
    } else if (area === 'multi') {
      if (!MULTI[name].every((a) => areas[a] === true)) return false;
    } else if (area === null || areas[area] !== true) return false;
    const cls = classOf(name);
    if (cls === null) return false;
    return cls === 'read' || areas.actions === true;
  };
}
