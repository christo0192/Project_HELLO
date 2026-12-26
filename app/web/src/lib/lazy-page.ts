/**
 * Lazy pages that survive a release.
 *
 * Every build renames its files, so a tab opened before a release asks for page files that are gone. When a
 * page's file does not load, the tab is reloaded once, which brings the new version at the same address. It is
 * never reloaded by itself on a page a candidate, or the Meet tile, is looking at, nor while typed text is
 * still on the screen, nor offline, where a reload would replace a working app with the browser's own error
 * page: there, and when the reload did not help, the page shows a short message with a Reload button instead
 * (components/PageLoadFailed.tsx).
 *
 * One reload per page and tab: the page's name is kept in sessionStorage until that page loads. When the
 * storage is blocked nothing would remember the reload, so there is none.
 */
import { lazy, type ComponentType } from 'react';
import { PageLoadFailed } from '../components/PageLoadFailed';

const RELOADED_KEY = 'hiku.page-reloaded';
/** The interview pages, the Meet tile and the booking pages. */
const NEVER_RELOAD = /^\/(?:candidate|book)(?:\/|$)/;
/** A reload that has not happened by now was refused (a "Leave site?" question answered with Stay). */
export const RELOAD_GRACE_MS = 10_000;

// ── Typed text ───────────────────────────────────────────────────────

/** Inputs whose value is not text a person would lose. */
const NOT_TEXT = new Set(['search', 'checkbox', 'radio', 'range', 'color', 'button', 'submit', 'reset', 'file', 'hidden']);
const typedIn = new Set<Element>();

/** Remembers the fields a person typed in. React keeps a field's default equal to its value, so the page cannot be asked afterwards. */
export function watchTypedText(target: Document = document, fields: Set<Element> = typedIn): () => void {
  const onInput = (event: Event) => {
    const field = event.target;
    // A field that left the page would keep that whole page in memory for as long as the tab is open.
    for (const f of fields) if (!f.isConnected) fields.delete(f);
    if (field instanceof HTMLTextAreaElement || (field instanceof HTMLInputElement && !NOT_TEXT.has(field.type))
      || (field instanceof HTMLElement && field.getAttribute('contenteditable') !== null)) fields.add(field);
  };
  target.addEventListener('input', onInput, true);
  return () => target.removeEventListener('input', onInput, true);
}
if (typeof document !== 'undefined') watchTypedText();

function hasTypedText(): boolean {
  for (const field of typedIn) {
    if (!field.isConnected) typedIn.delete(field);
    else if ((field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement ? field.value : field.textContent ?? '').trim() !== '') return true;
  }
  return false;
}

// ── The one reload ───────────────────────────────────────────────────

function reloadedPages(): string[] {
  const value: unknown = JSON.parse(window.sessionStorage.getItem(RELOADED_KEY) ?? '[]');
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

/** True when this page may reload the tab now; the reload is written down first. */
function claimReload(name: string): boolean {
  try {
    const pages = reloadedPages();
    if (pages.includes(name)) return false;
    window.sessionStorage.setItem(RELOADED_KEY, JSON.stringify([...pages, name]));
    return reloadedPages().includes(name);
  } catch {
    return false;
  }
}

function forgetReload(name: string): void {
  try {
    if (window.sessionStorage.getItem(RELOADED_KEY) === null) return;
    const pages = reloadedPages().filter((p) => p !== name);
    if (pages.length === 0) window.sessionStorage.removeItem(RELOADED_KEY);
    else window.sessionStorage.setItem(RELOADED_KEY, JSON.stringify(pages));
  } catch {
    // Blocked storage: nothing was written down either.
  }
}

/** The address without anything that names a person or a record: only plain words stay. */
export function routeOf(pathname: string): string {
  return pathname.split('/').map((part) => (part === '' || /^[a-z][a-z0-9-]{0,23}$/.test(part) ? part : ':id')).join('/');
}

/** A page's file. `now` is set once the file is here. */
export interface PageFile<T = unknown> {
  (): Promise<T>;
  now?: T;
}

/** Remembers the file it loaded, so that `lazyPage` can draw the page without a loading state. */
export function pageFile<T>(load: () => Promise<T>): PageFile<T> {
  const file: PageFile<T> = () => load().then((mod) => {
    file.now = mod;
    return mod;
  });
  return file;
}

/**
 * Named-export wrapper for React.lazy (pages use named exports).
 *
 * A file that is already here answers in the same moment, and React then draws the page at once. Any promise,
 * even a settled one, would bring up the loading state, which React keeps on the screen for at least 300 ms.
 */
export function lazyPage<T extends { [K in string]: unknown }>(
  loader: PageFile<T>,
  name: keyof T & string,
  reload: () => void = () => window.location.reload(),
) {
  return lazy((): Promise<{ default: ComponentType }> => {
    if (!loader.now) return load();
    forgetReload(name);
    const page = { default: loader.now[name] as ComponentType };
    return { then: (ok: (value: typeof page) => void) => ok(page) } as unknown as Promise<typeof page>;
  });

  async function load(): Promise<{ default: ComponentType }> {
    try {
      const mod = await loader();
      forgetReload(name);
      return { default: mod[name] as ComponentType };
    } catch {
      const { pathname } = window.location;
      const reloads = navigator.onLine !== false && !NEVER_RELOAD.test(pathname) && !hasTypedText() && claimReload(name);
      // Fixed words, the page's name and the route: no address, no id, no text of the error.
      console.warn('page_file_load_failed', { page: name, route: routeOf(pathname), action: reloads ? 'reload' : 'message' });
      if (reloads) {
        reload();
        await new Promise((resolve) => setTimeout(resolve, RELOAD_GRACE_MS));
      }
      return { default: PageLoadFailed };
    }
  }
}
