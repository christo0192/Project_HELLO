/** `parseRecallBotMedia` (Meet video): a strict, closed read of a bot's first recording's mixed video. */
import { describe, expect, it } from 'vitest';
import { parseRecallBotMedia } from '../integrations/recall/client.js';

const ID = '7f155000-0000-4000-8000-003000000001';
const bot = (recordings: unknown[]) => ({ id: ID, status_changes: [], recordings, meeting_url: 'https://meet.google.com/abc-defg-hij' });

describe('parseRecallBotMedia', () => {
  it('reads the status code, the https link and the recording start of the FIRST recording only', () => {
    expect(parseRecallBotMedia(bot([
      { started_at: '2026-12-03T05:00:01.5Z', media_shortcuts: { video_mixed: { status: { code: 'DONE' }, data: { download_url: 'https://a.recall.ai/v.mp4?s=1' } } } },
      { started_at: '2026-12-03T06:00:00Z', media_shortcuts: { video_mixed: { status: { code: 'failed' } } } },
    ]))).toEqual({ id: ID, recordingCount: 2, recordingStartedAt: '2026-12-03T05:00:01.500Z',
      mixedVideo: { status: 'done', downloadUrl: 'https://a.recall.ai/v.mp4?s=1' } });
  });
  it('no recording or no mixed video: mixedVideo null', () => {
    expect(parseRecallBotMedia(bot([]))?.mixedVideo).toBeNull();
    expect(parseRecallBotMedia(bot([{ media_shortcuts: { participant_events: {} } }]))?.mixedVideo).toBeNull();
  });
  it('a link that is not https is no link; a junk status is no status', () => {
    expect(parseRecallBotMedia(bot([{ media_shortcuts: { video_mixed: { status: { code: 'drop table' }, data: { download_url: 'http://x/v.mp4' } } } }]))?.mixedVideo)
      .toEqual({ status: null, downloadUrl: null });
  });
  it('not a bot: null', () => {
    expect(parseRecallBotMedia(null)).toBeNull();
    expect(parseRecallBotMedia({ id: 'nope' })).toBeNull();
  });
});
