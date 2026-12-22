/**
 * The ready-made reports' database reader of the offline evaluation. The REAL report (ready-reports/daily-funnel.ts)
 * builds its fixed structured queries; this fake answers them from `fixtures/ready-reports.json` (invented counts)
 * instead of the database: it tells the three figures apart by the query's own shape (applications = imported;
 * phone attempts with an outcome filter = connected; without = dialled) and the scope by its filter value.
 */

import { readFileSync } from 'node:fs';
import type { HikuDbQueryOutcome } from '../../src/lib/hiku/reads/db-reader.js';

interface Counts { imported: number; dialled: number; connected: number }
interface FixtureFile {
  daily_funnel: { all: Counts; jobs: Record<string, Counts>; agents: Record<string, Counts> };
}

interface Cond { column?: string; op?: string; value?: unknown }
interface Spec { from?: string; where?: Cond[] }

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
      const job = valueOf('applications.job_mapping_id');
      const agent = valueOf('phone_engagements.role_id') ?? valueOf('candidates.role_id');
      const counts = job ? file.daily_funnel.jobs[job] : agent ? file.daily_funnel.agents[agent] : file.daily_funnel.all;
      if (!counts) return { ok: false, code: 'db_query_error' };
      const figure = spec.from === 'applications' ? counts.imported : where.some((w) => w.column === 'outcome_class') ? counts.connected : counts.dialled;
      return { ok: true, columns: [{ name: 'count_distinct_candidate_id', class: 'structured' }], rows: [{ count_distinct_candidate_id: figure }], row_count: 1, more: false, cut: false };
    },
  };
}
