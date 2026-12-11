/**
 * Meet interview video: what we learn about a file without opening it, and where we accept it from.
 *
 * Nobody has seen a real Recall mixed MP4 yet, so nothing here assumes a resolution, a host name or a
 * size. Everything is read from the bytes as they stream past, and only CLOSED buckets are logged.
 *
 *   `createMp4FactsScanner()` watches the stream's top-level ISO-BMFF boxes: the first must be `ftyp`
 *   (an MP4 at all), and the `moov` box (copied only when it is at most 16 MiB) gives the movie
 *   duration (`mvhd`) and the largest track width x height (`tkhd`). Memory: at most one `moov` copy.
 *   `r1MeetVideoFactsBuckets(...)` turns bytes, duration and height into closed words for the one info
 *   line of a stored video (`r1_meet_video_stored`).
 *   `r1MeetVideoHostClass(url)` is the closed download-host allow-list: Recall documents only "a
 *   pre-signed S3 link", so its own domain (`*.recall.ai`) and ANY Amazon S3 host are allowed
 *   (`recall_s3` when the bucket names Recall, else `s3_other`; the class is logged with every stored
 *   video so the list can be tightened after the first real file). Anything else is `aws_other` or
 *   `other`: the caller logs the closed alert `host_not_allowed` (never the URL), leaves the media at
 *   Recall for its 48 h and fetches nothing. Redirects are re-checked against the same list hop by hop.
 */

export const R1_MEET_VIDEO_MOOV_MAX_BYTES = 16 * 1024 * 1024;

export interface R1Mp4Facts {
  /** The first box was `ftyp`. */
  readonly isMp4: boolean;
  readonly durationMs: number | null;
  readonly width: number | null;
  readonly height: number | null;
}

export interface R1Mp4FactsScanner {
  push(chunk: Uint8Array): void;
  facts(): R1Mp4Facts;
}

/** M044 A4: the facts plus which track kinds the `moov` declares (`hdlr` handler types). */
export interface R1Mp4TrackFacts extends R1Mp4Facts {
  readonly hasVideo: boolean;
  readonly hasAudio: boolean;
}

export interface R1Mp4TrackScanner {
  push(chunk: Uint8Array): void;
  facts(): R1Mp4TrackFacts;
}

/**
 * M044 A4: the same streaming scanner, also reporting whether the movie has a video (`vide`) and a
 * sound (`soun`) track, read from each `trak > mdia > hdlr` of the `moov` it captured (the candidate
 * lane never stores a video without audio). Never throws.
 */
export function createMp4TrackScanner(): R1Mp4TrackScanner {
  const handlers = new Set<string>();
  const inner = scanner((moov) => {
    try { collectHandlers(moov, handlers); } catch { /* unknown: no track kinds */ }
  });
  return {
    push: (chunk) => inner.push(chunk),
    facts: () => Object.freeze({ ...inner.facts(), hasVideo: handlers.has('vide'), hasAudio: handlers.has('soun') }),
  };
}

function collectHandlers(moov: Buffer, out: Set<string>): void {
  boxes(moov, (type, trak) => {
    if (type !== 'trak') return;
    boxes(trak, (inner, mdia) => {
      if (inner !== 'mdia') return;
      boxes(mdia, (leaf, hdlr) => {
        // hdlr: version and flags (4), pre_defined (4), handler_type (4).
        if (leaf === 'hdlr' && hdlr.length >= 12) out.add(hdlr.toString('latin1', 8, 12));
      });
    });
  });
}

/** A streaming top-level box scanner (see the header). Never throws. */
export function createMp4FactsScanner(): R1Mp4FactsScanner {
  return scanner();
}

function scanner(onMoov?: (moov: Buffer) => void): R1Mp4FactsScanner {
  let header = Buffer.alloc(0);
  let boxIndex = 0;
  let remaining = 0; // bytes of the current box's payload still to pass
  let capture: Buffer[] | null = null;
  let isMp4 = false;
  let broken = false;
  let facts: { durationMs: number | null; width: number | null; height: number | null } = { durationMs: null, width: null, height: null };

  const finishMoov = (moov: Buffer): void => {
    try { facts = parseMoov(moov); } catch { /* facts stay unknown */ }
    onMoov?.(moov);
  };

  return {
    push(chunk: Uint8Array) {
      if (broken) return;
      let data = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      while (data.length > 0) {
        if (remaining > 0) {
          const take = Math.min(remaining, data.length);
          if (capture !== null) capture.push(Buffer.from(data.subarray(0, take)));
          remaining -= take;
          data = data.subarray(take);
          if (remaining === 0 && capture !== null) {
            finishMoov(Buffer.concat(capture));
            capture = null;
          }
          continue;
        }
        const take = Math.min(16 - header.length, data.length);
        header = Buffer.concat([header, data.subarray(0, take)]);
        data = data.subarray(take);
        if (header.length < 8) return;
        let size = header.readUInt32BE(0);
        const type = header.toString('latin1', 4, 8);
        let headerBytes = 8;
        if (size === 1) {
          if (header.length < 16) return; // only when the stream has no byte left: wait for more
          const large = header.readBigUInt64BE(8);
          size = large > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(large);
          headerBytes = 16;
        }
        if (boxIndex === 0) isMp4 = type === 'ftyp';
        boxIndex += 1;
        if (size === 0) { broken = true; return; } // to the end of the file: nothing more to learn
        if (size < headerBytes) { broken = true; return; }
        // Bytes read into `header` beyond this box's header belong to its payload.
        const extra = header.subarray(headerBytes);
        header = Buffer.alloc(0);
        remaining = size - headerBytes;
        capture = type === 'moov' && remaining <= R1_MEET_VIDEO_MOOV_MAX_BYTES ? [] : null;
        if (extra.length > 0) data = Buffer.concat([extra, data]);
      }
    },
    facts() {
      return Object.freeze({ isMp4, ...facts });
    },
  };
}

