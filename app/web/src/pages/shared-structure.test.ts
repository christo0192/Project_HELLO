import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * M039: structural guards for the shared candidate page (the style of
 * r1-structure.test.ts).
 *
 * What a shared viewer's page is built from must never reach the app shell, the
 * live-call panel or the browser's own database client, and the page calls one
 * thing: the shared route for its link. The import graph is walked from the
 * shared page's own files; the auth context and the API module are the two
 * sanctioned gateways (they hold the session and the token) and are not walked
 * into.
 */

const ROOT = process.cwd();
const SRC = resolve(ROOT, 'src');

const read = (file: string): string => readFileSync(resolve(ROOT, file), 'utf8');
const codeOf = (file: string): string =>
  read(file).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\{\/\*[\s\S]*?\*\/\}/g, '');

function walkDir(directory: string): string[] {
  const found: string[] = [];
  for (const name of readdirSync(resolve(ROOT, directory))) {
    const rel = join(directory, name).replace(/\\/g, '/');
    if (statSync(resolve(ROOT, rel)).isDirectory()) found.push(...walkDir(rel));
    else found.push(rel);
  }
  return found;
}

/** The shared page's own files: the two pages and the shared-view components. */
const OWN_FILES = [
  'src/pages/SharedCandidatePage.tsx',
  'src/pages/SharedOnlyPage.tsx',
  ...walkDir('src/components/shared-view'),
].filter((file) => /\.(ts|tsx)$/.test(file) && !/\.test\.(ts|tsx)$/.test(file));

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

