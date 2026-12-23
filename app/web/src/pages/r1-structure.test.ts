import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Structural guards for the R1 candidate surface.
 *
 * PR-6 adds camera, role-play and phase UI beside the live legacy audio join.
 * These checks pin the boundaries that keep the two apart: the legacy files
 * are never edited to know about R1, R1 never reaches a legacy route or the
 * recording path, and the only things R1 may store or call are the ones the
 * plan names.
 */

const ROOT = process.cwd();

function read(relative: string): string {
  return readFileSync(resolve(ROOT, relative), 'utf8');
}

function walk(directory: string): string[] {
  const found: string[] = [];
  for (const name of readdirSync(resolve(ROOT, directory))) {
    const relative = join(directory, name).replace(/\\/g, '/');
    if (statSync(resolve(ROOT, relative)).isDirectory()) found.push(...walk(relative));
    else found.push(relative);
  }
  return found;
}

const LEGACY_SCANNED = [
  'src/pages/CandidateJoinPage.tsx',
  'src/components/candidate-join/AudioReadinessStep.tsx',
  'src/components/candidate-join/InterviewerAura.tsx',
];

const R1_FILES = [
  ...walk('src/lib/r1'),
  ...walk('src/components/candidate-r1'),
  'src/pages/R1JoinPage.tsx',
  'src/pages/R1MeetBridgePage.tsx',
  'src/pages/R1BookPage.tsx',
  'src/pages/R1BookManagePage.tsx',
].filter((file) => /\.(ts|tsx)$/.test(file) && !/\.test\.(ts|tsx)$/.test(file));

const R1_TSX = R1_FILES.filter((file) => file.endsWith('.tsx'));

