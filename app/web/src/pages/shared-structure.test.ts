import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * M039: structural guards for what a shared viewer gets (the style of
 * r1-structure.test.ts): the route guard decides for them before any shell, the
 * real candidate page and R1 review are what they read, the shared-only page
 * reaches neither the app shell, the live-call panel nor the browser's database
 * client and has no way out but Sign out, and the sign-in return-to allows the
 * two shared links only. The import graph is walked from the shared-only page;
 * the auth context and the API module are the two sanctioned gateways (they hold
 * the session and the token) and are not walked into.
 */

const ROOT = process.cwd();

const read = (file: string): string => readFileSync(resolve(ROOT, file), 'utf8');
const codeOf = (file: string): string =>
  read(file).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\{\/\*[\s\S]*?\*\/\}/g, '');

const SHARED_ONLY_PAGE = 'src/pages/SharedOnlyPage.tsx';

/** Modules the walk does not enter: they hold the session and the token, and are the only way to them. */
const GATEWAYS = new Set(['src/lib/auth.tsx', 'src/api.ts']);

function resolveImport(fromFile: string, spec: string): string | null {
  if (!spec.startsWith('.')) return null;
  const base = resolve(ROOT, dirname(fromFile), spec);
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, join(base, 'index.ts'), join(base, 'index.tsx')]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      return relative(ROOT, candidate).replace(/\\/g, '/');
    }
  }
  return null;
}

function importsOf(file: string): string[] {
  const code = codeOf(file);
  const specs = [
    ...code.matchAll(/\bfrom\s+['"]([^'"]+)['"]/g),
    ...code.matchAll(/\bimport\(\s*['"]([^'"]+)['"]\s*\)/g),
    ...code.matchAll(/^\s*import\s+['"]([^'"]+)['"]/gm),
  ].map((match) => match[1]);
  return specs.map((spec) => resolveImport(file, spec)).filter((resolved): resolved is string => resolved !== null);
}

/** Every module reachable from the shared-only page, gateways excluded (but recorded). */
function reachable(): { files: Set<string>; gateways: Set<string> } {
  const files = new Set<string>();
  const gateways = new Set<string>();
  const queue = [SHARED_ONLY_PAGE];
  while (queue.length > 0) {
    const file = queue.shift()!;
    if (GATEWAYS.has(file)) {
      gateways.add(file);
      continue;
    }
    if (files.has(file)) continue;
    files.add(file);
    for (const next of importsOf(file)) queue.push(next);
  }
  return { files, gateways };
}

