/**
 * app/web/vercel.json is production routing and nothing else checks it: CI
 * never deploys, and the CSP smoke test drives `vite preview`.
 *
 * It uses `routes`, not `headers` plus `rewrites`, because a missing /assets/
 * file must answer differently from a real one. Vercel applies `headers` before
 * its filesystem check, so with that form the 404 for a missing chunk carries
 * the year-long immutable header. A browser keeps that 404 and fails the import
 * from its cache, so after a rollback or revert brings the same hashed URL back,
 * reload cannot recover the page. Only a rule after `handle: filesystem` can set
 * the miss apart. Vercel's vercel.json docs list `handle` as deprecated, but it
 * is what `rewrites` compile to (@vercel/routing-utils getTransformedRoutes).
 *
 * The /api and app rules are what the earlier `rewrites` compiled to, so the
 * only new behaviour is the 404 rule. `resolve` below walks the routes the way
 * Vercel does, for the parts this config uses; it does not prove what Vercel
 * itself answers. After changing this file check a preview with `curl -I`: a
 * real chunk is immutable, a missing one is 404 and no-store, /api and app paths
 * still work, and every page but the Meet bridge carries the two frame headers
 * and the report-only content policy (docs/csp-lifecycle.md).
 * For a preview, push the commit to a branch named `preview/...`: no other branch gets one.
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve as resolvePath } from 'node:path';
import { describe, expect, it } from 'vitest';

const WEB_ROOT = resolvePath(__dirname, '../..');
const REPORT_ONLY = 'Content-Security-Policy-Report-Only';
const YEAR_IMMUTABLE = 'public, max-age=31536000, immutable';

type Route =
  | { handle: string }
  | { src: string; dest?: string; status?: number; headers?: Record<string, string>; continue?: boolean; check?: boolean };

interface VercelConfig {
  git?: { deploymentEnabled?: unknown };
  routes: Route[];
  headers?: unknown;
  rewrites?: unknown;
}

const config = JSON.parse(readFileSync(resolvePath(WEB_ROOT, 'vercel.json'), 'utf8')) as VercelConfig;

interface Outcome {
  /** True when the file on disk is what gets served. */
  servedFile: boolean;
  status?: number;
  dest?: string;
  cacheControl?: string;
}

/** What this config answers for `path`, given whether a file exists there. */
function resolve(path: string, { fileExists }: { fileExists: boolean }): Outcome {
  let cacheControl: string | undefined;
  for (const route of config.routes) {
    if ('handle' in route) {
      expect(route.handle).toBe('filesystem');
      if (fileExists) return { servedFile: true, cacheControl };
      continue;
    }
    // Vercel matches `src` without regard to case unless a route opts out.
    const match = new RegExp(route.src, 'i').exec(path);
    if (!match) continue;
    for (const [key, value] of Object.entries(route.headers ?? {})) {
      if (key.toLowerCase() === 'cache-control') cacheControl = value;
    }
    if (route.continue) continue;
    return { servedFile: false, status: route.status, dest: route.dest?.replace('$1', match[1] ?? ''), cacheControl };
  }
  return { servedFile: false, cacheControl };
}

/** Every header the rules before the filesystem check put on `path`. */
function pageHeaders(path: string): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const route of config.routes) {
    if ('handle' in route) break;
    if (route.continue && new RegExp(route.src, 'i').test(path)) Object.assign(headers, route.headers);
  }
  return headers;
}