/** Walk the boxes of `buf` (a container's payload), calling `visit` with each type and payload. */
function boxes(buf: Buffer, visit: (type: string, payload: Buffer) => void): void {
  let at = 0;
  while (at + 8 <= buf.length) {
    let size = buf.readUInt32BE(at);
    const type = buf.toString('latin1', at + 4, at + 8);
    let head = 8;
    if (size === 1) {
      if (at + 16 > buf.length) return;
      size = Number(buf.readBigUInt64BE(at + 8));
      head = 16;
    }
    if (size === 0) size = buf.length - at;
    if (size < head || at + size > buf.length) return;
    visit(type, buf.subarray(at + head, at + size));
    at += size;
  }
}

function parseMoov(moov: Buffer): { durationMs: number | null; width: number | null; height: number | null } {
  let durationMs: number | null = null;
  let width: number | null = null;
  let height: number | null = null;
  boxes(moov, (type, payload) => {
    if (type === 'mvhd' && payload.length >= 20) {
      const version = payload[0];
      const timescale = version === 1 ? payload.readUInt32BE(20) : payload.readUInt32BE(12);
      const duration = version === 1 ? Number(payload.readBigUInt64BE(24)) : payload.readUInt32BE(16);
      if (timescale > 0 && Number.isFinite(duration)) {
        const ms = Math.round((duration / timescale) * 1000);
        if (ms >= 1 && ms <= 86_400_000) durationMs = ms;
      }
    }
    if (type === 'trak') {
      boxes(payload, (inner, body) => {
        if (inner !== 'tkhd') return;
        const at = body[0] === 1 ? 88 : 76;
        if (body.length < at + 8) return;
        const w = body.readUInt32BE(at) >>> 16;
        const h = body.readUInt32BE(at + 4) >>> 16;
        if (w >= 16 && h >= 16 && w <= 8192 && h <= 8192 && (width === null || w * h > width * (height ?? 0))) {
          width = w;
          height = h;
        }
      });
    }
  });
  return { durationMs, width, height };
}

/** The closed words of one stored video (see the header). */
export function r1MeetVideoFactsBuckets(bytes: number, durationMs: number | null, height: number | null): string {
  const mb = bytes / (1024 * 1024);
  const size = mb < 50 ? 'lt50mb' : mb < 200 ? '50to200mb' : mb < 500 ? '200to500mb' : mb < 1024 ? '500mbto1gb' : '1to2gb';
  const min = durationMs === null ? null : durationMs / 60_000;
  const duration = min === null ? 'unknown' : min < 10 ? 'lt10m' : min < 30 ? '10to30m' : min < 45 ? '30to45m' : min < 60 ? '45to60m' : 'gt60m';
  const dim = height === null ? 'unknown' : height <= 360 ? 'le360p' : height <= 480 ? '480p' : height <= 720 ? '720p' : height <= 1080 ? '1080p' : 'gt1080p';
  return `size_${size}_dur_${duration}_dim_${dim}`;
}

export type R1MeetVideoHostClass = 'recall' | 'recall_s3' | 's3_other' | 'aws_other' | 'other';

const S3_SERVICE_LABEL = /^s3(?:-[a-z0-9-]+)?$/;
const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;

/**
 * The closed class of a download URL's host. Never throws. https only, no userinfo, no non-default
 * port; an IP literal can match no class but `other`.
 *   `recall`    recall.ai or any subdomain of it.
 *   `recall_s3` an Amazon S3 host (virtual-hosted or path style, any region) whose bucket names Recall.
 *   `s3_other`  any other Amazon S3 host and bucket. Allowed: the link comes from Recall's own
 *               authenticated API answer over TLS, and Recall's bucket name is not documented.
 *   `aws_other` any other amazonaws.com host; `other` everything else. Both refused.
 */
export function r1MeetVideoHostClass(url: string): R1MeetVideoHostClass {
  let host: string;
  let path: string;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port) return 'other';
    host = parsed.hostname.toLowerCase();
    path = parsed.pathname;
  } catch {
    return 'other';
  }
  const labels = host.split('.');
  if (labels.some((label) => !HOST_LABEL.test(label))) return 'other';
  if (host === 'recall.ai' || host.endsWith('.recall.ai')) return 'recall';
  if (labels.length < 3 || labels[labels.length - 1] !== 'com' || labels[labels.length - 2] !== 'amazonaws') return 'other';
  // The S3 service label is the right-most `s3` or `s3-...` label before amazonaws.com; what precedes
  // it is the bucket (virtual-hosted style), and nothing precedes it in path style.
  let service = -1;
  for (let i = labels.length - 3; i >= 0; i -= 1) {
    if (S3_SERVICE_LABEL.test(labels[i]!)) { service = i; break; }
  }
  if (service < 0) return 'aws_other';
  const bucket = service > 0 ? labels.slice(0, service).join('.') : (path.split('/')[1] ?? '').toLowerCase();
  if (bucket === '') return 'aws_other';
  return bucket.includes('recall') ? 'recall_s3' : 's3_other';
}

export function r1MeetVideoHostAllowed(cls: R1MeetVideoHostClass): boolean {
  return cls === 'recall' || cls === 'recall_s3' || cls === 's3_other';
}
