/**
 * A stand-in for the supabase client where every call can be told to fail. Any chain of filters is accepted; what
 * is recorded is the table, the kind of call and what was sent, which is all the "what happens when the database
 * answers with an error" tests ask about.
 *
 *   db.on('read roles', { title: 'x' });           // one answer for every such call
 *   db.on('update call_sessions', FAIL, null);     // one after the other; the last one repeats
 *   db.on('rpc my_function', (call) => ...);
 */
export interface DbCall { op: string; target: string; payload?: unknown; filters: Array<[string, unknown[]]>; single: boolean }
type Answer = unknown | ((call: DbCall) => unknown);

/** What supabase-js gives back for a call the database refused. */
export const FAIL = Object.freeze({ data: null, error: Object.freeze({ code: '57014', message: 'made-up failure' }) });
const isFull = (a: unknown): a is { data: unknown; error: unknown } => typeof a === 'object' && a !== null && 'error' in a && 'data' in a;

export function answeringDb() {
  const answers = new Map<string, Answer[]>();
  const calls: DbCall[] = [];
  const reply = (call: DbCall): { data: unknown; error: unknown } => {
    calls.push(call);
    const list = answers.get(`${call.op} ${call.target}`);
    let a: unknown = list ? (list.length > 1 ? list.shift() : list[0]) : undefined;
    if (typeof a === 'function') a = (a as (c: DbCall) => unknown)(call);
    if (isFull(a)) return a;
    return { data: a ?? (call.single || call.op !== 'read' ? null : []), error: null };
  };
  const chain = (call: DbCall): unknown => {
    let sent: Promise<unknown> | null = null;
    const proxy: unknown = new Proxy({}, {
      get: (_t, key: string | symbol) => {
        if (key === 'then') return (ok: (v: unknown) => unknown, no: (e: unknown) => unknown) => (sent ??= Promise.resolve().then(() => reply(call))).then(ok, no);
        if (typeof key === 'symbol') return undefined;
        return (...args: unknown[]) => {
          if (key === 'insert' || key === 'update' || key === 'upsert' || key === 'delete') { call.op = key; call.payload = args[0]; }
          else if (key === 'single' || key === 'maybeSingle') call.single = true;
          else if (key !== 'select') call.filters.push([key, args]);
          return proxy;
        };
      },
    });
    return proxy;
  };
  const start = (op: string, target: string, payload?: unknown) => chain({ op, target, payload, filters: [], single: false });
  return {
    calls,
    on(key: string, ...a: Answer[]) { answers.set(key, a); },
    of: (op: string, target: string) => calls.filter((c) => c.op === op && c.target === target),
    reset() { answers.clear(); calls.length = 0; },
    client: {
      from: (table: string) => start('read', table),
      rpc: (name: string, args?: unknown) => start('rpc', name, args),
      storage: {
        from: (bucket: string) => new Proxy({}, {
          get: (_t, key: string) => (...args: unknown[]) => Promise.resolve().then(() => reply({ op: key, target: bucket, payload: args, filters: [], single: true })),
        }),
      },
    },
  };
}