describe('app/web/vercel.json', () => {
  it('keeps every rule in `routes`, the only form with a rule after the filesystem check', () => {
    expect(config.headers).toBeUndefined();
    expect(config.rewrites).toBeUndefined();
    expect(config.routes.filter((route) => 'handle' in route)).toEqual([{ handle: 'filesystem' }]);
  });

  it('builds main and branches named preview/..., and nothing else', () => {
    // The plan allows 100 builds a day for all branches together; past that, Vercel refuses new ones.
    // A branch is built when any pattern that matches it says true. `**` also matches names with a slash.
    expect(config.git?.deploymentEnabled).toEqual({ '**': false, main: true, 'preview/**': true });
  });

  describe('the protection headers', () => {
    const EVERYWHERE = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'strict-origin-when-cross-origin' };
    const NOT_IN_A_FRAME = { 'Content-Security-Policy': "frame-ancestors 'none'", 'X-Frame-Options': 'DENY' };

    it('are on every page: no other site can show it inside its own', () => {
      for (const path of ['/', '/index.html', '/dashboard', '/candidates/1', '/candidate/r1', '/candidate/r1/meeting', '/book', '/apis', '/favicon.svg',
        // The app itself answers these two as well: any address that is not a file and not under /api/.
        '/api', '/candidate/r1/meet/other']) {
        expect(pageHeaders(path), path).toEqual({ ...EVERYWHERE, ...NOT_IN_A_FRAME, [REPORT_ONLY]: pageHeaders('/')[REPORT_ONLY] });
      }
    });

    it('leave the Meet bridge free of the frame rule: the meeting bot decides how it opens that page', () => {
      for (const path of ['/candidate/r1/meet', '/candidate/r1/meet/']) expect(pageHeaders(path), path).toEqual(EVERYWHERE);
    });

    it('are not added to /api/, which sends its own (a stored picture has a stricter policy)', () => {
      for (const path of ['/api/', '/api/me', '/API/me', '/api/hiku/pictures/1']) expect(pageHeaders(path), path).toEqual({});
    });
  });

  describe('the full content policy, which only reports', () => {
    const policy = (path = '/') => pageHeaders(path)[REPORT_ONLY] ?? '';
    const sources = (directive: string): string[] => {
      const all = Object.fromEntries(policy().split('; ').map((part) => { const [name, ...rest] = part.split(' '); return [name, rest]; }));
      // Browsers do not fall back to default-src for these.
      const alone = ['base-uri', 'form-action', 'frame-ancestors', 'report-uri'].includes(directive);
      return all[directive] ?? (alone ? undefined : all['default-src']) ?? [];
    };
    /** What a browser would answer for one address, for the kinds of source this policy uses. */
    const allows = (directive: string, address: string): boolean => {
      const url = new URL(address, 'https://hiku.example.com');
      return sources(directive).some((source) => {
        if (source === "'self'") return url.protocol === 'https:' && url.origin === 'https://hiku.example.com';
        if (source.endsWith(':')) return url.protocol === source;
        const host = /^(https|wss):\/\/(\*\.)?([^*/]+)$/.exec(source);
        if (!host || url.protocol !== `${host[1]}:`) return false;
        return host[2] ? url.hostname.endsWith(`.${host[3]}`) : url.hostname === host[3];
      });
    };

    it('is sent with every page as a report, and what is enforced stays the frame rule alone', () => {
      for (const path of ['/', '/dashboard', '/candidates/1', '/candidate/r1', '/book', '/book/manage', '/login']) {
        expect(policy(path), path).toMatch(/^default-src 'self'; /);
        expect(pageHeaders(path)['Content-Security-Policy'], path).toBe("frame-ancestors 'none'");
      }
    });

    it('is not on the Meet bridge, the API or the hashed files', () => {
      for (const path of ['/candidate/r1/meet', '/candidate/r1/meet/', '/api/me', '/assets/index-abc.js']) expect(policy(path), path).toBe('');
    });

    it('reports to our own API through /api, and nowhere else', () => {
      expect(sources('report-uri')).toEqual(['/api/csp-report']);
      expect(policy()).not.toContain('report-to');
    });

    it.each([
      ['connect-src', '/api/me'],
      // The API's own address, in case the page is built to call it without the /api proxy.
      ['connect-src', `${new URL(config.routes.map((route) => ('dest' in route ? route.dest : '')).find((dest) => dest?.startsWith('https://'))!).origin}/api/me`],
      ['connect-src', 'https://example.supabase.co/auth/v1/token'],
      ['connect-src', 'wss://example.supabase.co/realtime/v1/websocket'],
      ['connect-src', 'https://example.supabase.co/storage/v1/object/sign/recording.ogg?token=x'],
      ['connect-src', 'wss://example.livekit.cloud/rtc'],
      ['connect-src', 'https://example.livekit.cloud/settings/regions'],
      ['connect-src', 'wss://project-hello-r1-rtc-spike.fly.dev/rtc'],
      ['connect-src', 'https://project-hello-r1-rtc-spike.fly.dev/rtc/validate'],
      ['connect-src', '/assets/rive-abc.wasm'],
      ['script-src', '/assets/index-abc.js'],
      ['style-src', '/assets/index-abc.css'],
      ['font-src', '/assets/figtree-latin.woff2'],
      ['img-src', '/ik-logo.png'],
      ['img-src', 'data:image/svg+xml;utf8,x'],
      ['img-src', 'blob:https://hiku.example.com/1'],
      ['img-src', 'https://account.r2.cloudflarestorage.com/bucket/frame.jpg?sig=x'],
      ['media-src', 'https://example.supabase.co/storage/v1/object/sign/recording.ogg?token=x'],
      ['media-src', 'https://account.r2.cloudflarestorage.com/bucket/r1.mp4?sig=x'],
      ['media-src', 'https://account.eu.r2.cloudflarestorage.com/bucket/r1.mp4?sig=x'],
      ['media-src', 'blob:https://hiku.example.com/1'],
    ])('names what the pages load: %s %s', (directive, address) => {
      expect(allows(directive, address)).toBe(true);
    });

    it('lets the Rive animation compile, and the charts and the document preview style themselves', () => {
      expect(sources('script-src')).toEqual(["'self'", "'wasm-unsafe-eval'"]);
      expect(sources('style-src')).toEqual(["'self'", "'unsafe-inline'"]);
    });

    it.each([
      ['connect-src', 'https://other.example.com/'],
      ['connect-src', 'https://supabase.co.example.com/'],
      ['connect-src', 'https://another-app.fly.dev/'],
      ['script-src', 'https://other.example.com/x.js'],
      ['script-src', 'blob:https://hiku.example.com/1'],
      ['worker-src', 'blob:https://hiku.example.com/1'],
      ['img-src', 'https://other.example.com/x.png'],
      ['frame-src', 'https://other.example.com/'],
      ['form-action', 'https://other.example.com/'],
      ['base-uri', 'https://other.example.com/'],
    ])('would report anything else: %s %s', (directive, address) => {
      expect(sources(directive).length).toBeGreaterThan(0);
      expect(allows(directive, address)).toBe(false);
    });

    it('names no whole scheme or every host, and no plug-ins', () => {
      expect(policy()).not.toMatch(/https:(?!\/\/)|wss:(?!\/\/)| \*|unsafe-eval'(?<!wasm-unsafe-eval')/);
      expect(sources('object-src')).toEqual(["'none'"]);
    });
  });

  describe('a file that exists', () => {
    it('under /assets/ is cacheable for a year and never revalidated', () => {
      for (const path of ['/assets/index-rhdJljo5.js', '/assets/index-abc123.css', '/assets/inter-latin-400.woff2']) {
        expect(resolve(path, { fileExists: true })).toEqual({ servedFile: true, cacheControl: YEAR_IMMUTABLE });
      }
    });

    it('anywhere else is left to revalidate, above all index.html', () => {
      for (const path of ['/', '/index.html', '/favicon.svg', '/ik-logo.png', '/assets-old/x.js']) {
        expect(resolve(path, { fileExists: true })).toEqual({ servedFile: true, cacheControl: undefined });
      }
    });

    it('under /assets/ is always hashed: no unhashed file can land there', () => {
      // `public/` is copied to the output as is, with no hash in the name.
      expect(existsSync(resolvePath(WEB_ROOT, 'public/assets'))).toBe(false);
      // Vite's default names carry the content hash; overriding them must keep it.
      expect(readFileSync(resolvePath(WEB_ROOT, 'vite.config.ts'), 'utf8')).not.toMatch(
        /assetsDir|assetFileNames|chunkFileNames|entryFileNames/,
      );
    });
  });

  describe('a path with no file behind it', () => {
    const MISSING_ASSETS = ['/assets/CandidatesPage-gone1234.js', '/assets/nested/gone.css', '/assets/', '/ASSETS/gone.js'];

    it('is a 404 under /assets/, so a stale tab never gets index.html as a chunk', () => {
      for (const path of MISSING_ASSETS) {
        const outcome = resolve(path, { fileExists: false });
        expect(outcome.status).toBe(404);
        expect(outcome.dest).toBeUndefined();
      }
    });

    it('under /assets/ is never stored, so the chunk loads again once a rollback restores it', () => {
      for (const path of MISSING_ASSETS) {
        expect(resolve(path, { fileExists: false }).cacheControl).toBe('no-store');
      }
    });

    it('still reaches the app for every other path', () => {
      for (const path of [
        '/',
        '/dashboard',
        '/candidates/11111111-1111-4111-8111-111111111111',
        '/mfa/enroll',
        '/privacy-notice',
        // The Meet bridge the Recall bot loads (its ticket rides in the fragment, never sent).
        '/candidate/r1/meet',
        // The public booking page (M035): the one link the hiring team sends every candidate.
        '/book',
        // Its manage page (M035): the manage token rides in the fragment, never sent.
        '/book/manage',
        // A route that merely starts with the word is not an asset.
        '/assets',
        '/assets-old/x.js',
        '/assetsfoo',
      ]) {
        expect(resolve(path, { fileExists: false })).toEqual({
          servedFile: false,
          status: undefined,
          dest: '/index.html',
          cacheControl: undefined,
        });
      }
    });

    it('still proxies /api/ to the API on Fly, whole path included, adding no cache header', () => {
      for (const [path, dest] of [
        ['/api/me', 'https://project-hello-api.fly.dev/api/me'],
        ['/api/candidates/summary', 'https://project-hello-api.fly.dev/api/candidates/summary'],
      ]) {
        expect(resolve(path, { fileExists: false })).toEqual({ servedFile: false, status: undefined, dest, cacheControl: undefined });
      }
    });
  });
});
