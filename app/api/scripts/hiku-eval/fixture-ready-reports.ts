/**
 * The ready-made reports' database reader of the offline evaluation. The REAL report (ready-reports/daily-funnel.ts)
 * builds its fixed structured queries; this fake answers them from `fixtures/ready-reports.json` (invented counts)
 * instead of the database: it tells the figures apart by the query's own shape (candidates = imported; phone attempts
 * with an outcome filter = connected, without = dialled; ta_decisions grouped by decision = decided, with the scorecard
 * filter or without; ta_decisions joined to the stage catalogue = select by stage) and the scope by its filter value.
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
  select_by_stage: Array<{ title: string; order_in_plan: number | null; milestone: string; count: number }>;
}
interface FixtureFile {
  daily_funnel: { all: Counts; jobs: Record<string, Counts>; agents: Record<string, Counts> };
}

interface Cond { column?: string; op?: string; value?: unknown }
interface Spec { from?: string; join?: unknown; where?: Cond[] }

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
        const d = where.some((w) => w.column === 'ta_decisions.has_ai_scorecard') ? counts.decided_with_card : counts.decided_all;
        return ok(['ta_decision', column], [
          ...(d.accepted > 0 ? [{ ta_decision: 'accepted', [column]: d.accepted }] : []),
          ...(d.rejected > 0 ? [{ ta_decision: 'rejected', [column]: d.rejected }] : []),
        ]);
      }
      return { ok: false, code: 'db_query_error' };
    },
  };
}
