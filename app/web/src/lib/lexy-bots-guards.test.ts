/**
 * S8 guards (design v3 sections 7.1, 7.2, 7.5):
 *
 *   - both new routes are routed in App.tsx and listed in the design gate's EXPECTED_ROUTES;
 *   - App.test.tsx sends a shared viewer away from both (m11);
 *   - r1-no-christy.test.ts scans the Lexy bot components and both pages, and NOT the lane switch
 *     (which names Christy on purpose, M19);
 *   - the design gate passes with the new files in the tree (no raw colours, no stock hues and the
 *     rest of the Logsheet rules), and names none of them;
 *   - no Christy (or Dex) wording reaches a shipped Lexy bot string; the lane switch names both lanes;
 *   - the files of the slice exist under the names the design fixes.
 *
 * Read from the source tree, so they hold whatever the components render.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

const WEB = resolve(__dirname, '../..');
const REPO = resolve(WEB, '../..');
const read = (rel: string) => readFileSync(resolve(WEB, rel), 'utf8');

const ROUTES = ['/roles/lexy', '/roles/lexy/:botId'];
const PAGES = ['src/pages/LexyBotsPage.tsx', 'src/pages/LexyBotEditorPage.tsx'];
const LANE_SWITCH = 'src/components/agents/AgentsLaneSwitch.tsx';
const COMPONENT_DIR = 'src/components/lexy-bots';
/** Design 7.2: the components of the builder. */
const COMPONENTS = [
  'BotList',
  'NewBotDialog',
  'ScriptEditor',
  'IntroBlock',
  'SectionCard',
  'TopicCard',
  'AddTopicMenu',
  'LevelsPreview',
  'LengthBar',
  'SaveIndicator',
  'PublishBanner',
  'BotScorecardEditor',
  'CalibratePanel',
  'BotSettingsForm',
  'BotJobsTab',
  'AttachJobDialog',
  'DetachJobDialog',
  'BotHistoryTab',
];
const LIBS = ['src/lib/lexy-bots.ts', 'src/lib/lexy-bots-estimate.ts', 'src/lib/query/routes/lexy-bots.ts'];

function codeWithoutComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/[^\n]*/gm, '$1');
}

