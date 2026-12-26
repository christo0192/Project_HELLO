import { Suspense, type ComponentType, type LazyExoticComponent } from 'react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { lazyPage, pageFile, RELOAD_GRACE_MS, routeOf, watchTypedText } from './lazy-page';

const ID = '3b0c1b52-0000-4000-8000-000000000001';
const gone = () => Promise.reject(new TypeError(`Failed to fetch dynamically imported module: https://app.example/assets/Page-a1b2.js?x=${ID}`));
const fine = () => Promise.resolve({ Page: () => <h1>The page</h1> });
const at = (path: string) => window.history.replaceState(null, '', path);

let warn: ReturnType<typeof vi.spyOn>;
const reload = vi.fn();
const open = async (loader: () => Promise<{ Page: ComponentType }>, name = 'Page') => {
  const Page = lazyPage(loader as () => Promise<Record<string, unknown>>, name, reload) as LazyExoticComponent<ComponentType>;
  const view = render(<Suspense fallback={<p>Loading</p>}><Page /></Suspense>);
  await act(async () => { await Promise.resolve(); });
  return view;
};
const message = () => screen.findByRole('alert');

beforeEach(() => {
  window.sessionStorage.clear();
  reload.mockReset();
  warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  at(`/candidates/${ID}?tab=phone`);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  at('/');
});

describe('a page whose file is here already', () => {
  it('is drawn at once, without the loading state React would keep for 300 ms', async () => {
    const waited = vi.fn(() => <p>Loading</p>);
    const Waiting = waited as ComponentType;
    const show = (file: ReturnType<typeof pageFile>) => {
      const Page = lazyPage(file as () => Promise<Record<string, unknown>>, 'Page', reload);
      return render(<Suspense fallback={<Waiting />}><Page /></Suspense>);
    };
    const early = pageFile(fine);
    await early();
    show(early).unmount();
    expect(waited).not.toHaveBeenCalled();

    show(early);
    expect(screen.getByRole('heading', { name: 'The page' })).toBeInTheDocument();
    cleanup();

    show(pageFile(fine));
    expect(screen.getByText('Loading')).toBeInTheDocument();
    expect(await screen.findByRole('heading', { name: 'The page' })).toBeInTheDocument();
  });

  it('gives the page its reload back, as any load does', async () => {
    (await open(gone)).unmount();
    expect(reload).toHaveBeenCalledTimes(1);
    const early = pageFile(fine);
    await early();
    (await open(early)).unmount();
    (await open(gone)).unmount();
    expect(reload).toHaveBeenCalledTimes(2);
  });
});

