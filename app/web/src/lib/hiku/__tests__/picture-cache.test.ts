/** The tab's memory of pictures: bounded by count and total size, and emptied at sign-out with the rest of the data cache. */
import { QueryClient } from '@tanstack/react-query';
import { beforeEach, describe, expect, it } from 'vitest';
import { dropQueryCache } from '../../query/client';
import { cachedPictureUrl, clearPictureCache, pictureCacheSize, rememberPictureUrl } from '../picture-cache';

beforeEach(() => clearPictureCache());

describe('picture cache', () => {
  it('keeps at most 40 pictures, dropping the oldest first', () => {
    for (let i = 0; i < 45; i += 1) rememberPictureUrl(`k${i}`, `data:image/png;base64,${i}`);
    expect(pictureCacheSize().entries).toBe(40);
    expect(cachedPictureUrl('k0')).toBeUndefined();
    expect(cachedPictureUrl('k44')).toBeDefined();
  });

  it('is bounded by total size too, and never keeps one picture bigger than the whole bound', () => {
    const mb = (n: number) => `data:image/png;base64,${'A'.repeat(n * 1024 * 1024)}`;
    for (let i = 0; i < 6; i += 1) rememberPictureUrl(`big${i}`, mb(5));
    expect(pictureCacheSize().chars).toBeLessThanOrEqual(24 * 1024 * 1024);
    expect(cachedPictureUrl('big0')).toBeUndefined();
    expect(cachedPictureUrl('big5')).toBeDefined();
    rememberPictureUrl('huge', mb(30));
    expect(cachedPictureUrl('huge')).toBeUndefined();
  });

  it('replacing a key does not double count it', () => {
    rememberPictureUrl('a', 'x'.repeat(100));
    rememberPictureUrl('a', 'y'.repeat(50));
    expect(pictureCacheSize()).toEqual({ entries: 1, chars: 50 });
  });

  it('is emptied by the sign-out path (dropQueryCache)', () => {
    rememberPictureUrl('a', 'data:image/png;base64,AAAA');
    dropQueryCache(new QueryClient());
    expect(cachedPictureUrl('a')).toBeUndefined();
    expect(pictureCacheSize()).toEqual({ entries: 0, chars: 0 });
  });
});
