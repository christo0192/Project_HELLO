/** One signed-in browser per role, and a record of everything it asked the API. */
import { mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test as base, expect } from '@playwright/test';
import type { Browser, BrowserContext, Page, WebSocketRoute } from '@playwright/test';
import type { Role } from './expectations';
import { PORTS, WORK, origin } from './stack/where.mjs';

export const API = origin(PORTS.api);
const STORAGE = `${origin(PORTS.gateway)}/storage/`;
const SHOTS = path.resolve(process.env.ROLE_SUITE_SHOTS ?? path.join(import.meta.dirname, '.artifacts/shots'));

export interface Call { method: string; path: string; status: number }

/** Answers Realtime's joins and never pushes anything: the stack has no Realtime server. */
function quietRealtime(ws: WebSocketRoute): void {
  ws.onMessage((raw) => {
    const [joinRef, ref, topic, event, payload] = JSON.parse(String(raw)) as [string, string, string, string, { config?: { postgres_changes?: object[] } } | undefined];
    const reply = (response: object) => ws.send(JSON.stringify([joinRef, ref, topic, 'phx_reply', { status: 'ok', response }]));
    if (event === 'heartbeat' || event === 'phx_leave') reply({});
    if (event === 'phx_join') reply({ postgres_changes: (payload?.config?.postgres_changes ?? []).map((change, i) => ({ ...change, id: 7000 + i })) });
  });
}

/** Somebody signed in, as the browser is after Google sent them back. */
export class Person {
  readonly calls: Call[] = [];
  readonly crashes: string[] = [];
  private open = 0;
  private lastChange = Date.now();

  private constructor(readonly role: Role, readonly context: BrowserContext, readonly page: Page) {
    const mine = (url: string) => url.startsWith(`${API}/api/`) || url.startsWith(STORAGE);
    const step = (by: number) => { this.open += by; this.lastChange = Date.now(); };
    page.on('request', (request) => { if (mine(request.url())) step(1); });
    page.on('requestfailed', (request) => { if (mine(request.url())) step(-1); });
    page.on('requestfinished', (request) => { if (mine(request.url())) step(-1); });
    page.on('response', (response) => {
      const request = response.request();
      if (!mine(response.url()) || request.method() === 'OPTIONS') return;
      const { pathname } = new URL(response.url());
      this.calls.push({ method: request.method(), path: pathname, status: response.status() });
    });
    page.on('pageerror', (error) => this.crashes.push(error.message));
  }

  static async signIn(browser: Browser, role: Role): Promise<Person> {
    const { sessions } = JSON.parse(readFileSync(path.join(WORK, 'run.json'), 'utf8')) as { sessions: Record<Role, object> };
    const context = await browser.newContext();
    // This machine only.
    await context.route((url) => url.hostname !== '127.0.0.1', (route) => route.abort('blockedbyclient'));
    await context.routeWebSocket(/\/realtime\/v1\/websocket/, quietRealtime);
    await context.addInitScript(([key, value]) => window.localStorage.setItem(key, value), ['sb-127-auth-token', JSON.stringify(sessions[role])] as const);
    return new Person(role, context, await context.newPage());
  }

  /** Opens an address and waits until the page has stopped asking the API for things. */
  async goto(address: string): Promise<void> {
    this.calls.length = 0;
    await this.page.goto(address);
    await expect(this.page.locator('main')).toBeVisible();
    await this.settled();
  }

  /** Nothing asked and nothing on its way for a second: from here on, what is not there is not coming. */
  async settled(): Promise<void> {
    await expect.poll(() => this.open <= 0 && Date.now() - this.lastChange > 1_000, { timeout: 45_000, message: 'the page keeps asking the API' }).toBe(true);
    await expect(this.page.getByText(/^Loading\b.*…$/)).toHaveCount(0);
  }

  /** What the page asked for and was refused. */
  refused(): string[] {
    return this.calls.filter((call) => call.status >= 400).map((call) => `${call.status} ${call.method} ${call.path}`);
  }

  async shot(name: string): Promise<void> {
    const folder = path.join(SHOTS, this.role);
    mkdirSync(folder, { recursive: true });
    await this.page.screenshot({ path: path.join(folder, `${name}.png`), fullPage: true });
  }

  /** A call made by the page itself with the token it holds, as anyone could from the browser's console. */
  async ask(method: string, address: string, body?: object): Promise<{ status: number; body: unknown }> {
    return this.page.evaluate(async ([verb, url, sent]) => {
      const { access_token } = JSON.parse(window.localStorage.getItem('sb-127-auth-token') ?? '{}') as { access_token: string };
      const response = await fetch(url, {
        method: verb,
        headers: { authorization: `Bearer ${access_token}`, ...(sent ? { 'content-type': 'application/json' } : {}) },
        body: sent ? JSON.stringify(sent) : undefined,
      });
      const text = await response.text();
      try { return { status: response.status, body: JSON.parse(text) as unknown }; } catch { return { status: response.status, body: text }; }
    }, [method, `${API}${address}`, body] as const);
  }
}

export const test = base.extend<{ signIn: (role: Role) => Promise<Person> }>({
  signIn: async ({ browser }, provide) => {
    const people: Person[] = [];
    await provide(async (role) => {
      const person = await Person.signIn(browser, role);
      people.push(person);
      return person;
    });
    for (const person of people) {
      await person.context.close();
      expect.soft(person.crashes, `${person.role}: errors the page did not catch`).toEqual([]);
    }
  },
});
export { expect };
