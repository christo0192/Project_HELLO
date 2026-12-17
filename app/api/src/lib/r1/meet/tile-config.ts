/**
 * The KILL switch of the Meet glow tile (2026-12-03): `R1_MEET_TILE` on the API, read when a bridge
 * page URL is built for Recall (bot-flow.ts at create, arm.ts when a human is present). No redeploy
 * of the web app is needed to go back to the tile that shipped before.
 *
 *   unset, blank, `glow` (trimmed, any case)  the glow tile: the page URL, and so the Recall create
 *                                             body, is byte for byte what it was before this switch
 *   `classic`                                 the page URL carries `&tile=classic` after the ticket,
 *                                             inside the fragment (never sent to any server), and the
 *                                             page draws the classic tile
 *   anything else                             classic, FAIL SAFE (the proven tile), plus one closed
 *                                             alert `r1_meet_tile_switch_invalid` per URL built; the
 *                                             value itself is never logged
 *
 * Only bots created, or pages armed, after a change pick it up; a page already showing keeps its tile.
 */

/** The alert of a malformed switch value. */
export const R1_MEET_TILE_SWITCH_INVALID = 'r1_meet_tile_switch_invalid';

export type R1MeetTile = 'glow' | 'classic';
export type R1MeetTileSwitch = { readonly tile: R1MeetTile; readonly invalid: boolean };

/** The switch as read now (see the header). Never throws. */
export function r1MeetTileSwitch(source: NodeJS.ProcessEnv = process.env): R1MeetTileSwitch {
  const raw: unknown = source?.R1_MEET_TILE;
  if (raw === undefined || raw === null) return Object.freeze({ tile: 'glow', invalid: false });
  if (typeof raw !== 'string') return Object.freeze({ tile: 'classic', invalid: true });
  const value = raw.trim().toLowerCase();
  if (value === '' || value === 'glow') return Object.freeze({ tile: 'glow', invalid: false });
  if (value === 'classic') return Object.freeze({ tile: 'classic', invalid: false });
  return Object.freeze({ tile: 'classic', invalid: true });
}

/**
 * The glow tile governor's TUNING (2026-12-18, audio RCA: the Recall `web_4_core` bot is short of CPU
 * in every call, and the governor holds full quality for the first 20 s live, while Lexy speaks her
 * opening). Two switches on the API, read with `R1_MEET_TILE` (same two places, same moment), sent to
 * the page in the same fragment (ticket.ts `r1MeetBridgePageUrl`), read by the page with
 * `readMeetTileTuning` (app/web/src/lib/r1/r1-link.ts) and applied by the governor
 * (app/web/src/components/r1-meet-glow/glow-governor.ts, section D):
 *
 *   R1_MEET_TILE_GOVERNOR     unset, blank, `hold` (trimmed, any case)  today's governor, and NO
 *                             fragment key: the page URL is byte for byte what it was
 *                             `gentle`  `&gov=gentle`: the tile starts at level 3 (no full-quality
 *                             hold), climbs one level at a time after 30 s of headroom, never while
 *                             she speaks
 *                             anything else  hold (today's governor), plus one closed alert
 *   R1_MEET_TILE_MAX_QUALITY  unset or blank  no limit, no fragment key
 *                             `1` to `4`  `&tmax=<n>`: the tile never draws above governor level n
 *                             (0 full ... 4 static orb), in either mode
 *                             anything else (`0` included)  no limit, plus one closed alert
 *
 * One alert `r1_meet_tile_tuning_invalid` per URL built when either value is malformed (the value is
 * never logged). Never throws. Only bots created, or pages armed, after a change pick it up.
 */
export const R1_MEET_TILE_TUNING_INVALID = 'r1_meet_tile_tuning_invalid';

export type R1MeetTileGovernorMode = 'hold' | 'gentle';
export type R1MeetTileMaxQuality = 1 | 2 | 3 | 4;
export type R1MeetTileTuning = {
  readonly governor: R1MeetTileGovernorMode;
  readonly maxQuality: R1MeetTileMaxQuality | null;
  readonly invalid: boolean;
};

/** A string switch value, trimmed and lower-cased; '' for unset or blank; null for a non-string. */
function switchText(raw: unknown): string | null {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') return null;
  return raw.trim().toLowerCase();
}

/** The two tuning switches as read now (see above). Never throws. */
export function r1MeetTileTuning(source: NodeJS.ProcessEnv = process.env): R1MeetTileTuning {
  // A read that throws (an env object with a getter) is a malformed value: the default plus the alert.
  let governorRaw: unknown;
  let maxRaw: unknown;
  try {
    governorRaw = source?.R1_MEET_TILE_GOVERNOR;
  } catch {
    governorRaw = Number.NaN;
  }
  try {
    maxRaw = source?.R1_MEET_TILE_MAX_QUALITY;
  } catch {
    maxRaw = Number.NaN;
  }
  const governorText = switchText(governorRaw);
  const maxText = switchText(maxRaw);
  const governorOk = governorText === '' || governorText === 'hold' || governorText === 'gentle';
  const maxOk = maxText === '' || (maxText !== null && /^[1-4]$/.test(maxText));
  return Object.freeze({
    governor: governorText === 'gentle' ? 'gentle' : 'hold',
    maxQuality: maxOk && maxText !== '' ? (Number(maxText) as R1MeetTileMaxQuality) : null,
    invalid: !governorOk || !maxOk,
  });
}
