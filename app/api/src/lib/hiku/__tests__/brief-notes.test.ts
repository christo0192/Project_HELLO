/**
 * Owner ruling R73 ("No use recruiter notes. it can be used by ai"): candidate.brief reads a candidate's newest
 * recruiter notes through GET /api/notes with the user's own session (the page's access rule), and hands them to
 * the model only as an untrusted `recruiter_notes` block, which is in the numbers guard's context pool.
 */

import { describe, expect, it, vi } from 'vitest';
import { createMonitorTools } from '../tools/monitor-tools.js';
import { BRIEF_NOTES_MAX, CANDIDATE_TEXT_SOURCES, recruiterNoteLines } from '../tools/candidate-shapers.js';
import type { HikuHandlerResult, HikuToolContext } from '../tools/registry.js';

const CAND = '11111111-1111-4111-8111-111111111111';

function brief(answers: Record<string, HikuHandlerResult>) {
  const call = vi.fn(async (_method: string, template: string) => answers[template] ?? { status: 'failed', code: 'not_found' });
  const tool = createMonitorTools({ routes: { call } as never }).find((t) => t.name === 'candidate.brief');
  if (!tool) throw new Error('no candidate.brief');
  return { tool, call };
}

const ctx = { turnId: 't', userId: 'u', callId: 'c' } as unknown as HikuToolContext;

describe('candidate.brief reads recruiter notes (R73)', () => {
  it('asks GET /api/notes for this candidate with a limit, through the route client (the user\'s own session)', async () => {
    const { tool, call } = brief({
      '/api/candidates/:id': { status: 'ok', raw: { id: CAND, name: 'Asha Example' } },
      '/api/candidates/:id/interview-rounds': { status: 'ok', raw: [] },
      '/api/notes': { status: 'ok', raw: { notes: [{ id: 'n1', note: 'Strong on objections. Notice 30 days.', created_at: '2026-12-14T09:00:00Z' }] } },
    });
    const out = await tool.handler({ candidate_id: CAND }, ctx);
    expect(call).toHaveBeenCalledWith('GET', '/api/notes', {}, undefined, ctx, { candidate_id: CAND, limit: String(BRIEF_NOTES_MAX) });
    expect(out.status).toBe('ok');
    const shaped = tool.shaper((out as { raw: unknown }).raw, { candidate_id: CAND });
    const block = shaped.untrusted?.find((u) => u.source === 'recruiter_notes');
    expect(block?.text).toContain('Notice 30 days');
    expect(block?.text).toMatch(/^2026-12-14 14:30 IST: /);
    expect(shaped.data.recruiter_note_count).toBe(1);
    expect(JSON.stringify(shaped.data)).not.toContain('Notice 30 days');
  });

  it('a notes read that fails reads as "unavailable" (null), and the brief still answers', async () => {
    const { tool } = brief({
      '/api/candidates/:id': { status: 'ok', raw: { id: CAND, name: 'Asha Example' } },
      '/api/candidates/:id/interview-rounds': { status: 'ok', raw: [] },
      '/api/notes': { status: 'failed', code: 'forbidden', httpStatus: 403 },
    });
    const out = await tool.handler({ candidate_id: CAND }, ctx);
    const shaped = tool.shaper((out as { raw: unknown }).raw, { candidate_id: CAND });
    expect(shaped.data.recruiter_note_count).toBeNull();
    expect(shaped.untrusted?.some((u) => u.source === 'recruiter_notes')).toBeFalsy();
  });

  it('notes are in the context pool, and only the newest are read', () => {
    expect(CANDIDATE_TEXT_SOURCES.has('recruiter_notes')).toBe(true);
    const many = { notes: Array.from({ length: 30 }, (_, i) => ({ note: `note ${i}`, created_at: '2026-12-14T09:00:00Z' })) };
    const lines = recruiterNoteLines(many);
    expect(lines?.count).toBe(BRIEF_NOTES_MAX);
    expect(lines?.lines[0]).toContain('note 10');
    expect(recruiterNoteLines({})).toBeNull();
  });
});
