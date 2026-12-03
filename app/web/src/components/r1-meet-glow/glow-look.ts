import type { MeetStage } from '../candidate-r1/R1MeetTile';
import type { R1GlowLook } from './glow-engine';

/** The engine must be drawing within this long of the tile mounting, or the classic tile returns. */
export const R1_GLOW_LOAD_TIMEOUT_MS = 12_000;

/** How the glow tile looks around the orb for a bridge stage: the glow is on only when live or finished. */
export function lookOf(stage: MeetStage): R1GlowLook {
  switch (stage.name) {
    case 'idle':
      return 'idle';
    case 'connecting':
      return 'connecting';
    case 'live':
      return 'live';
    case 'ended':
      return stage.reason === 'agent_ended' ? 'ended' : 'problem';
    case 'unavailable':
      return 'problem';
  }
}
