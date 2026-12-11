import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * M044: structural guards for the integrity web (the style of r1-structure.test.ts).
 *
 * Pinned on purpose, so a change here is a decision and not a drift:
 *   - which API calls the review page, the Integrity tab and the settings section may make, and the
 *     exact staff routes behind them (contracts 9.1 to 9.4);
 *   - a shared viewer's page never asks for them: the read is gated on the shared-viewer check, the
 *     staff-only tab key is not in the shared return-to list, and the API's shared-viewer allow-list
 *     has no integrity route;
 *   - the tab never logs, stores or injects anything, never talks to the network itself, draws no red
 *     and uses no word of guilt;
 *   - every state it draws survives forced colours (a border, never a fill alone) and nothing on it
 *     animates.
 */

const ROOT = process.cwd();
const read = (relative: string): string => readFileSync(resolve(ROOT, relative), 'utf8');
const code = (relative: string): string =>
  read(relative).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\{\/\*[\s\S]*?\*\/\}/g, '');

const TAB_FILES = ['src/components/r1-review/IntegrityPanel.tsx', 'src/components/r1-review/IntegrityFlagCard.tsx'];
const LIB_FILES = ['src/lib/r1-integrity.ts', 'src/lib/r1-integrity-rules.ts'];
const SETTINGS_FILE = 'src/components/r1-settings/IntegrityRulesSection.tsx';
const ALL = [...TAB_FILES, ...LIB_FILES, SETTINGS_FILE];