function walk(directory: string): string[] {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : walk(path);
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

/** Every shipped file of the Lexy side, the lane switch excluded. */
function lexyFiles(): string[] {
  return [...walk(resolve(WEB, COMPONENT_DIR)), ...PAGES.map((p) => resolve(WEB, p)), ...LIBS.map((p) => resolve(WEB, p))].filter(
    (p) => existsSync(p),
  );
}

describe('the slice files exist under the names the design fixes', () => {
  it('both pages, the lane switch, the fetchers, the estimate mirror and the cache route', () => {
    for (const rel of [...PAGES, LANE_SWITCH, ...LIBS]) expect(existsSync(resolve(WEB, rel)), rel).toBe(true);
  });

  it.each(COMPONENTS)('components/lexy-bots/%s', (name) => {
    expect(existsSync(resolve(WEB, COMPONENT_DIR, `${name}.tsx`)), `${COMPONENT_DIR}/${name}.tsx`).toBe(true);
  });
});

describe('routes', () => {
  it.each(ROUTES)('App.tsx routes %s', (route) => {
    expect(read('src/App.tsx')).toContain(`path="${route}"`);
  });

  it('the design gate lists both routes in EXPECTED_ROUTES', () => {
    const gate = readFileSync(resolve(REPO, 'scripts/validate-hr-design-system.mjs'), 'utf8');
    const list = /export const EXPECTED_ROUTES = \[([\s\S]*?)\];/.exec(gate)?.[1] ?? '';
    const routes = [...codeWithoutComments(list).matchAll(/'([^']+)'/g)].map((m) => m[1]);
    expect(routes.length).toBeGreaterThan(10);
    for (const route of ROUTES) expect(routes).toContain(route);
  });

  it('the old Agents route is still there, unchanged', () => {
    expect(read('src/App.tsx')).toContain('path="/roles" element={<RolesPage />}');
  });

  it('there is no nav item for the Lexy bots (design 7.1)', () => {
    const layout = codeWithoutComments(read('src/components/Layout.tsx'));
    expect(layout).not.toMatch(/['"`]\/roles\/lexy/);
  });
});

describe('App.test.tsx sends a shared viewer away from both routes (m11)', () => {
  const source = read('src/App.test.tsx');
  // The table of the shared viewer's redirect test: from its `it.each([` to the test's own title.
  const end = source.indexOf("sends a shared viewer at %s to the shared-only page");
  const start = source.lastIndexOf('it.each([', end);
  const table = start >= 0 && end > start ? source.slice(start, end) : '';

  it('finds the redirect table', () => {
    expect(table.length).toBeGreaterThan(0);
  });

  it('lists /roles/lexy', () => {
    expect(table).toMatch(/['"`]\/roles\/lexy['"`]/);
  });

  it('lists a bot editor address under /roles/lexy/', () => {
    expect(table).toMatch(/['"`]\/roles\/lexy\/[^'"`\s]+['"`]/);
  });
});

describe('r1-no-christy.test.ts scans the Lexy side (design 7.5)', () => {
  const guard = read('src/lib/r1-no-christy.test.ts');

  it('scans components/lexy-bots', () => {
    expect(guard).toContain(`'${COMPONENT_DIR}'`);
  });

  it.each(PAGES)('scans %s', (page) => {
    expect(guard).toContain(`'${page}'`);
  });

  it('does NOT scan the lane switch, which names Christy on purpose (M19)', () => {
    expect(guard).not.toContain('AgentsLaneSwitch');
    expect(guard).not.toMatch(/'src\/components\/agents'/);
  });
});

describe('wording', () => {
  it('no shipped Lexy bot string says Christy or Dex', () => {
    const files = lexyFiles();
    expect(files.length).toBeGreaterThanOrEqual(PAGES.length + 1);
    for (const file of files) {
      const code = codeWithoutComments(readFileSync(file, 'utf8'));
      expect(code, relative(WEB, file)).not.toMatch(/christy/i);
      expect(code, relative(WEB, file)).not.toMatch(/\bDex\b/);
    }
  });

  it('the lane switch names both lanes in the design words', () => {
    const code = codeWithoutComments(read(LANE_SWITCH));
    expect(code).toMatch(/Christy · TA screening/);
    expect(code).toMatch(/Lexy · AI screening/);
  });

  it('the role-play bot is called the mock call role-play, never a "sales bot"', () => {
    const all = lexyFiles().map((f) => codeWithoutComments(readFileSync(f, 'utf8'))).join('\n');
    expect(all).toMatch(/Mock call role-play/);
    expect(all).not.toMatch(/sales bot/i);
  });
});

describe('the design gate', () => {
  it('passes with the new files in the tree and names none of them', () => {
    // The gate itself, as CI runs it (from the repository root); its errors go to stderr, one a line.
    const run = spawnSync(process.execPath, ['scripts/validate-hr-design-system.mjs'], { cwd: REPO, encoding: 'utf8' });
    expect(run.error).toBeUndefined();
    const errors = `${run.stderr ?? ''}`.split(/\r?\n/).filter(Boolean);
    const ours = errors.filter(
      (e) =>
        /lexy-bots|LexyBot|AgentsLaneSwitch|lexy-bots-harness/.test(e) ||
        /routed surfaces are missing/.test(e),
    );
    expect(ours).toEqual([]);
  });

  it('no raw colour (hex, rgb, hsl) or stock hue utility in any Lexy bot file or the lane switch', () => {
    const stock =
      /\b(?:bg|text|border|ring|fill|stroke|from|to|via|divide|outline|decoration|accent|caret|placeholder|shadow)-(?:orange|yellow|lime|green|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|slate|zinc|neutral|stone)-\d/;
    for (const file of [...lexyFiles(), resolve(WEB, LANE_SWITCH)].filter((f) => existsSync(f))) {
      const code = codeWithoutComments(readFileSync(file, 'utf8'));
      expect(code, relative(WEB, file)).not.toMatch(/#[0-9a-fA-F]{3,8}\b|\b(?:rgb|hsl)a?\(/);
      expect(code, relative(WEB, file)).not.toMatch(stock);
    }
  });
});
