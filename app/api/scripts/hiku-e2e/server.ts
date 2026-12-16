/**
 * Ask Hiku: a LOCAL-ONLY server for the web's end-to-end tests against the REAL Hiku routes (M047
 * "alive", owner: "Do an E2E ui test on this ... before you ship it").
 *
 * What it mounts: createApp with the real Hiku routers, the real engine, the real system prompt and tool
 * registry, on the in-memory store; a signed-in fake admin for any bearer token; the scripted driver
 * (never a model) whose steps and delays each test sets through /__e2e/*; the loopback route client on
 * a fake fetch with invented data; the test-only live tool for confirmation cards. No database, no
 * network, no secret: Supabase points at an `.invalid` host that can never resolve.
 *
 * It refuses to start in production, on Fly, or bound to anything but 127.0.0.1. Excluded from the API
 * build (tsconfig.build.json) like scripts/hiku-eval.
 *
 *   npx tsx scripts/hiku-e2e/server.ts --port 4917
 *
 * Control (127.0.0.1 only; JSON):
 *   POST /__e2e/reset   {env?}            a fresh store and runtime (env: extra HIKU_* settings)
 *   POST /__e2e/script  {steps: Step[]}   the next model steps, in order (see `Step`)
 *   POST /__e2e/card    {}                a chat whose newest message is a pending confirmation card
 *   POST /__e2e/fill    {conversationId, pairs}  earlier messages in a chat
 *   POST /__e2e/drop    {}                every open connection dropped (a network cut); the turn runs on
 *   POST /__e2e/restart {}                a server restart mid-turn: open sockets dropped, the running
 *                                         turn's lease lapses and the sweep ends it as `interrupted`
 *   GET  /__e2e/state                     steps run, steps left
 */
import http from 'node:http';
import type { Socket } from 'node:net';

if (process.env.NODE_ENV === 'production' || process.env.FLY_APP_NAME) {
  console.error('hiku-e2e server: refused (production or Fly).');
  process.exit(2);
}
process.env.NODE_ENV = 'test';
// Never resolvable (RFC 2606): a request the server should not make fails at DNS.
process.env.SUPABASE_URL = 'http://supabase.e2e.invalid';
process.env.SUPABASE_SERVICE_ROLE_KEY = ['e2e', 'not', 'a', 'key'].join('-');
delete process.env.HIKU_BRAIN_URL;
delete process.env.HIKU_BRAIN_SECRET;

const portArg = process.argv.indexOf('--port');
const PORT = portArg > 0 ? Number(process.argv[portArg + 1]) : 4917;
const HOST = '127.0.0.1';

const ADMIN_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const AT = String.fromCharCode(64);
const ROLE = '44444444-4444-4444-8444-444444444444';

/** One scripted model step. */
interface Step {
  /** How long the "model" takes before answering. */
  delayMs?: number;
  /** What it says (shown as Hiku's message). */
  say?: string;
  /** Read tools it calls (the engine runs them, so the page sees their labels). */
  tools?: Array<{ tool: string; args?: Record<string, unknown> }>;
  /** Propose the test live tool (a confirmation card). */
  card?: boolean;
  /** A driver failure instead of an answer (e.g. `login_expired`, `brain_unavailable`). */
  fail?: string;
  /** Never answer (until Stop or a restart). */
  hang?: boolean;
}