describe('the shared-only page stays out of the app shell and the database client', () => {
  const { files, gateways } = reachable();

  it('walks a real graph from the page', () => {
    expect(files).toContain(SHARED_ONLY_PAGE);
    expect(files).toContain('src/components/navigation/index.ts');
    expect(files.size).toBeGreaterThan(3);
    expect(gateways).toEqual(new Set(['src/lib/auth.tsx']));
  });

  it.each([
    'src/components/Layout.tsx',
    'src/components/LiveCallPanel.tsx',
    'src/components/LiveKitCallCard.tsx',
    'src/lib/supabase.ts',
    'src/lib/api-client.ts',
    'src/pages/CandidateDetailPage.tsx',
    'src/pages/R1ReviewPage.tsx',
  ])('never reaches %s', (forbidden) => {
    expect(files.has(forbidden), `${forbidden} is reachable from the shared-only page`).toBe(false);
  });

  it('no module it reaches talks to the database, the storage or the network itself', () => {
    for (const file of files) {
      const code = codeOf(file);
      expect(code, `${file} imports the Supabase client`).not.toMatch(/lib\/supabase['"]|@supabase\/supabase-js/);
      expect(code, `${file} calls fetch`).not.toMatch(/\bfetch\(/);
    }
  });
});

describe('the shared-only page has no way out but Sign out', () => {
  it('imports no router link and draws no anchor', () => {
    const code = codeOf(SHARED_ONLY_PAGE);
    expect(code).not.toMatch(/\b(Link|NavLink)\b/);
    expect(code).not.toMatch(/<a[\s>]/);
    expect(code).not.toMatch(/\bhref\b/);
  });

  it('subscribes to nothing and keeps nothing in web storage', () => {
    const code = codeOf(SHARED_ONLY_PAGE);
    expect(code).not.toMatch(/\.channel\(|\.subscribe\(|postgres_changes/);
    expect(code).not.toMatch(/localStorage|sessionStorage|indexedDB/);
    expect(code).not.toMatch(/dangerouslySetInnerHTML|innerHTML/);
  });
});

describe('the guard decides for a shared viewer before any shell', () => {
  const guard = codeOf('src/components/ProtectedRoute.tsx');

  it('checks the shared viewer before the Outlet, the role redirect and the role gate', () => {
    const shared = guard.indexOf("principal === 'shared_viewer'");
    expect(shared).toBeGreaterThan(-1);
    expect(shared).toBeLessThan(guard.indexOf('<Outlet />'));
    expect(shared).toBeLessThan(guard.indexOf('if (role === null) {'));
    expect(shared).toBeLessThan(guard.indexOf('if (requireRole && role !== requireRole)'));
    // …and after the session and access checks, so nothing renders before the answer is in.
    expect(shared).toBeGreaterThan(guard.indexOf('if (isRoleLoading) {'));
    expect(shared).toBeGreaterThan(guard.indexOf('if (!isAuthenticated) {'));
  });

  it('gives a shared viewer the REAL candidate page and R1 review, lazily', () => {
    const files = codeOf('src/lib/first-page.ts');
    expect(guard).toContain("lazyPage(loadCandidateDetailPage, 'CandidateDetailPage')");
    expect(files).toContain("export const loadCandidateDetailPage = pageFile(() => import('../pages/CandidateDetailPage'));");
    expect(guard).toContain("lazyPage(loadR1ReviewPage, 'R1ReviewPage')");
    expect(files).toContain("export const loadR1ReviewPage = pageFile(() => import('../pages/R1ReviewPage'));");
    // The bare shell has no way out but Sign out: no router link, no anchor, no Layout.
    expect(guard).not.toMatch(/\b(Link|NavLink)\b/);
    expect(guard).not.toMatch(/<a[\s>]/);
    expect(guard).not.toMatch(/\bLayout\b/);
    const app = codeOf('src/App.tsx');
    // The shared-only page is public: it sits before the protected recruiter routes.
    expect(app).toContain('<Route path="/shared-only" element={<SharedOnlyPage />} />');
    expect(app.indexOf('path="/shared-only"')).toBeLessThan(app.indexOf('<ProtectedRoute />'));
  });

  it('adds exactly the two shared links (and their one tab key) and a shared bucket to the return-to allowlist', () => {
    const returnTo = codeOf('src/lib/return-to.ts');
    expect(returnTo).toContain('export const SHARED_CANDIDATE_LINK = new RegExp(`^/candidates/(${UUID})$`);');
    expect(returnTo).toContain('export const SHARED_INTERVIEW_LINK = new RegExp(`^/interviews/(${UUID})$`);');
    expect(returnTo).toContain('export const SHARED_BUCKET_LINK = new RegExp(`^/buckets/(${UUID})$`);');
    const list = returnTo.match(/const ALLOWED_RETURN_TO: readonly RegExp\[\] = \[([\s\S]*?)\];/);
    expect(list).not.toBeNull();
    expect(list![1].split(',').map((entry) => entry.trim()).filter(Boolean)).toEqual([
      'new RegExp(`^/ashby/review/${UUID}$`)',
      'SHARED_CANDIDATE_LINK',
      'SHARED_INTERVIEW_LINK',
      'SHARED_BUCKET_LINK',
      // M039: the same two links with one `tab` key from the page's own closed list.
      'new RegExp(`^/candidates/${UUID}[?]tab=${CANDIDATE_TABS}$`)',
      'new RegExp(`^/interviews/${UUID}[?]tab=${REVIEW_TABS}$`)',
    ]);
    expect(returnTo).toContain("const CANDIDATE_TABS = '(?:phone|r1|profile)';");
    expect(returnTo).toContain("const REVIEW_TABS = '(?:overview|briefing|resume|recording)';");
  });
});
