/** Meet video facts (meet-video-facts.ts): the streaming MP4 scanner, the closed buckets, the host allow-list. */
import { describe, expect, it } from 'vitest';
import {
  createMp4FactsScanner, r1MeetVideoFactsBuckets, r1MeetVideoHostAllowed, r1MeetVideoHostClass,
} from '../lib/r1/recording/meet-video-facts.js';

const box = (type: string, payload: Buffer): Buffer => {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(8 + payload.length, 0);
  head.write(type, 4, 'latin1');
  return Buffer.concat([head, payload]);
};
function mvhd(timescale: number, duration: number): Buffer {
  const p = Buffer.alloc(100);
  p.writeUInt32BE(timescale, 12);
  p.writeUInt32BE(duration, 16);
  return box('mvhd', p);
}
function tkhd(width: number, height: number): Buffer {
  const p = Buffer.alloc(84);
  p.writeUInt32BE(width << 16, 76);
  p.writeUInt32BE(height << 16, 80);
  return box('tkhd', p);
}
/** A synthetic MP4: ftyp, a big mdat, then moov (as a non-faststart recording has it). */
export function syntheticMp4(mdatBytes: number, opts: { width?: number; height?: number; seconds?: number } = {}): Buffer {
  const moov = box('moov', Buffer.concat([
    mvhd(1000, (opts.seconds ?? 1200) * 1000),
    box('trak', tkhd(0, 0)),
    box('trak', tkhd(opts.width ?? 1280, opts.height ?? 720)),
  ]));
  return Buffer.concat([box('ftyp', Buffer.from('isom0000isomiso2', 'latin1')), box('mdat', Buffer.alloc(mdatBytes, 7)), moov]);
}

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
    ['https://someone-else.s3.amazonaws.com/x.mp4', 'aws_other', false],
    ['https://recall.example.com/x.mp4', 'other', false],
    ['http://us-west-2.recall.ai/x.mp4', 'other', false],
    ['https://user:pw@us-west-2.recall.ai/x.mp4', 'other', false],
    ['not a url', 'other', false],
  ] as const)('%s -> %s', (url, cls, allowed) => {
    expect(r1MeetVideoHostClass(url)).toBe(cls);
    expect(r1MeetVideoHostAllowed(r1MeetVideoHostClass(url))).toBe(allowed);
  });
});