/** Every module reachable from the shared page's own files, gateways excluded (but recorded). */
function reachable(): { files: Set<string>; gateways: Set<string> } {
  const files = new Set<string>();
  const gateways = new Set<string>();
  const queue = [...OWN_FILES];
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

describe('the shared page stays out of the app shell and the database client', () => {
  const { files, gateways } = reachable();

  it('walks a real graph that includes the page and its parts', () => {
    expect(OWN_FILES).toContain('src/pages/SharedCandidatePage.tsx');
    expect(OWN_FILES).toContain('src/components/shared-view/SharedScorecardView.tsx');
    expect(OWN_FILES).toContain('src/components/shared-view/useSharedView.ts');
    expect(files.size).toBeGreaterThan(20);
    expect(files).toContain('src/components/talent/CandidateScorecardV2.tsx');
    expect(gateways).toEqual(new Set(['src/lib/auth.tsx', 'src/api.ts']));
    expect(existsSync(SRC)).toBe(true);
  });

  it.each([
    'src/components/Layout.tsx',
    'src/components/LiveCallPanel.tsx',
    'src/components/LiveKitCallCard.tsx',
    'src/lib/supabase.ts',
    'src/lib/api-client.ts',
    'src/pages/CandidateDetailPage.tsx',
    'src/pages/R1ReviewPage.tsx',
    'src/components/talent/TranscriptionSyncWorkspace.tsx',
    'src/components/talent/CandidateOverviewSections.tsx',
    'src/components/r1/R1RoundsPanel.tsx',
    'src/components/r1-review/OverviewPanel.tsx',
    'src/components/r1-review/RecordingPanel.tsx',
  ])('never reaches %s', (forbidden) => {
    expect(files.has(forbidden), `${forbidden} is reachable from the shared page`).toBe(false);
  });

  it('no module it reaches talks to the database, the storage or the network itself', () => {
    for (const file of files) {
      const code = codeOf(file);
      expect(code, `${file} imports the Supabase client`).not.toMatch(/lib\/supabase['"]|@supabase\/supabase-js/);
      expect(code, `${file} calls fetch`).not.toMatch(/\bfetch\(/);
    }
  });
});

describe('the shared page has no way out but Sign out, and one read', () => {
  it('its own files import no router link and draw no anchor', () => {
    for (const file of OWN_FILES) {
      const code = codeOf(file);
      expect(code, `${file} imports a router link`).not.toMatch(/\b(Link|NavLink)\b/);
      expect(code, `${file} draws an anchor`).not.toMatch(/<a[\s>]/);
      expect(code, `${file} sets an href`).not.toMatch(/\bhref\b/);
    }
  });

  it('calls only the shared routes, through the API module', () => {
    const calls = new Set<string>();
    for (const file of OWN_FILES) {
      for (const match of codeOf(file).matchAll(/\bapi\.(\w+)/g)) calls.add(match[1]);
      expect(codeOf(file), `${file} hard-codes an API path`).not.toMatch(/['"`]\/api\//);
    }
    expect([...calls].sort()).toEqual(['getSharedCandidate', 'getSharedInterviewRound']);
    const apiModule = read('src/api.ts');
    expect(apiModule).toMatch(/getSharedCandidate: \(id: string\) =>\s*request<SharedCandidateView>\(`\/api\/shared\/candidates\/\$\{encodeURIComponent\(id\)\}`\)/);
    expect(apiModule).toMatch(/getSharedInterviewRound: \(roundId: string\) =>\s*request<SharedCandidateView>\(`\/api\/shared\/interview-rounds\/\$\{encodeURIComponent\(roundId\)\}`\)/);
    expect(apiModule).toContain("getSharedMe: () => request<SharedMeResponse>('/api/shared/me')");
  });

  it('subscribes to nothing and keeps nothing in web storage', () => {
    for (const file of OWN_FILES) {
      const code = codeOf(file);
      expect(code, `${file} subscribes`).not.toMatch(/\.channel\(|\.subscribe\(|postgres_changes/);
      expect(code, `${file} uses web storage`).not.toMatch(/localStorage|sessionStorage|indexedDB/);
      expect(code, `${file} injects HTML`).not.toMatch(/dangerouslySetInnerHTML|innerHTML/);
    }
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

  it('gives a shared viewer the REAL candidate page and R1 review, lazily, never the scorecard-only page', () => {
    expect(guard).toMatch(/lazy\(async \(\) => \(\{\s*default: \(await import\('\.\.\/pages\/CandidateDetailPage'\)\)\.CandidateDetailPage,/);
    expect(guard).toMatch(/lazy\(async \(\) => \(\{\s*default: \(await import\('\.\.\/pages\/R1ReviewPage'\)\)\.R1ReviewPage,/);
    expect(guard).not.toMatch(/SharedCandidatePage/);
    // The bare shell has no way out but Sign out: no router link, no anchor, no Layout.
    expect(guard).not.toMatch(/\b(Link|NavLink)\b/);
    expect(guard).not.toMatch(/<a[\s>]/);
    expect(guard).not.toMatch(/\bLayout\b/);
    const app = codeOf('src/App.tsx');
    expect(app).not.toMatch(/SharedCandidatePage/);
    // The shared-only page is public: it sits before the protected recruiter routes.
    expect(app).toContain('<Route path="/shared-only" element={<SharedOnlyPage />} />');
    expect(app.indexOf('path="/shared-only"')).toBeLessThan(app.indexOf('<ProtectedRoute />'));
  });

  it('adds exactly the two shared links (and their one tab key) to the return-to allowlist', () => {
    const returnTo = codeOf('src/lib/return-to.ts');
    expect(returnTo).toContain('export const SHARED_CANDIDATE_LINK = new RegExp(`^/candidates/(${UUID})$`);');
    expect(returnTo).toContain('export const SHARED_INTERVIEW_LINK = new RegExp(`^/interviews/(${UUID})$`);');
    const list = returnTo.match(/const ALLOWED_RETURN_TO: readonly RegExp\[\] = \[([\s\S]*?)\];/);
    expect(list).not.toBeNull();
    expect(list![1].split(',').map((entry) => entry.trim()).filter(Boolean)).toEqual([
      'new RegExp(`^/ashby/review/${UUID}$`)',
      'SHARED_CANDIDATE_LINK',
      'SHARED_INTERVIEW_LINK',
      // M039: the same two links with one `tab` key from the page's own closed list.
      'new RegExp(`^/candidates/${UUID}[?]tab=${CANDIDATE_TABS}$`)',
      'new RegExp(`^/interviews/${UUID}[?]tab=${REVIEW_TABS}$`)',
    ]);
    expect(returnTo).toContain("const CANDIDATE_TABS = '(?:phone|r1|profile)';");
    expect(returnTo).toContain("const REVIEW_TABS = '(?:overview|briefing|resume|recording)';");
  });
});
