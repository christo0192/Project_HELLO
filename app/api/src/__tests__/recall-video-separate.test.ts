/**
 * M044 A4: the Recall client's per-participant video calls and the pin (integrations/recall/client.ts):
 * the exact paths and bodies, and the closed parsers. The parts parser never keeps a participant's
 * name or email, and refuses a whole document when any part is malformed (fail closed).
 */
import { describe, expect, it } from 'vitest';
import {
  createRecallClient,
  parseRecallBotRecording,
  parseRecallVideoSeparateList,
  parseRecallVideoSeparateParts,
  type RecallTransportRequest,
} from '../integrations/recall/client.js';

const BOT = '7d000000-0000-4000-8000-000000000002';
const REC = '7d000000-0000-4000-8000-000000000009';
const KEY = 'k'.repeat(40);

function clientWith(body: unknown, status = 200) {
  const sent: RecallTransportRequest[] = [];
  const c = createRecallClient({
    apiKey: KEY,
    transport: async (req) => {
      sent.push(req);
      return new Response(body === undefined ? '' : JSON.stringify(body), { status });
    },
  });
  return { c, sent };
}

const part = (overrides: Record<string, unknown> = {}) => ({
  id: 'p1', participant: { id: 101, name: 'Jane Candidate', is_host: false, platform: 'google_meet', extra_data: { x: 1 }, email: 'jane@example.test' },
  start_timestamp: { absolute: '2026-12-14T10:31:00.250Z', relative: 12.5 }, duration: 600.5, type: 'webcam',
  download_url: 'https://bucket-recall.s3.amazonaws.com/p1.mp4?sig=1', ...overrides,
});

describe('parsers', () => {
  it('the bot\'s first recording id', () => {
    expect(parseRecallBotRecording({ id: BOT, recordings: [{ id: REC.toUpperCase() }] })).toEqual({ id: BOT, recordingId: REC });
    expect(parseRecallBotRecording({ id: BOT, recordings: [] })).toEqual({ id: BOT, recordingId: null });
    expect(parseRecallBotRecording({ id: 'nope' })).toBeNull();
  });

  it('the list: the first artifact\'s status, link and format', () => {
    expect(parseRecallVideoSeparateList({ next: null, results: [{ id: 'a', status: { code: 'done' }, data: { download_url: 'https://x.recall.ai/parts.json' }, format: 'mp4' }] }))
      .toEqual({ count: 1, status: 'done', downloadUrl: 'https://x.recall.ai/parts.json', format: 'mp4' });
    expect(parseRecallVideoSeparateList({ results: [] })).toEqual({ count: 0, status: null, downloadUrl: null, format: null });
    expect(parseRecallVideoSeparateList({ results: [{ status: { code: 'processing' }, data: { download_url: 'http://plain' } }] }))
      .toMatchObject({ status: 'processing', downloadUrl: null });
    expect(parseRecallVideoSeparateList([])).toBeNull();
  });

  it('the parts: closed, names and emails dropped', () => {
    const parts = parseRecallVideoSeparateParts([part(), part({ type: 'screenshare', participant: { id: 7, is_host: true } })]);
    expect(parts).toEqual([
      { participantId: 101, isHost: false, type: 'webcam', startAbsMs: Date.parse('2026-12-14T10:31:00.250Z'), durationMs: 600_500, url: 'https://bucket-recall.s3.amazonaws.com/p1.mp4?sig=1' },
      { participantId: 7, isHost: true, type: 'screenshare', startAbsMs: Date.parse('2026-12-14T10:31:00.250Z'), durationMs: 600_500, url: 'https://bucket-recall.s3.amazonaws.com/p1.mp4?sig=1' },
    ]);
    expect(JSON.stringify(parts)).not.toMatch(/Jane|example\.test|google_meet/);
  });

  it('one malformed part refuses the whole document', () => {
    for (const bad of [part({ type: 'audio' }), part({ participant: { id: -1 } }), part({ download_url: 'http://insecure' }),
      part({ start_timestamp: { relative: 1 } }), part({ duration: 'long' })]) {
      expect(parseRecallVideoSeparateParts([part(), bad])).toBeNull();
    }
    expect(parseRecallVideoSeparateParts({})).toBeNull();
  });
});

describe('calls', () => {
  it('getBotRecording reads GET /api/v1/bot/<id>/', async () => {
    const { c, sent } = clientWith({ id: BOT, recordings: [{ id: REC }] });
    expect(await c.getBotRecording(BOT)).toEqual({ id: BOT, recordingId: REC });
    expect(sent[0]).toMatchObject({ method: 'GET', url: `https://ap-northeast-1.recall.ai/api/v1/bot/${BOT}/` });
  });

  it('listVideoSeparate reads GET /api/v1/video_separate/?recording_id=<id>; a non-UUID id is never sent', async () => {
    const { c, sent } = clientWith({ results: [] });
    await c.listVideoSeparate(REC);
    expect(sent[0]!.url).toBe(`https://ap-northeast-1.recall.ai/api/v1/video_separate/?recording_id=${REC}`);
    await expect(c.listVideoSeparate('x&y=1')).rejects.toMatchObject({ category: 'invalid_request' });
    expect(sent).toHaveLength(1);
  });

  it('pinParticipant posts {"id": n} to /pin_participant/', async () => {
    const { c, sent } = clientWith({ id: BOT, status_changes: [] });
    await c.pinParticipant(BOT, 101);
    expect(sent[0]).toMatchObject({ method: 'POST', url: `https://ap-northeast-1.recall.ai/api/v1/bot/${BOT}/pin_participant/`, body: '{"id":101}' });
    await expect(c.pinParticipant(BOT, -1)).rejects.toMatchObject({ category: 'invalid_request' });
  });
});
