/**
 * What a visit downloads, and when: the page's files come while the server is still being asked who the person
 * is (nothing of the page is shown before the answer), and a page for candidates brings none of the staff pages.
 *
 * The dev server serves every source file on its own, so a page's file is seen by its name. That the build keeps
 * them apart as well follows from the same `import()` calls.
 */
import { expect, test } from './fixtures/harness';
import { MOCK_API_ORIGIN } from './fixtures/env';
import { openBook, test as bookTest } from './fixtures/book-harness';

/** The pages and the frame among the files a page asked for, in order. */
const STAFF_FILE = /\/src\/(?:pages|components)\/(Layout|DashboardPage|CandidatesPage|RolesPage|CandidateDetailPage|AskHikuPage|MissionControlPage|LoginPage)\.tsx/;

for (const [path, file, heading] of [
  ['/dashboard', 'DashboardPage', /dashboard/i],
  ['/candidates', 'CandidatesPage', /candidates/i],
  ['/', 'DashboardPage', /dashboard/i],
] as const) {
  test(`${path}: the files come while the access check is open, the page only after it`, async ({ app, page }) => {
    const files: string[] = [];
    const onTheWay = new Set<unknown>();
    let lastChange = Date.now();
    page.on('request', (request) => {
      const name = STAFF_FILE.exec(request.url())?.[1];
      if (name && !files.includes(name)) files.push(name);
      if (!request.url().startsWith(MOCK_API_ORIGIN)) { onTheWay.add(request); lastChange = Date.now(); }
    });
    for (const over of ['requestfinished', 'requestfailed'] as const) {
      page.on(over as 'requestfinished', (request) => { if (onTheWay.delete(request)) lastChange = Date.now(); });
    }
    let answer: () => void = () => undefined;
    const answered = new Promise<void>((resolve) => { answer = resolve; });
    let asked = 0;
    await page.route(`${MOCK_API_ORIGIN}/api/me`, async (route) => {
      if (route.request().method() === 'GET') { asked += 1; await answered; }
      await route.fallback();
    });

    await page.goto(path);
    await expect.poll(() => asked).toBe(1);
    await expect.poll(() => files.includes('Layout') && files.includes(file)).toBe(true);
    // Until here the files were only asked for; let them arrive. Not `networkidle`: the answer is held back.
    await expect.poll(() => onTheWay.size === 0 && Date.now() - lastChange > 500, { timeout: 30_000 }).toBe(true);
    // The files are here and the answer is not: the person sees the check, and no data was asked for.
    await expect(page.getByText(/Checking (?:access|session)…/)).toBeVisible();
    expect(await page.locator('h1').count()).toBe(0);
    expect(app.calls.filter((call) => call.url.startsWith('/api/') && call.url !== '/api/me')).toEqual([]);
    expect(files.filter((name) => name === 'AskHikuPage' || name === 'MissionControlPage')).toEqual([]);

    // A loading state that React shows for a file stays for 300 ms, so none may come between the answer and the page.
    await page.evaluate(() => {
      const seen: string[] = [];
      Object.assign(window, { loadingPanels: seen });
      new MutationObserver((changes) => {
        for (const change of changes) for (const node of change.addedNodes) {
          if (!(node instanceof HTMLElement) || document.querySelector('h1')) continue;
          for (const panel of [node, ...node.querySelectorAll('[role="status"]')]) {
            if (panel.getAttribute('role') === 'status' && /^(?:Checking|Loading…)/.test(panel.textContent ?? '')) seen.push(panel.textContent ?? '');
          }
        }
      }).observe(document.body, { childList: true, subtree: true });
    });
    answer();
    await expect(page.getByRole('heading', { level: 1, name: heading })).toBeVisible();
    expect(await page.evaluate(() => (window as unknown as { loadingPanels: string[] }).loadingPanels)).toEqual([]);
    await app.settle();
    expect(asked).toBe(1);
    // The two pages people move to most follow by themselves.
    await expect.poll(() => files.includes('CandidatesPage') && files.includes('RolesPage')).toBe(true);
    app.expectHealthy();
  });
}

bookTest('/book: none of the staff files', async ({ book, page }) => {
  const files: string[] = [];
  page.on('request', (request) => {
    const name = /\/src\/(?:pages|components)\/([\w-]+)\.tsx/.exec(request.url())?.[1];
    if (name) files.push(name);
  });
  await openBook(book);
  // Longer than the wait after which a staff page would warm the others (lib/first-page.ts).
  await page.waitForTimeout(3_500);
  expect(files).toContain('R1BookPage');
  expect(files.filter((name) => /^(?:Layout|DashboardPage|CandidatesPage|RolesPage|CandidateDetailPage)$/.test(name))).toEqual([]);
});
