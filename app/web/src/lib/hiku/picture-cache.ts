/**
 * Ask Hiku pasted pictures (M047): the tab's memory of pictures it has shown, as `data:` URLs. Bounded by count AND by
 * total size (a few dozen small ones, at most about 24 MB of text), oldest dropped first, and emptied with the rest of
 * the data cache when the person signs out (lib/query/client.ts dropQueryCache), so nothing of theirs outlives the sign-in.
 * No network and no imports: it is safe to call from anywhere.
 */
const MAX_ENTRIES = 40;
const MAX_TOTAL_CHARS = 24 * 1024 * 1024;

const urls = new Map<string, string>();
let total = 0;

export function cachedPictureUrl(key: string): string | undefined {
  return urls.get(key);
}

export function rememberPictureUrl(key: string, url: string): void {
  const old = urls.get(key);
  if (old !== undefined) {
    total -= old.length;
    urls.delete(key);
  }
  if (url.length > MAX_TOTAL_CHARS) return;
  urls.set(key, url);
  total += url.length;
  while (urls.size > MAX_ENTRIES || total > MAX_TOTAL_CHARS) {
    const oldest = urls.keys().next().value;
    if (oldest === undefined) break;
    total -= (urls.get(oldest) as string).length;
    urls.delete(oldest);
  }
}

/** Forget every picture: at sign-out, and in tests. */
export function clearPictureCache(): void {
  urls.clear();
  total = 0;
}

export function pictureCacheSize(): { entries: number; chars: number } {
  return { entries: urls.size, chars: total };
}
