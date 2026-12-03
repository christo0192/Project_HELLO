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