describe('R1 is a separate surface from the legacy candidate join', () => {
  it('finds the R1 sources it is guarding', () => {
    expect(R1_FILES.length).toBeGreaterThanOrEqual(15);
    expect(R1_FILES).toContain('src/pages/R1JoinPage.tsx');
    expect(R1_FILES).toContain('src/pages/R1MeetBridgePage.tsx');
    expect(R1_FILES).toContain('src/lib/r1/r1-api.ts');
  });

  it('keeps the three files candidate-webrtc-structure scans free of any R1 knowledge', () => {
    for (const file of LEGACY_SCANNED) {
      const source = read(file);
      expect(source, `${file} mentions R1`).not.toMatch(/\bR1\b|\br1\b|candidate-r1|lib\/r1/);
      expect(source, `${file} grew a camera path`).not.toMatch(
        /createLocalVideoTrack|getUserMedia\(\{\s*video|VideoCapture/,
      );
    }
  });

  it('still scans exactly those three files', () => {
    const structure = read('src/pages/candidate-webrtc-structure.test.ts');
    expect(structure).toContain("'src/pages/CandidateJoinPage.tsx'");
    expect(structure).toContain("'src/components/candidate-join/AudioReadinessStep.tsx'");
    expect(structure).toContain("'src/components/candidate-join/InterviewerAura.tsx'");
  });

  it('is routed beside, not through, the legacy join route', () => {
    const app = read('src/App.tsx');
    expect(app).toContain('path="/candidate/r1"');
    expect(app).toContain('path="/candidate/join"');
    expect(app).toMatch(/lazyPage\(\(\) => import\('\.\/pages\/R1JoinPage'\), 'R1JoinPage'\)/);
  });

  it('routes the Meet bridge as its own public, lazy page beside the candidate page', () => {
    const app = read('src/App.tsx');
    expect(app).toContain('path="/candidate/r1/meet"');
    expect(app).toMatch(
      /lazyPage\(\(\) => import\('\.\/pages\/R1MeetBridgePage'\), 'R1MeetBridgePage'\)/,
    );
    // Public like /candidate/r1: the route sits before the protected recruiter routes.
    expect(app.indexOf('path="/candidate/r1/meet"')).toBeLessThan(app.indexOf('<ProtectedRoute />'));
  });
});

describe('a structured interview names no role-play and no sales role (structured Lexy bots, M16)', () => {
  const page = read('src/pages/R1JoinPage.tsx');
  const ROLE_PLAY_WORDS = /role-?play|sales|learner|Sales Program Advisor/i;

  it('reads the format through the client module, and gives the landing its own line', () => {
    expect(page).toContain('const structured = isStructuredInterview(status);');
    expect(page).toContain('summary={structured ? STRUCTURED_LANDING_SUMMARY : undefined}');
    // The role-play keeps R1Landing's own line: the default is used whenever no summary is given.
    const landing = read('src/components/candidate-r1/R1Landing.tsx');
    expect(landing).toContain('summary = ROLE_PLAY_SUMMARY,');
  });

  it('never falls back to the sales role, and lists the structured format in place of the role-play line', () => {
    expect(page).toMatch(/const roleTitle = structured \? status\?\.role_title \?\? STRUCTURED_ROLE_FALLBACK : /);
    for (const name of ['STRUCTURED_ROLE_FALLBACK', 'STRUCTURED_HEADING_FALLBACK', 'STRUCTURED_FORMAT_FACT', 'STRUCTURED_LANDING_SUMMARY']) {
      const value = page.match(new RegExp(`const ${name} =\\s*([\\s\\S]*?);\\n`));
      expect(value, name).not.toBeNull();
      expect(value![1], name).not.toMatch(ROLE_PLAY_WORDS);
    }
    expect(page).toMatch(/structured\s*\?\s*STRUCTURED_FORMAT_FACT\s*:\s*roleplayMinutes === null/);
  });
});

describe('R1 never touches the legacy or recording paths', () => {
  const LEGACY_CONSENT = new RegExp(
    [
      'candidateConsentStatus',
      'submitCandidateConsent',
      'getCandidateConsentTemplate',
      '\\/api\\/candidate-consent',
    ].join('|'),
  );
  const FORBIDDEN: Array<[string, RegExp]> = [
    ['browser recording', /MediaRecorder/],
    ['the legacy completion call', /completeCandidateScreening/],
    ['the legacy recording upload', /uploadCandidateRecording/],
    ['the legacy exchange and preflight', /exchangeCandidateInvite|candidateLiveKitPreflight/],
    ['the legacy consent API', LEGACY_CONSENT],
    ['any legacy LiveKit route', /\/api\/livekit\//],
    ['the shared api module', /from '\.\.\/(\.\.\/)?api'/],
    ['the spoofable speaker attribute', /hello_speaker/],
    ['raw HTML injection', /dangerouslySetInnerHTML|innerHTML/],
    ['console output', /console\.(log|warn|error|info|debug)/],
    ['local storage', /localStorage/],
  ];

  for (const [what, pattern] of FORBIDDEN) {
    it(`has no reference to ${what}`, () => {
      for (const file of R1_FILES) {
        const code = read(file).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
        expect(code, `${file} references ${what}`).not.toMatch(pattern);
      }
    });
  }

  it('declares every /api path in the client modules', () => {
    // r1-api.ts (the candidate routes and the one transport) and r1-book-api.ts (the public
    // booking routes, M035 S07, which reuses that transport) are the only client modules.
    const CLIENT_MODULES = ['src/lib/r1/r1-api.ts', 'src/lib/r1/r1-book-api.ts'];
    // The booking pages' orb engine fetches two files of our own bundle (Vite asset URLs: the Rive
    // WASM, asked with a HEAD, and the .riv), never an API route. Exactly those two calls.
    const ORB_ENGINE = 'src/components/candidate-r1/r1-book-orb-engine.ts';
    const ORB_FETCHES = ['fetch(riveWasmUrl,', 'fetch(glowRivUrl,'];
    for (const file of R1_FILES) {
      let code = read(file).replace(/\/\*[\s\S]*?\*\//g, '');
      if (file === 'src/lib/r1/r1-api.ts') continue;
      if (!CLIENT_MODULES.includes(file)) {
        expect(code, `${file} hard-codes an API path`).not.toMatch(/['"`]\/api\//);
      }
      if (file === ORB_ENGINE) {
        expect([...code.matchAll(/\bfetch\([^,)]*,/g)].map((match) => match[0])).toEqual(ORB_FETCHES);
        for (const call of ORB_FETCHES) code = code.replace(call, '');
      }
      expect(code, `${file} calls fetch directly`).not.toMatch(/\bfetch\(/);
    }
    const book = read('src/lib/r1/r1-book-api.ts').replace(/\/\*[\s\S]*?\*\//g, '');
    const paths = [...book.matchAll(/['"`](\/api\/[^'"`]*)/g)].map((match) => match[1]);
    expect(paths.length, 'r1-book-api.ts declares the booking routes').toBeGreaterThan(0);
    for (const path of paths) {
      expect(path, 'r1-book-api.ts declares only booking routes').toMatch(/^\/api\/r1\/book/);
    }
  });

  it('keeps session storage inside the one link module', () => {
    for (const file of R1_FILES) {
      if (file === 'src/lib/r1/r1-link.ts') continue;
      expect(read(file), `${file} touches web storage`).not.toMatch(/sessionStorage/);
    }
  });
});

describe('R1 trusts only the agent', () => {
  it('reads the phase, the speaker and the other attributes only through the agent-kind rule', () => {
    const room = read('src/lib/r1/r1-room.ts');
    expect(room).toContain('isAgentParticipant');
    expect(room).toContain('trustedSignals');
    expect(room).not.toMatch(/\.attributes\b/);
    const agent = read('src/lib/r1/r1-agent.ts');
    expect(agent).toContain('ParticipantKind');
    expect(agent).toMatch(/participant\.kind === agentKind/);
  });

  it('has no phase parsing outside the vocabulary module', () => {
    for (const file of R1_FILES) {
      if (file === 'src/lib/r1/r1-phase.ts' || file === 'src/lib/r1/r1-agent.ts') continue;
      const rawPhase = /attributes\??\.\s*phase|\[['"]phase['"]\]/;
      expect(read(file), `${file} reads a raw phase attribute`).not.toMatch(rawPhase);
    }
  });

  it('reads the learner name, the clock and the ready flag only in the agent module', () => {
    for (const file of R1_FILES) {
      if (file === 'src/lib/r1/r1-agent.ts') continue;
      const code = read(file).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
      const raw = /attributes\??\.\s*(leadname|rpleft|awaiting)|\[['"](leadname|rpleft|awaiting)['"]\]/;
      expect(code, `${file} reads a raw agent attribute`).not.toMatch(raw);
    }
  });

  it('sends "I\'m ready" through the one API client, never over the room', () => {
    // The candidate token cannot publish data (canPublishData: false is a pinned security
    // control), and the browser must not try: the server relays the signal.
    for (const file of R1_FILES) {
      const code = read(file).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
      expect(code, `${file} publishes data from the browser`).not.toMatch(
        /\b(publishData|performRpc|sendText|sendBytes|setAttributes|setMetadata)\b/,
      );
    }
    expect(read('src/lib/r1/r1-api.ts')).toContain("ready: '/api/r1/ready'");
    expect(read('src/pages/R1JoinPage.tsx')).toContain('r1Api.ready(');
  });
});

describe('R1 live view fits the window and bounds its captions', () => {
  // jsdom has no layout, so the chain of heights that makes the captions list the only
  // scroller is pinned here; e2e/candidate-r1.e2e.ts measures it in a real browser.
  const css = read('src/styles/candidate-r1.css');

  it('locks the desktop shell to the viewport height, with a modifier the page opts into', () => {
    // 480, not 600: a real window is the screen minus the taskbar and the browser's bars, so a
    // 1080p laptop at 150% is about 1280x580 and must stay two columns. 860, not 769: the stage
    // beside the 360 px column is only 440 px wide there, which is what the aura (at least 132 px)
    // and the 200 px camera need side by side; narrower windows get the one-column layout.
    expect(css).toMatch(/@media \(min-width: 860px\) and \(min-height: 480px\) \{/);
    expect(css).not.toMatch(/min-width: 769px/);
    expect(css).toMatch(/\.candidate-shell--fill \{[^}]*height: 100dvh;[^}]*overflow: hidden/);
    expect(css).toMatch(/\.candidate-shell--fill \.r1-live \{[^}]*grid-template-rows: minmax\(0, 1fr\)/);
    expect(read('src/pages/R1JoinPage.tsx')).toMatch(/<R1Shell fill=\{stage\.name === 'live'\}>/);
  });

  it('lets the stage scroll inside its card rather than clip when the window is short', () => {
    expect(css).toMatch(/\.candidate-shell--fill \.r1-live__stage \{[^}]*overflow-y: auto/);
  });

  it('makes the captions list, and only the list, the scroller of the right column', () => {
    expect(css).toMatch(/\.r1-live \.candidate-interview__captions \{[^}]*flex: 1 1 0;[^}]*min-height: 140px/);
    expect(css).toMatch(/\.r1-captions__body \{[^}]*min-height: 0/);
    expect(css).toMatch(/\.r1-captions__list \{[^}]*min-height: 0;[^}]*overflow-y: auto/);
  });

  it('restyles the scenario card at once, so the captions list is resized once and not again a frame later', () => {
    // The global reduced-motion rule gives every property a 0.01 ms transition; without this the card
    // is half restyled at the commit and finishes later, with no render and no observer callback.
    expect(css).toMatch(/\.r1-scenario, \.r1-scenario \* \{ transition: none !important; \}/);
  });

  it('keeps the browser from moving the captions list, and gives its content one box to observe', () => {
    // R1Captions owns the scroll position: scroll anchoring would shift it when a web font re-wraps the
    // lines above the viewport and report that as the reader scrolling away.
    expect(css).toMatch(/\.r1-captions__list \{[^}]*overflow-anchor: none/);
    // The lines' bottom margins stay inside the box R1Captions observes (a margin that collapsed
    // through it would change the content's height without changing the box).
    expect(css).toMatch(/\.r1-captions__content \{[^}]*display: flow-root/);
  });

  it('sizes the aura from the window height so the controls keep their room', () => {
    expect(css).toMatch(/\.candidate-aura \{[^}]*width: clamp\(168px, calc\(100dvh - 600px\), 420px\)/);
  });

  it('lets the aura give way to the camera, so a narrow stage never wraps them or spills the aura out', () => {
    // The height-derived aura (up to 420 px) is wider than a narrow stage holds beside a 200 px
    // camera: it shrinks (to no less than 120 px) rather than the row wrapping under it.
    expect(css).toMatch(/\.candidate-shell--fill \.r1-live__media \{[^}]*flex-wrap: nowrap/);
    expect(css).toMatch(/\.candidate-aura \{[^}]*flex: 0 1 auto;[^}]*min-width: 120px/);
    expect(css).not.toMatch(/\.candidate-aura \{[^}]*flex: none/);
  });

  it('lets a phone scroll the page and bounds the captions card instead', () => {
    expect(css).toMatch(/@media \(max-width: 859px\), \(max-height: 479px\)/);
    expect(css).not.toMatch(/max-width: 768px/);
    expect(css).toMatch(/\.r1-live \.candidate-interview__captions \{[^}]*height: clamp\(240px, 45dvh, 440px\)/);
  });

  it('never crushes the candidate\'s camera: the self-view keeps its box and sits beside the aura', () => {
    // A flex item that may shrink is squeezed before the stage's scroll valve is used (it was 0 to
    // 38 px high on a 1280x720 window). It does not shrink, and it costs no height beside the aura.
    expect(css).toMatch(/\.r1-live__selfview \{[^}]*flex: none;[^}]*width: 200px/);
    expect(css).toMatch(/\.r1-live__media \{[^}]*display: flex;[^}]*flex-wrap: wrap/);
    expect(read('src/components/candidate-r1/R1LiveView.tsx')).toMatch(
      /<div className="r1-live__media">\s*<InterviewerAura[\s\S]*?\/>\s*<div className="r1-selfview r1-live__selfview">/,
    );
  });

  it('has a short-window variant that gives the chrome up before the interview', () => {
    expect(css).toMatch(
      /@media \(min-width: 860px\) and \(min-height: 480px\) and \(max-height: 740px\) \{[^@]*\.r1-live__stage \{[^}]*gap: 8px/,
    );
    expect(css).toMatch(/\.r1-scenario--compact \{/);
  });

  it('squeezes the aura and the camera below 580 px so the controls stay in the stage card', () => {
    // Under 580 px high (590 on a narrow stage, which wraps one more line) the tallest states
    // (camera off, a failed "I'm ready") need more than the card has: the aura gives up 28 px and
    // the camera shrinks to 168x95, still whole, and the controls stay inside the card.
    const block = css.match(
      /@media \(min-width: 860px\) and \(min-height: 480px\) and \(max-height: 579px\),\s*\(min-width: 860px\) and \(max-width: 999px\) and \(min-height: 480px\) and \(max-height: 589px\) \{([^@]*)\}\s*\n/,
    );
    expect(block, 'the squeeze block').not.toBeNull();
    expect(block![1]).toMatch(/\.candidate-aura \{[^}]*width: 104px/);
    expect(block![1]).toMatch(/\.r1-live__selfview\.r1-selfview \{[^}]*width: 168px/);
  });
});

describe('R1 publishes the plan camera budget and nothing else', () => {
  it('has the 640x360, 15 fps, 500 kbps, no-simulcast numbers in exactly one module', () => {
    const media = read('src/lib/r1/r1-media.ts');
    expect(media).toMatch(/R1_VIDEO_WIDTH = 640/);
    expect(media).toMatch(/R1_VIDEO_HEIGHT = 360/);
    expect(media).toMatch(/R1_VIDEO_FPS = 15/);
    expect(media).toMatch(/R1_VIDEO_MAX_BITRATE = 500_000/);
    expect(media).toMatch(/simulcast: false/);
    for (const file of R1_FILES) {
      if (file === 'src/lib/r1/r1-media.ts') continue;
      // The booking orb's 640 is the Rive file's drawing size (as in the Meet tile), not a camera
      // number: exactly that one constant and its comment are left out.
      const source = read(file).replace(
        /^\/\*\* In the Rive file's 640 px drawing[^\n]*\nconst RIV_SIZE = 640;$/m,
        '',
      );
      expect(source, `${file} restates a budget number`).not.toMatch(/\b(640|360|500_000)\b/);
    }
  });

  it('never asks for a screen share', () => {
    for (const file of R1_FILES) {
      const screenShare = /getDisplayMedia|ScreenShare|screen_share/i;
      expect(read(file), `${file} uses screen share`).not.toMatch(screenShare);
    }
  });
});

describe('R1 styling stays inside the candidate palette', () => {
  const COLOURS = 'gray|slate|zinc|red|green|blue|amber|yellow|indigo|purple|pink|white|black';
  const UTILITIES = 'bg|text|border|ring|from|to|via';
  const STOCK_PALETTE = new RegExp(`\\b(?:${UTILITIES})-(?:${COLOURS})(?:-\\d{2,3})?\\b`);
  const RAW_COLOUR = /#[0-9a-fA-F]{3,8}\b/;

  it('uses no stock Tailwind palette utility or raw colour in R1 components', () => {
    for (const file of R1_TSX) {
      const code = read(file).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
      expect(code, `${file} uses a stock palette utility`).not.toMatch(STOCK_PALETTE);
      expect(code, `${file} has a raw colour`).not.toMatch(RAW_COLOUR);
    }
  });

  it('keeps the house type rules: no uppercase, no open tracking, no layout transitions', () => {
    const css = read('src/styles/candidate-r1.css');
    expect(css).not.toMatch(/text-transform:\s*uppercase/);
    const open = [...css.matchAll(/letter-spacing:\s*(-?[\d.]+)em/g)].filter(
      (match) => parseFloat(match[1]) > 0,
    );
    expect(open).toEqual([]);
    for (const [, value] of css.matchAll(/transition:\s*([^;}]+)/g)) {
      expect(value).not.toMatch(/\b(?:height|width|padding|margin)\b/);
    }
    expect(css).not.toMatch(/animation:/);
  });

  it('mirrors only the local preview, never the video that is published', () => {
    const css = read('src/styles/candidate-r1.css');
    expect(css).toMatch(/\.r1-selfview video \{[^}]*scaleX\(-1\)/);
  });
});

describe('the Meet bridge is audio-only and narrow', () => {
  // M034 S07: the page the Recall bot loads as the AI interviewer's camera tile. Everyone in the
  // meeting sees it, it runs in a headless Chrome with no CSP, and it holds a single-use ticket.
  const R1_MEET_FILES = [
    'src/lib/r1/r1-meet.ts',
    'src/lib/r1/r1-meet-room.ts',
    // The glow tile's pure rules and its read-only meters and feed (2026-12-03); the tile itself
    // lives in src/components/r1-meet-glow, guarded by glow-isolation.test.ts.
    'src/lib/r1/r1-meet-voice.ts',
    'src/lib/r1/r1-meet-caption.ts',
    'src/lib/r1/r1-meet-levels.ts',
    'src/lib/r1/r1-meet-feed.ts',
    // The tile health report's pure rules (2026-12-04); the page sends, this module never does.
    'src/lib/r1/r1-meet-tile-report.ts',
    // Its audio numbers (2026-12-07): read-only receiver statistics, pure rules and a thin sampler.
    'src/lib/r1/r1-meet-audio-health.ts',
    'src/pages/R1MeetBridgePage.tsx',
    'src/components/candidate-r1/R1MeetTile.tsx',
    'src/components/candidate-r1/r1-meet-copy.ts',
  ];
  const codeOf = (file: string): string =>
    read(file).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const PAGE = 'src/pages/R1MeetBridgePage.tsx';

  it('guards files that exist, and every one of them is also under the R1 guards above', () => {
    for (const file of R1_MEET_FILES) expect(R1_FILES, file).toContain(file);
  });

  it('never asks for a camera or builds a video track', () => {
    const video = /createLocalVideoTrack|LocalVideoTrack|VideoCapture|Track\.Source\.Camera|getUserMedia\(\{\s*video/;
    for (const file of R1_MEET_FILES) {
      expect(read(file), `${file} has a camera path`).not.toMatch(video);
    }
  });

  it('loads nothing from a third party: no URL literal, no injected script or stylesheet', () => {
    for (const file of R1_MEET_FILES) {
      const source = read(file);
      expect(source, `${file} has a URL literal`).not.toMatch(/https?:\/\//);
      expect(source, `${file} injects a script`).not.toMatch(/createElement\(\s*['"]script/);
      expect(source, `${file} adds a link element`).not.toMatch(/<link\b/);
    }
  });

  it("has no source for the candidate's name: the tile is seen by everyone in the meeting", () => {
    for (const file of R1_MEET_FILES) {
      expect(codeOf(file), `${file} reads a person's name`).not.toMatch(
        /candidate_?name|display_?name|full_?name/i,
      );
    }
  });

  it('calls the ticket exchange and the tile health report, and no other R1 route', () => {
    const page = codeOf(PAGE);
    expect(page).toContain('r1Api.meetExchange(');
    expect([...new Set([...page.matchAll(/\br1Api\.(\w+)/g)].map((match) => match[1]))].sort()).toEqual([
      'meetExchange',
      'meetTileReport',
    ]);
    // The health report (owner 2026-12-04) is fire and forget: never awaited, its promise caught.
    // It goes through the one sender of the page load (2026-12-07: the governor section, dropped
    // after an API that predates it answers 400).
    expect(page).toContain('void sendReportRef.current(ticket, step.send).catch(() => undefined);');
    expect(page).toContain('createR1MeetTileReportSender((ticket, report, sections) =>');
    expect(page).toContain('r1Api.meetTileReport(ticket, report, sections.governor, sections.audio))');
    expect(page).not.toMatch(/await (r1Api\.meetTileReport|sendReportRef)/);
    expect(page).not.toMatch(
      /r1Api\.status\(|consentTemplate\(|submitConsent\(|withdrawConsent\(|preflight\(|createAttempt\(|r1Api\.exchange\(|r1Api\.ready\(/,
    );
    for (const file of R1_MEET_FILES) {
      if (file === PAGE) continue;
      expect(codeOf(file), `${file} calls the API`).not.toMatch(/\br1Api\./);
    }
  });

  it('publishes the meeting audio as the microphone with DTX off, trusting only the agent', () => {
    const room = read('src/lib/r1/r1-meet-room.ts');
    expect(room).toContain('Track.Source.Microphone');
    expect(room).toContain('dtx: false');
    expect(room).toContain('isAgentParticipant');
    expect(room).toContain('trustedSignals');
    expect(room).not.toMatch(/\.attributes\b/);
  });

  it('keeps the bridge off the browser controller and the browser page', () => {
    const page = read(PAGE);
    expect(page, 'the bridge imports the browser room').not.toMatch(/\/r1-room['"]/);
    expect(page).not.toMatch(/R1JoinPage|r1-media['"]|captureLinkToken|readNonce|saveNonce|clearNonce/);
    expect(page).toContain("from '../lib/r1/r1-meet-room'");
  });

  it('declares a no-referrer policy and gives the tile no control to press', () => {
    expect(read(PAGE)).toMatch(/<meta name="referrer" content="no-referrer" \/>/);
    const tile = codeOf('src/components/candidate-r1/R1MeetTile.tsx');
    expect(tile).not.toMatch(/<(button|a|input|select|textarea)\b|onClick|tabIndex|R1ReadyButton|R1ConsentExit/);
  });
});

describe('the public booking pages', () => {
  // M035 S07: `/book` is the one public link the hiring team sends every candidate. It is
  // unauthenticated, it holds what the person types (name, email, mobile number) in the browser,
  // and an outsider can load it: these checks pin what it may call, read, store and load.
  const BOOK_FILES = [
    'src/lib/r1/r1-book-api.ts',
    'src/lib/r1/r1-book-link.ts',
    'src/lib/r1/r1-book.ts',
    'src/components/candidate-r1/r1-book-copy.ts',
    'src/components/candidate-r1/R1BookStatusCard.tsx',
    'src/components/candidate-r1/R1BookNotice.tsx',
    'src/components/candidate-r1/R1BookSlotPicker.tsx',
    'src/components/candidate-r1/R1BookErrorSummary.tsx',
    // The "Same Lexy" look (2026-12-07): the shell, Lexy's orb, its lazy engine and its rules.
    'src/components/candidate-r1/R1BookShell.tsx',
    'src/components/candidate-r1/R1BookOrb.tsx',
    'src/components/candidate-r1/r1-book-orb-runtime.ts',
    'src/components/candidate-r1/r1-book-orb-engine.ts',
    'src/lib/r1/r1-book-orb.ts',
    'src/pages/R1BookPage.tsx',
    'src/pages/R1BookManagePage.tsx',
  ];
  const BOOK_PAGE = 'src/pages/R1BookPage.tsx';
  const MANAGE_PAGE = 'src/pages/R1BookManagePage.tsx';
  const codeOf = (file: string): string =>
    read(file).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

  it('guards files that exist, and every one of them is also under the R1 guards above', () => {
    for (const file of BOOK_FILES) expect(R1_FILES, file).toContain(file);
  });

  it('routes /book as its own public, lazy page before the recruiter routes', () => {
    const app = read('src/App.tsx');
    expect(app).toMatch(/lazyPage\(\(\) => import\('\.\/pages\/R1BookPage'\), 'R1BookPage'\)/);
    expect(app).not.toMatch(/import \{[^}]*\bR1BookPage\b[^}]*\} from/);
    expect(app).toMatch(
      /<Route\s+path="\/book"\s+element=\{\s*<Suspense fallback=\{<LoadingPanel \/>\}>\s*<R1BookPage \/>\s*<\/Suspense>\s*\}\s*\/>/,
    );
    expect(app.split('path="/book"').length - 1, 'routed once').toBe(1);
    // Public like /candidate/r1: the route sits before the protected recruiter routes.
    expect(app.indexOf('path="/book"')).toBeGreaterThan(-1);
    expect(app.indexOf('path="/book"')).toBeLessThan(app.indexOf('<ProtectedRoute />'));
  });

  it('calls the notice, the grid and the booking, and no other route', () => {
    const page = codeOf(BOOK_PAGE);
    const calls = [...new Set([...page.matchAll(/\br1BookApi\.(\w+)/g)].map((match) => match[1]))];
    expect(calls.sort()).toEqual(['book', 'consentTemplate', 'slots']);
    expect(page, 'the booking page uses the candidate client').not.toMatch(/\br1Api\b/);
    expect(page).toContain("from '../lib/r1/r1-book-api'");
    expect(page).not.toMatch(/from '\.\.\/lib\/r1\/r1-api'/);
  });

  it('loads nothing from a third party and never reads a Meet link or a seat count', () => {
    for (const file of BOOK_FILES) {
      const source = read(file);
      expect(source, `${file} has a URL literal`).not.toMatch(/https?:\/\//);
      expect(source, `${file} injects a script`).not.toMatch(/createElement\(\s*['"]script/);
      expect(source, `${file} adds a link element`).not.toMatch(/<link\b/);
      expect(codeOf(file), `${file} reads a Meet link or a capacity`).not.toMatch(
        /meet_url|meeting_uri|hangout|\bseats?\b|capacity/i,
      );
    }
  });

  it('takes every word a person sees or hears from r1-book-copy.ts, attributes included', () => {
    // Copy rule (D-S07-M22): a wording review reads one file. A literal accessible name, title,
    // placeholder or alt in a component would be announced by a screen reader yet missed there.
    const UI_FILES = BOOK_FILES.filter((file) => file.endsWith('.tsx'));
    expect(UI_FILES.length).toBeGreaterThan(0);
    for (const file of UI_FILES) {
      const literal = codeOf(file).match(
        /\s(?:aria-label|aria-description|aria-roledescription|aria-valuetext|title|placeholder|alt)=["'][^"']*["']/g,
      );
      expect(literal, `${file} has a literal attribute string`).toBeNull();
    }
  });

  it('names each page in the browser tab from its copy, and puts the old title back on leaving', () => {
    for (const [file, constant] of [
      [BOOK_PAGE, 'R1_BOOK_COPY.pageTitle'],
      [MANAGE_PAGE, 'R1_BOOK_MANAGE_COPY.pageTitle'],
    ] as const) {
      const page = codeOf(file);
      expect(page, file).toContain(`document.title = ${constant};`);
      expect(page.split('document.title =').length - 1, `${file} sets the title once and restores it`).toBe(2);
    }
  });

  it('never touches the address bar, web storage or cookies', () => {
    const page = codeOf(BOOK_PAGE);
    expect(page).not.toMatch(/\bhistory\b/);
    expect(page).not.toMatch(/\blocation\b/);
    expect(page).not.toMatch(/\b(?:pushState|replaceState)\b/);
    expect(page).not.toMatch(/\b(?:sessionStorage|localStorage|indexedDB)\b|document\.cookie/);
  });

  it('sends a honeypot: an aria-hidden text field named website, out of the Tab order', () => {
    const page = read(BOOK_PAGE);
    const trap = page.match(/<div className="r1-book__trap" aria-hidden="true">([\s\S]*?)<\/div>/);
    expect(trap, 'the honeypot wrapper').not.toBeNull();
    const input = trap![1].match(/<input\b[^>]*\/>/);
    expect(input, 'the honeypot input').not.toBeNull();
    expect(input![0]).toContain('name="website"');
    expect(input![0]).toContain('type="text"');
    expect(input![0]).toContain('tabIndex={-1}');
    expect(input![0]).toContain('autoComplete="off"');
    // The one named control on the page (the referrer meta aside): a typed field with a name
    // could reach a native submit.
    const named = [...page.matchAll(/\sname=["{]([^"}]*)/g)].map((match) => match[1]);
    // r1-book-application: the choice step's radio group (duplicates release). It renders in its
    // own card INSTEAD of the form, so it can never reach a native submit; the name only groups
    // the radios for the keyboard.
    expect(named.sort()).toEqual(['r1-book-application', 'referrer', 'website']);
  });

  it('declares a no-referrer policy and a form a native submit cannot leak', () => {
    const page = read(BOOK_PAGE);
    expect(page).toMatch(/<meta name="referrer" content="no-referrer" \/>/);
    expect(page).toMatch(/<form noValidate method="post" onSubmit=\{onSubmit\}>/);
    expect(page).toMatch(
      /const onSubmit = \(event: FormEvent<HTMLFormElement>\): void => \{\s*event\.preventDefault\(\);/,
    );
    expect(page).toContain('autoComplete="name"');
    expect(page).toContain('autoComplete="email"');
    expect(page).toContain('autoComplete="tel"');
  });

  // `/book/manage#m=<token>`: the link in Dex's invite. The token is a bearer secret for one
  // booking, so the page must read it from the fragment only, strip it at once and never keep it
  // anywhere but memory.
  it('routes /book/manage as its own public, lazy page before the recruiter routes', () => {
    const app = read('src/App.tsx');
    expect(app).toMatch(
      /lazyPage\(\(\) => import\('\.\/pages\/R1BookManagePage'\), 'R1BookManagePage'\)/,
    );
    expect(app).not.toMatch(/import \{[^}]*\bR1BookManagePage\b[^}]*\} from/);
    expect(app).toMatch(
      /<Route\s+path="\/book\/manage"\s+element=\{\s*<Suspense fallback=\{<LoadingPanel \/>\}>\s*<R1BookManagePage \/>\s*<\/Suspense>\s*\}\s*\/>/,
    );
    expect(app.split('path="/book/manage"').length - 1, 'routed once').toBe(1);
    expect(app.indexOf('path="/book/manage"')).toBeGreaterThan(app.indexOf('path="/book"'));
    expect(app.indexOf('path="/book/manage"')).toBeLessThan(app.indexOf('<ProtectedRoute />'));
  });

  it('calls the booking read, the grid, the notice and the three changes, and no other route', () => {
    const page = codeOf(MANAGE_PAGE);
    const calls = [...new Set([...page.matchAll(/\br1BookApi\.(\w+)/g)].map((match) => match[1]))];
    expect(calls.sort()).toEqual(['cancel', 'consent', 'consentTemplate', 'manage', 'move', 'slots']);
    expect(page, 'the manage page uses the candidate client').not.toMatch(/\br1Api\b/);
    expect(page).toContain("from '../lib/r1/r1-book-api'");
    expect(page).not.toMatch(/from '\.\.\/lib\/r1\/r1-api'/);
  });

  it('reads its token only with captureManageToken, keeps it in a ref and never writes the URL', () => {
    const page = codeOf(MANAGE_PAGE);
    expect(page.split('captureManageToken(').length - 1, 'captured once').toBe(1);
    expect(page).toContain("from '../lib/r1/r1-book-link'");
    expect(page).toMatch(/const tokenRef = useRef<string \| null>\(null\);/);
    expect(page, 'a token held in state').not.toMatch(/const \[\s*\w*token\w*\s*,/i);
    expect(page).not.toMatch(/\bhistory\b/);
    expect(page).not.toMatch(/\blocation\b/);
    expect(page).not.toMatch(/\b(?:pushState|replaceState)\b/);
    expect(page).not.toMatch(/\b(?:sessionStorage|localStorage|indexedDB)\b|document\.cookie/);
  });

  it('declares a no-referrer policy and has no control a native submit could send', () => {
    const page = read(MANAGE_PAGE);
    expect(page).toMatch(/<meta name="referrer" content="no-referrer" \/>/);
    expect(page, 'the manage page has no form').not.toMatch(/<form\b/);
    const buttons = page.match(/<[Bb]utton\b/g) ?? [];
    expect(buttons.length).toBeGreaterThan(0);
    expect(page, 'every button says type="button" first').not.toMatch(/<[Bb]utton\b(?!\s+type="button")/);
    const named = [...page.matchAll(/\sname=["{]([^"}]*)/g)].map((match) => match[1]);
    expect(named).toEqual(['referrer']);
  });
});
