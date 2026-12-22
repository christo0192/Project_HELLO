/**
 * The ready-made reports' database reader of the offline evaluation. The REAL report (ready-reports/daily-funnel.ts)
 * builds its fixed structured queries; this fake answers them from `fixtures/ready-reports.json` (invented counts)
 * instead of the database: it tells the figures apart by the query's own shape (candidates = imported; phone attempts
 * with an outcome filter = connected, without = dialled; ta_decisions grouped by decision, scorecard and day = decided; ta_decisions joined to the stage catalogue = select by stage) and the scope by its filter value.
 */

import { readFileSync } from 'node:fs';
import type { HikuDbQueryOutcome } from '../../src/lib/hiku/reads/db-reader.js';

interface Decided { accepted: number; rejected: number }
interface Counts {
  imported: number;
  dialled: number;
  connected: number;
  decided_with_card: Decided;
  decided_all: Decided;
  /** Decisions with no date on record, candidates with an AI scorecard (all days). */
  undated?: number;
  select_by_stage: Array<{ title: string; order_in_plan: number | null; milestone: string; count: number }>;
}
interface FixtureFile {
  daily_funnel: { all: Counts; jobs: Record<string, Counts>; agents: Record<string, Counts> };
}

interface Cond { column?: string; op?: string; value?: unknown }
interface Spec { from?: string; join?: unknown; where?: Cond[]; any_of?: Cond[] }

const ok = (columns: string[], rows: Array<Record<string, unknown>>): HikuDbQueryOutcome => ({
  ok: true, columns: columns.map((name) => ({ name, class: 'structured' as const })), rows, row_count: rows.length, more: false, cut: false,
});

export function fixtureReadyDb(dir: URL): { query(spec: unknown): Promise<HikuDbQueryOutcome> } {
  const file = JSON.parse(readFileSync(new URL('ready-reports.json', dir), 'utf8')) as FixtureFile;
  return {
    async query(raw: unknown): Promise<HikuDbQueryOutcome> {
      const spec = (raw ?? {}) as Spec;
      const where = spec.where ?? [];
      const valueOf = (column: string): string | null => {
        const c = where.find((w) => w.column === column && w.op === 'eq');
        return typeof c?.value === 'string' ? c.value : null;
      };
      const job = valueOf('applications.job_mapping_id') ?? valueOf('ta_decisions.job_mapping_id');
      const agent = valueOf('phone_engagements.role_id') ?? valueOf('candidates.role_id') ?? valueOf('ta_decisions.role_id');
      const counts = job ? file.daily_funnel.jobs[job] : agent ? file.daily_funnel.agents[agent] : file.daily_funnel.all;
      if (!counts) return { ok: false, code: 'db_query_error' };
      const column = 'count_distinct_candidate_id';
      if (spec.from === 'candidates') return ok([column], [{ [column]: counts.imported }]);
      if (spec.from === 'phone_attempts') {
        return ok([column], [{ [column]: where.some((w) => w.column === 'outcome_class') ? counts.connected : counts.dialled }]);
      }
      if (spec.from === 'ta_decisions' && spec.join) {
        return ok(['title', 'order_in_plan', 'milestone', column], counts.select_by_stage.map((s) => ({ title: s.title, order_in_plan: s.order_in_plan, milestone: s.milestone, [column]: s.count })));
      }
      if (spec.from === 'ta_decisions') {
        // One grouped read: decision x scorecard x day (the asked day, or null for no date on record).
        const day = (spec.any_of ?? []).find((c) => c.op === 'eq')?.value as string;
        const other = (all: Decided, card: Decided): Decided => ({ accepted: Math.max(0, all.accepted - card.accepted), rejected: Math.max(0, all.rejected - card.rejected) });
        const card = counts.decided_with_card;
        const rest = other(counts.decided_all, card);
        const row = (ta_decision: string, has_ai_scorecard: boolean, decided_on_ist: string | null, n: number) => ({ ta_decision, has_ai_scorecard, decided_on_ist, [column]: n });
        return ok(['ta_decision', 'has_ai_scorecard', 'decided_on_ist', column], [
          ...(card.accepted > 0 ? [row('accepted', true, day, card.accepted)] : []),
          ...(card.rejected > 0 ? [row('rejected', true, day, card.rejected)] : []),
          ...(rest.accepted > 0 ? [row('accepted', false, day, rest.accepted)] : []),
          ...(rest.rejected > 0 ? [row('rejected', false, day, rest.rejected)] : []),
          ...((counts.undated ?? 0) > 0 ? [row('accepted', true, null, counts.undated as number)] : []),
        ]);
      }
      return { ok: false, code: 'db_query_error' };
    },
  };
}