describe('a page whose file is gone after a release', () => {
  it('reloads the tab once, keeps the loading panel meanwhile, and logs the page and the route without the id', async () => {
    await open(gone);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Loading')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(warn.mock.calls).toEqual([['page_file_load_failed', { page: 'Page', route: '/candidates/:id', action: 'reload' }]]);
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/3b0c1b52|tab=|assets|Failed to fetch/);
  });

  it('the second failure shows the message and never reloads again', async () => {
    (await open(gone)).unmount();
    for (let i = 0; i < 3; i += 1) {
      const view = await open(gone);
      expect(await message()).toHaveTextContent('This page could not be loaded.');
      view.unmount();
    }
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('a page that loaded may reload the tab again after a later release; another page has its own turn', async () => {
    (await open(gone)).unmount();
    (await open(gone, 'Other')).unmount();
    expect(reload).toHaveBeenCalledTimes(2);
    (await open(fine)).unmount();
    (await open(gone)).unmount();
    expect(reload).toHaveBeenCalledTimes(3);
    await open(gone, 'Other');
    await message();
    expect(reload).toHaveBeenCalledTimes(3);
  });

  it('shows the message when the reload was refused ("Stay on page")', async () => {
    vi.useFakeTimers();
    await open(gone);
    await act(async () => { await vi.advanceTimersByTimeAsync(RELOAD_GRACE_MS); });
    expect(screen.getByRole('alert')).toBeInTheDocument();
  });

  it.each(['/candidate/join', '/candidate/r1', '/candidate/r1/meet', '/candidate/ended', '/book', '/book/manage', '/book/'])(
    'never reloads %s by itself', async (path) => {
      at(path);
      await open(gone);
      expect(await message()).toBeInTheDocument();
      expect(reload).not.toHaveBeenCalled();
      expect(window.sessionStorage).toHaveLength(0);
    });

  it('never reloads over typed text; a search box, an emptied field or a field that is gone does not count', async () => {
    const form = render(<><label>Note<textarea /></label><label>Find<input type="search" /></label></>);
    fireEvent.input(screen.getByLabelText('Find'), { target: { value: 'abc' } });
    fireEvent.input(screen.getByLabelText('Note'), { target: { value: 'Strong on objections' } });
    (await open(gone)).unmount();
    expect(reload).not.toHaveBeenCalled();
    fireEvent.input(screen.getByLabelText('Note'), { target: { value: '' } });
    (await open(gone, 'Second')).unmount();
    expect(reload).toHaveBeenCalledTimes(1);
    fireEvent.input(screen.getByLabelText('Note'), { target: { value: 'again' } });
    form.unmount();
    await open(gone, 'Third');
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it('offline: the message, and the one reload is kept for when the connection is back', async () => {
    const line = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    (await open(gone)).unmount();
    expect(reload).not.toHaveBeenCalled();
    expect(warn.mock.calls[0][1]).toMatchObject({ action: 'message' });
    line.mockReturnValue(true);
    await open(gone);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('holds only the typed-in fields that are still on the page', () => {
    const held = new Set<Element>();
    const stop = watchTypedText(document, held);
    for (let i = 0; i < 20; i += 1) {
      const view = render(<label>Note<textarea /></label>);
      fireEvent.input(screen.getByLabelText('Note'), { target: { value: `note ${i}` } });
      expect([...held]).toEqual([screen.getByLabelText('Note')]);
      view.unmount();
    }
    stop();
  });

  it.each(['getItem', 'setItem'] as const)('storage that refuses %s: the message, no reload, no crash', async (method) => {
    vi.spyOn(Storage.prototype, method).mockImplementation(() => { throw new DOMException('denied', 'SecurityError'); });
    (await open(gone)).unmount();
    await open(gone);
    expect(await message()).toBeInTheDocument();
    expect(reload).not.toHaveBeenCalled();
  });

  it('storage that forgets what it is given, or is not there at all: the same', async () => {
    const set = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => undefined);
    (await open(gone)).unmount();
    set.mockRestore();
    const get = vi.spyOn(window, 'sessionStorage', 'get').mockImplementation(() => { throw new DOMException('denied', 'SecurityError'); });
    (await open(gone)).unmount();
    expect(await (await open(fine)).findByText('The page')).toBeInTheDocument();
    get.mockRestore();
    expect(reload).not.toHaveBeenCalled();
  });

  it('the message is announced, its button is reached with Tab, and axe finds nothing', async () => {
    at('/book');
    const { container } = await open(gone);
    await message();
    await userEvent.tab();
    expect(screen.getByRole('button', { name: 'Reload' })).toHaveFocus();
    await expect(container).toHaveNoViolations();
  });
});

describe('a page whose file is there', () => {
  it('opens as before, with nothing logged or stored', async () => {
    await open(fine);
    expect(await screen.findByText('The page')).toBeInTheDocument();
    expect(warn).not.toHaveBeenCalled();
    expect(window.sessionStorage).toHaveLength(0);
  });
});

it('the logged route keeps only plain words', () => {
  expect(routeOf('/ask-hiku/reports/9f/print')).toBe('/ask-hiku/reports/:id/print');
  expect(routeOf(`/ashby/review/${ID}`)).toBe('/ashby/review/:id');
  expect(routeOf('/candidates/asha.rao@example.com')).toBe('/candidates/:id');
  expect(routeOf('/')).toBe('/');
});

it('every lazy page of the router and of the shared viewer goes through lazyPage', () => {
  for (const file of ['src/App.tsx', 'src/components/ProtectedRoute.tsx']) {
    const text = readFileSync(resolve(process.cwd(), file), 'utf8');
    expect(text, file).toMatch(/lazyPage\(/);
    expect(text, file).not.toMatch(/\blazy\(/);
  }
});
