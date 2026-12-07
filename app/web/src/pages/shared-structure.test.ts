import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * M039: structural guards for what a shared viewer gets (the style of
 * r1-structure.test.ts): the route guard decides for them before any shell, the
 * real candidate page and R1 review are what they read, the shared-only page
 * has no way out but Sign out, and the sign-in return-to allows the two shared
 * links only.
 */

const ROOT = process.cwd();

const read = (file: string): string => readFileSync(resolve(ROOT, file), 'utf8');
const codeOf = (file: string): string =>
  read(file).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\{\/\*[\s\S]*?\*\/\}/g, '');

const SHARED_ONLY_PAGE = 'src/pages/SharedOnlyPage.tsx';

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
    expect(guard).toMatch(/lazy\(async \(\) => \(\{\s*default: \(await import\('\.\.\/pages\/CandidateDetailPage'\)\)\.CandidateDetailPage,/);
    expect(guard).toMatch(/lazy\(async \(\) => \(\{\s*default: \(await import\('\.\.\/pages\/R1ReviewPage'\)\)\.R1ReviewPage,/);
    // The bare shell has no way out but Sign out: no router link, no anchor, no Layout.
    expect(guard).not.toMatch(/\b(Link|NavLink)\b/);
    expect(guard).not.toMatch(/<a[\s>]/);
    expect(guard).not.toMatch(/\bLayout\b/);
    const app = codeOf('src/App.tsx');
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