/** Every `api.<name>` a file calls, sorted and unique. */
function apiCalls(relative: string): string[] {
  return [...new Set([...code(relative).matchAll(/\bapi\.(\w+)\(/g)].map((match) => match[1]))].sort();
}

describe('the API calls each integrity surface may make', () => {
  // `listR1Queue` is not an integrity call: it is "Next not reviewed" reading the queue's Not reviewed view
  // (one page, only when no list was handed over). It is listed so that any further call still fails here.
  // M045 S8: who is asking comes from the sign-in check (`useAuthMe`), never a `getMe` of the page's own.
  it('the review page: the review, the integrity read, and the Not reviewed view for the next round', () => {
    expect(apiCalls('src/pages/R1ReviewPage.tsx')).toEqual(['getR1Integrity', 'getR1Review', 'listR1Queue']);
  });

  it('the Integrity tab: a frame link and a decision, nothing else', () => {
    expect(apiCalls('src/components/r1-review/IntegrityPanel.tsx')).toEqual([]);
    expect(apiCalls('src/components/r1-review/IntegrityFlagCard.tsx')).toEqual(['getR1IntegrityFrame', 'saveR1IntegrityReview']);
  });

  it('the settings section: the settings write only', () => {
    expect(apiCalls(SETTINGS_FILE)).toEqual(['updateR1Settings']);
  });

  it('the pure halves call nothing', () => {
    for (const file of LIB_FILES) {
      expect(apiCalls(file), file).toEqual([]);
      expect(code(file), file).not.toMatch(/from '\.\.\/api'|from '\.\/api-client'.*request/);
    }
  });

  it('declares exactly the contract’s staff routes, each through its strict reader', () => {
    const api = code('src/api.ts');
    expect(api).toContain('request<unknown>(`/api/interview-rounds/${encodeURIComponent(roundId)}/integrity`).then(readR1Integrity)');
    expect(api).toMatch(
      /`\/api\/interview-rounds\/\$\{encodeURIComponent\(roundId\)\}\/integrity\/flags\/\$\{encodeURIComponent\(flagId\)\}\/frames\/\$\{encodeURIComponent\(String\(n\)\)\}`,\s*\)\.then\(readIntegrityFrame\)/,
    );
    expect(api).toMatch(
      /`\/api\/interview-rounds\/\$\{encodeURIComponent\(roundId\)\}\/integrity\/flags\/\$\{encodeURIComponent\(flagId\)\}\/review`,\s*\{ method: 'POST', body: JSON\.stringify\(body\) \},\s*\)\.then\(readIntegrityReviewSaved\)/,
    );
    expect([...api.matchAll(/\/integrity/g)]).toHaveLength(3);
  });

  it('hard-codes no API path and calls no network itself', () => {
    for (const file of ALL) {
      expect(code(file), file).not.toMatch(/['"`]\/api\//);
      expect(code(file), file).not.toMatch(/\bfetch\(|XMLHttpRequest|sendBeacon|WebSocket/);
    }
  });
});

describe('a shared viewer never gets any of it', () => {
  it('gates the integrity read on the shared-viewer check, before the call', () => {
    const page = code('src/pages/R1ReviewPage.tsx');
    const gate = page.indexOf('if (shared) return undefined;');
    expect(gate).toBeGreaterThan(-1);
    expect(gate).toBeLessThan(page.indexOf('api.getR1Integrity('));
    expect(page).toContain('reviewTabFrom(searchParams.get(\'tab\'), !shared)');
    expect(page).toMatch(/const integrityTab =\s*!shared &&/);
  });

  it('keeps the staff tab out of the shared tab list and the sign-in return-to', () => {
    const review = code('src/lib/r1-review.ts');
    expect(review).toContain("export const R1_REVIEW_TABS = ['overview', 'briefing', 'resume', 'recording'] as const;");
    expect(review).toContain("export const R1_STAFF_REVIEW_TABS = ['integrity'] as const;");
    expect(code('src/lib/return-to.ts')).not.toMatch(/integrity/);
  });

  it('is not on the API’s shared-viewer allow-list', () => {
    expect(read('../api/src/lib/shared-viewer-routes.ts')).not.toMatch(/integrity/);
  });
});

describe('the tab stays quiet and neutral', () => {
  it('logs, stores and injects nothing', () => {
    for (const file of ALL) {
      const source = code(file);
      expect(source, file).not.toMatch(/console\.(log|warn|error|info|debug)/);
      expect(source, file).not.toMatch(/localStorage|sessionStorage|indexedDB|document\.cookie/);
      expect(source, file).not.toMatch(/dangerouslySetInnerHTML|innerHTML/);
    }
  });

  it('draws no red: no fault colour, no fault panel, no negative tone', () => {
    for (const file of TAB_FILES) {
      expect(code(file), file).not.toMatch(/error-text|bg-error|border-error|text-error|tone="danger"|tone="negative"|ErrorPanel|danger/);
    }
  });

  it('uses no word of guilt in anything it can say', () => {
    const guidance = 'They describe behaviour, not misconduct.';
    for (const file of [...TAB_FILES, ...LIB_FILES, SETTINGS_FILE]) {
      const source = code(file).replace(guidance, '');
      expect(source, file).not.toMatch(/\b(cheat\w*|suspicio\w*|fraud\w*|impersonat\w*|misconduct|dishonest\w*|guilt\w*|caught|liar|lying)\b/i);
    }
  });

  it('never says a flag or a decision changes a status or a score', () => {
    for (const file of [...TAB_FILES, 'src/lib/r1-integrity.ts']) {
      expect(code(file), file).not.toMatch(/(will|would|may|can) (change|lower|affect) (the )?(candidate’s |candidate's )?(status|score)/i);
    }
  });

  it('draws every state with a border or words, which forced colours keep, and animates nothing', () => {
    for (const file of TAB_FILES) {
      const source = code(file);
      expect(source, file).not.toMatch(/\bbg-[a-z]/);
      expect(source, file).not.toMatch(/animate-|transition-|motion\./);
    }
    // Each observation is a bordered article; one not counted is dashed, as well as said in words.
    expect(code('src/components/r1-review/IntegrityFlagCard.tsx')).toMatch(/'rounded-control border border-line px-4 py-3', flag\.excluded && 'border-dashed'/);
  });

  it('labels the transcript only from indexes it is given, never from the words', () => {
    const transcript = code('src/components/r1-review/ReviewTranscript.tsx');
    expect(transcript).toContain('integrity={integrityTurns?.has(turn.turn_index) === true}');
    expect(transcript).not.toMatch(/routine check|INTEGRITY_LINES|integrityLine/);
  });
});
