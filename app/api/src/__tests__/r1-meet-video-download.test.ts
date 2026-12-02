/**
 * The Meet video download (lib/r1/recording/meet-video-runtime.ts fetchMeetVideo): redirects are never
 * followed blindly. Each hop is checked against the same host allow-list before any request is sent
 * to it, at most R1_MEET_VIDEO_MAX_REDIRECTS hops, and no Authorization header is ever sent. The
 * global fetch is stubbed: no network.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchMeetVideo } from '../lib/r1/recording/meet-video-runtime.js';
import { R1_MEET_VIDEO_MAX_REDIRECTS } from '../lib/r1/recording/meet-video.js';

const START = 'https://us-west-2.recall.ai/api/v1/download/abc?token=t';
const S3 = 'https://bot-media-prod.s3.us-west-2.amazonaws.com/v.mp4?X-Amz-Signature=sig';

type Call = { url: string; init: RequestInit };
function stubFetch(answers: Record<string, () => Response>): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const answer = answers[url];
    if (!answer) throw new Error(`unexpected request to ${url}`);
    return answer();
  }));
  return calls;
}
const redirect = (location: string | null, status = 302) =>
  () => new Response(null, { status, headers: location === null ? {} : { location } });
const video = () => new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'content-length': '3' } });

afterEach(() => { vi.unstubAllGlobals(); });

describe('fetchMeetVideo redirects', () => {
  it('no redirect: one GET with redirect manual, no Authorization header; the class of the serving host', async () => {
    const calls = stubFetch({ [S3]: video });
    const answer = await fetchMeetVideo(S3, new AbortController().signal);
    expect(answer).toMatchObject({ status: 200, contentLength: 3, redirects: 0, hostClass: 's3_other' });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.init.redirect).toBe('manual');
    expect(JSON.stringify(calls[0]!.init.headers ?? {})).not.toMatch(/authorization/i);
  });
  it.each([301, 302, 303, 307, 308])('a %s to an allowed host is re-checked, then followed', async (status) => {
    const calls = stubFetch({ [START]: redirect(S3, status), [S3]: video });
    const answer = await fetchMeetVideo(START, new AbortController().signal);
    expect(answer).toMatchObject({ status: 200, redirects: 1, hostClass: 's3_other' });
    expect(calls.map((c) => c.url)).toEqual([START, S3]);
  });
  it('a relative Location is resolved against the hop it came from', async () => {
    const calls = stubFetch({ [START]: redirect('/media/v.mp4'), 'https://us-west-2.recall.ai/media/v.mp4': video });
    expect(await fetchMeetVideo(START, new AbortController().signal)).toMatchObject({ status: 200, redirects: 1, hostClass: 'recall' });
    expect(calls).toHaveLength(2);
  });
  it.each([
    ['https://evil.example/v.mp4', 'other'],
    ['http://bot-media-prod.s3.amazonaws.com/v.mp4', 'other'],
    ['https://169.254.169.254/latest/meta-data/', 'other'],
    ['https://ec2.us-east-1.amazonaws.com/v.mp4', 'aws_other'],
  ])('a redirect to %s is refused WITHOUT any request to it (%s)', async (location, cls) => {
    const calls = stubFetch({ [START]: redirect(location) });
    expect(await fetchMeetVideo(START, new AbortController().signal)).toMatchObject({ status: 0, body: null, refusedHost: cls, redirects: 1 });
    expect(calls.map((c) => c.url)).toEqual([START]);
  });
  it('a starting URL off the list is never requested at all', async () => {
    const calls = stubFetch({});
    expect(await fetchMeetVideo('https://evil.example/v.mp4', new AbortController().signal)).toMatchObject({ refusedHost: 'other', redirects: 0 });
    expect(calls).toEqual([]);
  });
  it(`more than ${R1_MEET_VIDEO_MAX_REDIRECTS} hops, or a redirect without Location, throws (the run waits)`, async () => {
    const hop = (n: number) => `https://us-west-2.recall.ai/hop/${n}`;
    const answers: Record<string, () => Response> = { [START]: redirect(hop(1)) };
    for (let n = 1; n <= R1_MEET_VIDEO_MAX_REDIRECTS + 1; n += 1) answers[hop(n)] = redirect(hop(n + 1));
    const calls = stubFetch(answers);
    await expect(fetchMeetVideo(START, new AbortController().signal)).rejects.toThrow('meet_video_redirect_refused');
    expect(calls).toHaveLength(R1_MEET_VIDEO_MAX_REDIRECTS + 1);
    stubFetch({ [START]: redirect(null) });
    await expect(fetchMeetVideo(START, new AbortController().signal)).rejects.toThrow('meet_video_redirect_refused');
  });
});
