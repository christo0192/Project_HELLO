/**
 * Calibration slice 2: the continuous engine's system prompt and its lifted caps. A module of its own, with no
 * env import, so the offline evaluation (scripts/hiku-eval) can use them without the server's settings.
 */

import { sha256Hex } from './canonical.js';
import { loadSystemPromptText, type HikuSystemPrompt } from './render.js';

/** The continuous engine's system prompt (no tool catalogue: the tools go over MCP). */
export function continuousSystemPrompt(url: URL = new URL('./prompt/system-continuous.md', import.meta.url)): HikuSystemPrompt {
  const text = `${loadSystemPromptText(url).trimEnd()}\n`;
  if (text.includes('@')) throw new Error('hiku_system_prompt_contains_at_sign');
  return { text, sha: sha256Hex(text) };
}

/** The per-question loopback and read caps the continuous engine lifts (design 5). */
export const HIKU_CONTINUOUS_UNCAPPED = 1_000_000;
