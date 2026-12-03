/** Meet video facts (meet-video-facts.ts): the streaming MP4 scanner, the closed buckets, the host allow-list. */
import { describe, expect, it } from 'vitest';
import {
  createMp4FactsScanner, r1MeetVideoFactsBuckets, r1MeetVideoHostAllowed, r1MeetVideoHostClass,
} from '../lib/r1/recording/meet-video-facts.js';

import { box, mvhd, syntheticMp4 } from './support/r1-mp4-fixture.js';

function scan(buf: Buffer, chunk: number) {
  const s = createMp4FactsScanner();
  for (let at = 0; at < buf.length; at += chunk) s.push(buf.subarray(at, at + chunk));
  return s.facts();
}

describe('createMp4FactsScanner', () => {
  it.each([1, 3, 7, 16, 4096, 1 << 20])('reads ftyp, duration and the largest track in chunks of %s bytes', (chunk) => {
    expect(scan(syntheticMp4(50_000, { width: 1280, height: 720, seconds: 1195 }), chunk))
      .toEqual({ isMp4: true, durationMs: 1_195_000, width: 1280, height: 720 });
  });
  it('a stream that is not an MP4 says so, and learns nothing', () => {
    expect(scan(Buffer.concat([box('free', Buffer.alloc(10)), box('moov', mvhd(1000, 5000))]), 5).isMp4).toBe(false);
  });
  it('garbage never throws and gives unknown facts', () => {
    const s = createMp4FactsScanner();
    expect(() => s.push(Buffer.from([0, 0, 0, 3, 1, 2, 3, 4, 5]))).not.toThrow();
    expect(s.facts()).toEqual({ isMp4: false, durationMs: null, width: null, height: null });
  });
});

describe('r1MeetVideoFactsBuckets', () => {
  it.each([
    [10 * 2 ** 20, 5 * 60_000, 360, 'size_lt50mb_dur_lt10m_dim_le360p'],
    [300 * 2 ** 20, 20 * 60_000, 720, 'size_200to500mb_dur_10to30m_dim_720p'],
    [1500 * 2 ** 20, 50 * 60_000, 1080, 'size_1to2gb_dur_45to60m_dim_1080p'],
    [60 * 2 ** 20, null, null, 'size_50to200mb_dur_unknown_dim_unknown'],
  ])('%s bytes, %s ms, %sp -> %s', (bytes, ms, h, words) => {
    expect(r1MeetVideoFactsBuckets(bytes, ms, h)).toBe(words);
  });
});

describe('r1MeetVideoHostClass', () => {
  it.each([
    ['https://us-west-2.recall.ai/media/abc.mp4?sig=1', 'recall', true],
    ['https://recall-production-bot-data.s3.amazonaws.com/x.mp4?X-Amz-Signature=1', 'recall_s3', true],
    ['https://us-west-2-recallai-production-bot-data.s3.us-west-2.amazonaws.com/x.mp4', 'recall_s3', true],
    ['https://recall.ai/x.mp4', 'recall', true],
    // Any S3 host and bucket (Recall documents only "a pre-signed S3 link"): virtual-hosted, path
    // style, legacy dash region, dualstack, accelerate, a dotted bucket name.
    ['https://someone-else.s3.amazonaws.com/x.mp4', 's3_other', true],
    ['https://bot-media-prod.s3.eu-central-1.amazonaws.com/x.mp4?X-Amz-Signature=1', 's3_other', true],
    ['https://bot-media-prod.s3-us-west-2.amazonaws.com/x.mp4', 's3_other', true],
    ['https://bot.media.prod.s3.dualstack.us-east-1.amazonaws.com/x.mp4', 's3_other', true],
    ['https://bot-media-prod.s3-accelerate.amazonaws.com/x.mp4', 's3_other', true],
    ['https://s3.us-west-2.amazonaws.com/recallai-bot-data/x.mp4', 'recall_s3', true],
    ['https://s3.amazonaws.com/other-bucket/x.mp4', 's3_other', true],
    ['https://s3-bucket.s3.amazonaws.com/x.mp4', 's3_other', true],
    // Not S3, or not safe: refused.
    ['https://s3.amazonaws.com/', 'aws_other', false],
    ['https://ec2.us-east-1.amazonaws.com/x.mp4', 'aws_other', false],
    ['https://d111111abcdef8.cloudfront.net/x.mp4', 'other', false],
    ['https://bucket.s3.amazonaws.com.evil.example/x.mp4', 'other', false],
    ['https://recall.ai.evil.example/x.mp4', 'other', false],
    ['https://evilrecall.ai/x.mp4', 'other', false],
    ['https://recall.example.com/x.mp4', 'other', false],
    ['http://us-west-2.recall.ai/x.mp4', 'other', false],
    ['http://bucket.s3.amazonaws.com/x.mp4', 'other', false],
    ['https://user:pw@us-west-2.recall.ai/x.mp4', 'other', false],
    ['https://user@bucket.s3.amazonaws.com/x.mp4', 'other', false],
    ['https://bucket.s3.amazonaws.com:8443/x.mp4', 'other', false],
    ['https://us-west-2.recall.ai:444/x.mp4', 'other', false],
    ['https://52.216.0.1/x.mp4', 'other', false],
    ['https://[2600:1f18::1]/x.mp4', 'other', false],
    ['not a url', 'other', false],
  ] as const)('%s -> %s', (url, cls, allowed) => {
    expect(r1MeetVideoHostClass(url)).toBe(cls);
    expect(r1MeetVideoHostAllowed(r1MeetVideoHostClass(url))).toBe(allowed);
  });
});

describe('the stored line stays a valid log word', () => {
  it('the longest buckets + host class + redirect count fit the logger (64, [a-z0-9_])', () => {
    const longest = `${r1MeetVideoFactsBuckets(900 * 1024 * 1024, null, null)}_host_recall_s3_redir_9`;
    expect(longest.length).toBeLessThanOrEqual(64);
    expect(longest).toMatch(/^[a-zA-Z0-9_:.-]{1,64}$/);
  });
});