async function main() {
  const { createApp } = await import('../../src/app.js');
  const { MemoryRateLimitStore, setRateLimitStore } = await import('../../src/lib/rate-limit.js');
  const { setAuditSink } = await import('../../src/lib/audit.js');
  const { MemoryHikuChatStore } = await import('../../src/lib/hiku/chat-store.js');
  const { MemoryHikuStore } = await import('../../src/lib/hiku/memory-store.js');
  const { MemoryHikuSetupStore } = await import('../../src/lib/hiku/setup-store.js');
  const { MemoryHikuReportStore } = await import('../../src/lib/hiku/report-store.js');
  const { createHikuRuntime } = await import('../../src/lib/hiku/runtime.js');
  const { ScriptedDriver, scriptedFailure } = await import('../../src/lib/hiku/scripted-driver.js');
  const { TestScanner } = await import('../../src/lib/malware-scanner.js');
  const { enableMappingTool, newToolState, MAPPING_ID } = await import('../../src/lib/hiku/__tests__/helpers.js');
  type Driver = import('../../src/lib/hiku/driver.js').HikuModelDriver;
  type StepInput = import('../../src/lib/hiku/driver.js').HikuStepInput;
  type StepResult = import('../../src/lib/hiku/driver.js').HikuStepResult;
  type Outcome = import('../../src/lib/hiku/scripted-driver.js').ScriptedOutcome;
  type Runtime = NonNullable<ReturnType<typeof createHikuRuntime>>;

  setRateLimitStore(new MemoryRateLimitStore());
  setAuditSink(async () => undefined);

  const reply = (say: string, toolCalls: Array<{ tool: string; args: Record<string, unknown> }> = []) =>
    `${say}\n\n\`\`\`hiku-actions\n${JSON.stringify({ ask: [], tool_calls: toolCalls, end_turn: toolCalls.length === 0 })}\n\`\`\`\n`;

  function outcomeOf(step: Step): Outcome {
    let base: Outcome;
    if (step.hang) base = { hang: true };
    else if (step.fail) base = scriptedFailure(step.fail as Parameters<typeof scriptedFailure>[0], 'e2e');
    else {
      const calls = [
        ...(step.tools ?? []).map((t) => ({ tool: t.tool, args: t.args ?? {} })),
        ...(step.card ? [{ tool: 'test.enable_mapping', args: { mapping_id: MAPPING_ID } }] : []),
      ];
      base = reply(step.say ?? 'Done.', calls);
    }
    return step.delayMs ? { delayMs: step.delayMs, then: base } : base;
  }

  /** The scripted driver with a queue the tests fill; an empty queue answers "Done." after 300 ms. */
  class E2eDriver implements Driver {
    readonly name = 'scripted';
    queue: Step[] = [];
    ran = 0;
    async step(input: StepInput): Promise<StepResult> {
      this.ran += 1;
      const next = this.queue.shift() ?? { delayMs: 300, say: 'Done.' };
      return new ScriptedDriver([outcomeOf(next)]).step(input);
    }
  }

  /** Invented data for the read tools (the same shapes the API's own route tests use). */
  const fakeFetch = (async (url: string | URL | Request) => {
    const u = new URL(String(url instanceof Request ? url.url : url));
    if (u.pathname === '/api/roles') {
      return Response.json([{ id: ROLE, title: 'Sales advisor', agent_name: 'Christy', bot_type: 'cold', screening_template: [{ id: 'q1', question: 'Why?' }], ashby_mapping_statuses: ['enabled'], owner_email: `owner${AT}example.com` }]);
    }
    if (u.pathname === '/api/phone/health') return Response.json({ ok: true, enabled: false, status: 'disabled', reasons: ['phone_screening_disabled'], admission: null });
    if (u.pathname === '/api/phone/halt-state') return Response.json({ ok: true, enabled: false, admission: null });
    return Response.json({ error: 'Not found' }, { status: 404 });
  }) as unknown as typeof fetch;

  const getUser = async () => ({
    data: { user: { id: ADMIN_ID, email: `dana.admin${AT}example.com`, app_metadata: { app_role: 'admin', org_id: null, active: true } } },
    error: null,
  });

  let offsetMs = 0;
  const clock = () => Date.now() + offsetMs;

  interface World {
    rt: Runtime;
    mem: InstanceType<typeof MemoryHikuStore>;
    driver: E2eDriver;
    handler: http.RequestListener;
  }

  function build(extraEnv: Record<string, string> = {}): World {
    const mem = new MemoryHikuStore(clock);
    const driver = new E2eDriver();
    const state = newToolState();
    const rt = createHikuRuntime({
      env: {
        HIKU_ENABLED: 'true',
        HIKU_PILOT_USER_IDS: ADMIN_ID,
        HIKU_ASHBY_GO_LIVE_ENABLED: 'true',
        HIKU_READS_ENABLED: 'true',
        HIKU_TURN_LEASE_SECONDS: '30',
        HIKU_TURN_LEASE_RENEW_MS: '5000',
        HIKU_PENDING_ACTION_TTL_SECONDS: '600',
        ...extraEnv,
      },
      makeStore: () => mem,
      makeChatStore: () => new MemoryHikuChatStore(mem),
      makeDriver: () => driver,
      makeSetupStore: () => new MemoryHikuSetupStore(mem),
      makeReportStore: () => new MemoryHikuReportStore(mem),
      scanner: new TestScanner(),
      parseAttachment: async (buffer) => {
        const text = buffer.toString('utf8');
        return { text, totalLength: text.length };
      },
      fetchImpl: fakeFetch,
      port: 1,
      machineId: 'e2e-machine',
      clock,
      engineTiming: { renewEveryMs: 1_000, claimRetryMs: 10, cancelPollMs: 50 },
      log: () => undefined,
      extraTools: () => [enableMappingTool(state)],
    });
    if (!rt) throw new Error('hiku runtime not built');
    const app = createApp({ authDeps: { getUser }, hiku: rt, nodeEnv: 'test', webOrigin: 'http://api.e2e.invalid', auditSinkOverride: async () => undefined });
    return { rt, mem, driver, handler: app as unknown as http.RequestListener };
  }

  let world = build();
  const sockets = new Set<Socket>();

  const readJson = (req: http.IncomingMessage): Promise<Record<string, unknown>> =>
    new Promise((resolve) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        try {
          resolve(body ? (JSON.parse(body) as Record<string, unknown>) : {});
        } catch {
          resolve({});
        }
      });
    });
  const send = (res: http.ServerResponse, status: number, json: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(json));
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', `http://${HOST}`);
    if (!url.pathname.startsWith('/__e2e/')) return world.handler(req, res);
    if (url.pathname === '/__e2e/reset' && req.method === 'POST') {
      const body = await readJson(req);
      await world.rt.stop();
      offsetMs = 0;
      world = build((body.env as Record<string, string>) ?? {});
      return send(res, 200, { ok: true });
    }
    if (url.pathname === '/__e2e/script' && req.method === 'POST') {
      const body = await readJson(req);
      world.driver.queue.push(...((body.steps as Step[]) ?? []));
      return send(res, 200, { ok: true, left: world.driver.queue.length });
    }
    if (url.pathname === '/__e2e/restart' && req.method === 'POST') {
      // What a restart does to the browser: every open connection (the held poll) drops.
      for (const s of sockets) if (s !== req.socket) s.destroy();
      // The machine is gone: its leases lapse, and the next machine's sweep ends the turn as interrupted.
      offsetMs += 10 * 60_000;
      await world.rt.sweepOnce();
      return send(res, 200, { ok: true });
    }
    if (url.pathname === '/__e2e/fill' && req.method === 'POST') {
      // Earlier messages in a chat (a long chat without sending through the rate limit).
      const body = await readJson(req);
      const id = String(body.conversationId ?? '');
      const pairs = Number(body.pairs ?? 0);
      for (let i = 1; i <= pairs; i += 1) {
        await world.mem.appendMessage({ conversationId: id, author: 'user', kind: 'text', body: `Earlier question ${i}`, turnId: null });
        await world.mem.appendMessage({ conversationId: id, author: 'hiku', kind: 'text', body: `Earlier answer ${i}.`, turnId: null });
      }
      return send(res, 200, { ok: true });
    }
    if (url.pathname === '/__e2e/drop' && req.method === 'POST') {
      // A network cut: open connections drop; the turn runs on.
      for (const s of sockets) if (s !== req.socket) s.destroy();
      return send(res, 200, { ok: true });
    }
    if (url.pathname === '/__e2e/state' && req.method === 'GET') {
      return send(res, 200, { ran: world.driver.ran, left: world.driver.queue.length });
    }
    return send(res, 404, { error: 'unknown control' });
  });
  server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  server.listen(PORT, HOST, () => {
    console.log(`hiku-e2e server on http://${HOST}:${PORT}`);
  });
}

void main().catch((error) => {
  console.error('hiku-e2e server failed to start:', error instanceof Error ? error.message : 'unknown');
  process.exit(1);
});
