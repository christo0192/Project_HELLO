/**
 * Ask Hiku's own review (M047 S5): the reviewer's system prompt, prompt/reviewer.md. The same text for every
 * user (R20), pinned by its SHA (a test), with no at sign (R23: the brain replaces it and fails closed on one).
 * The hash is stored with every review, so a changed prompt makes older reviews stale for reuse.
 */

import { sha256Hex } from '../canonical.js';
import { loadSystemPromptText } from '../render.js';

export interface ReviewerPrompt {
  text: string;
  sha: string;
}

export function loadReviewerPrompt(url: URL = new URL('../prompt/reviewer.md', import.meta.url)): ReviewerPrompt {
  const text = `${loadSystemPromptText(url).trimEnd()}\n`;
  if (text.includes('@')) throw new Error('hiku_reviewer_prompt_contains_at_sign');
  return { text, sha: sha256Hex(text) };
}
