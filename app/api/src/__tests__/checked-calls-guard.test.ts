/**
 * supabase-js answers a failed call with `{ data: null, error }` and does not throw. A caller that never looks at
 * `error` reads a failure as "there is none" or "saved". In the files below every call's error is looked at, or the
 * call goes through lib/db-checked.ts; this test reads the source and refuses a new one that does neither.
 *
 * To fix a finding: `mustRead` / `mustWrite` when the answer decides something, `tryWrite` for a side write, or take
 * `error` and use it. A place where a failure is really harmless goes into ALLOWED, with the reason.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const SRC = path.resolve(import.meta.dirname, '..');
const FILES = [
  'lib/dsar.ts', 'lib/queue/pg-adapter.ts', 'lib/reconciliation.ts', 'lib/recording-egress.ts', 'lib/retention.ts', 'lib/room-provisioning.ts',
  'routes/appeals.ts', 'routes/ashby-review.ts', 'routes/candidate-consent.ts', 'routes/candidates.ts', 'routes/consent.ts', 'routes/dsar.ts',
  'routes/export.ts', 'routes/invites.ts', 'routes/livekit.ts', 'routes/notes.ts', 'routes/r1-hr.ts', 'routes/r1.ts', 'routes/resumes.ts',
  'routes/roles.ts', 'routes/screening.ts', 'services/assessment.ts', 'services/r1-assessment.ts',
];

/** `<file> <kind> <table>` -> how many, and why a failure there is harmless (or where its error is looked at). */
const ALLOWED: Record<string, { sites: number; why: string }> = {
  'lib/retention.ts read retention_policies': { sites: 2, why: 'the default policy stands in for one that cannot be read, and a second insert meets the unique key' },
  'lib/retention.ts read call_sessions': { sites: 1, why: 'revokeRecording: the recording is revoked either way, only the winner\'s time stamp is missing' },
  'lib/retention.ts read recording_integrity_events': { sites: 1, why: 'revokeRecording: writing the event again meets its unique index, which counts as present' },
  'routes/candidate-consent.ts read call_sessions': { sites: 1, why: 'the role title on the consent page is an extra; without it the page shows no title' },
  'routes/candidate-consent.ts read roles': { sites: 1, why: 'the same title' },
  'routes/candidates.ts read transcript_turns': { sites: 2, why: 'both errors are looked at, after the answers of all calls are in' },
};

interface Finding { key: string; line: number }
const WRITES = new Set(['insert', 'update', 'upsert', 'delete', 'remove', 'upload']);

function unwrap(node: ts.Expression): ts.Expression {
  let n = node;
  while (ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isNonNullExpression(n) || ts.isSatisfiesExpression(n)) n = n.expression;
  return n;
}

/** Every database call in `text` whose error nobody looks at. */
function uncheckedCalls(text: string): Finding[] {
  const file = ts.createSourceFile('x.ts', text, ts.ScriptTarget.Latest, true);
  const found: Finding[] = [];
  const builders = new Map<string, string>(); // `let q = supabase.from('x')…`, awaited later

  /** `read candidates` when the expression is a chain that ends in a client's from() or rpc(); else null. */
  const callOf = (expression: ts.Expression): string | null => {
    let kind = 'read';
    let node = unwrap(expression);
    for (;;) {
      if (ts.isCallExpression(node)) {
        const callee = unwrap(node.expression);
        if (!ts.isPropertyAccessExpression(callee)) return null;
        const method = callee.name.text;
        if (WRITES.has(method)) kind = method;
        const owner = unwrap(callee.expression);
        if ((method === 'from' || method === 'rpc') && node.arguments.length > 0 && !/^(Array|Buffer|Readable)$/.test(owner.getText())) {
          const target = node.arguments[0]!;
          return `${method === 'rpc' ? 'rpc' : kind} ${ts.isStringLiteralLike(target) ? target.text : target.getText()}`;
        }
        node = owner;
      } else if (ts.isPropertyAccessExpression(node)) node = unwrap(node.expression);
      else if (ts.isIdentifier(node) && builders.has(node.text)) return builders.get(node.text)!;
      else return null;
    }
  };

  const enclosing = (node: ts.Node): ts.Node => {
    let n: ts.Node = node.parent;
    while (!ts.isFunctionLike(n) && !ts.isSourceFile(n)) n = n.parent;
    return n;
  };
  /** Is this name read in the function, other than where it is declared and other than by `void name`? */
  const isRead = (name: ts.Identifier): boolean => {
    let read = false;
    const walk = (n: ts.Node): void => {
      if (ts.isIdentifier(n) && n !== name && n.text === name.text && !ts.isVoidExpression(n.parent)
        && !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n) && !(ts.isPropertyAssignment(n.parent) && n.parent.name === n)
        && !ts.isBindingElement(n.parent)) read = true;
      ts.forEachChild(n, walk);
    };
    walk(enclosing(name));
    return read;
  };
  const bindingLooks = (name: ts.BindingName): boolean => {
    if (ts.isIdentifier(name)) {
      const text = enclosing(name).getText();
      return new RegExp(`\\b${name.text}\\??\\.error\\b|\\berror\\b[^=;]*\\} = ${name.text}\\b`).test(text);
    }
    if (ts.isArrayBindingPattern(name)) return false;
    const error = name.elements.find((e) => (e.propertyName ?? e.name).getText() === 'error');
    return error !== undefined && ts.isIdentifier(error.name) && isRead(error.name);
  };
  /** Does whoever receives the answer look at its error? Passing the answer on counts: the receiver is read in its own place. */
  const looked = (awaited: ts.Node): boolean => {
    let node = awaited;
    let parent = node.parent;
    while (ts.isParenthesizedExpression(parent) || ts.isAsExpression(parent) || ts.isNonNullExpression(parent) || ts.isConditionalExpression(parent)) {
      node = parent;
      parent = parent.parent;
    }
    if (ts.isExpressionStatement(parent) || ts.isVoidExpression(parent)) return false;
    if (ts.isVariableDeclaration(parent)) return bindingLooks(parent.name);
    if (ts.isPropertyAccessExpression(parent)) return parent.name.text === 'error';
    if (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken) return /\berror\b/.test(enclosing(parent).getText());
    return true;
  };
  const report = (node: ts.Node, key: string) => found.push({ key, line: file.getLineAndCharacterOfPosition(node.getStart()).line + 1 });

  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const call = callOf(node.initializer);
      if (call) builders.set(node.name.text, call);
    }
    if (ts.isAwaitExpression(node)) {
      const call = callOf(node.expression);
      if (call && !looked(node)) report(node, call);
      const all = unwrap(node.expression);
      if (ts.isCallExpression(all) && all.expression.getText() === 'Promise.all' && all.arguments[0] && ts.isArrayLiteralExpression(all.arguments[0])) {
        const names = ts.isVariableDeclaration(node.parent) && ts.isArrayBindingPattern(node.parent.name) ? node.parent.name.elements : null;
        all.arguments[0].elements.forEach((element, i) => {
          const one = callOf(element);
          const name = names?.[i];
          if (one && !(name && ts.isBindingElement(name) && bindingLooks(name.name))) report(element, one);
        });
      }
    } else if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'then') {
      const call = callOf(node.expression.expression);
      if (call && !/\berror\b/.test(node.arguments[0]?.getText() ?? '')) report(node, call);
    } else if (ts.isExpressionStatement(node)) {
      const call = callOf(ts.isVoidExpression(node.expression) ? node.expression.expression : node.expression);
      if (call && !/\.then\(/.test(node.getText())) report(node, call); // never sent: a builder sends only when awaited
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

describe('database calls whose failure nobody would notice', () => {
  it.each(FILES)('%s', (name) => {
    const counted = new Map<string, number[]>();
    for (const { key, line } of uncheckedCalls(readFileSync(path.join(SRC, name), 'utf8'))) {
      const full = `${name} ${key}`;
      counted.set(full, [...(counted.get(full) ?? []), line]);
    }
    const tooMany = [...counted].filter(([key, at]) => at.length > (ALLOWED[key]?.sites ?? 0)).map(([key, at]) => `${key} (line ${at.join(', ')})`);
    expect(tooMany, 'see the header of this file for how to fix one').toEqual([]);
    const stale = Object.entries(ALLOWED).filter(([key, { sites }]) => key.startsWith(`${name} `) && (counted.get(key)?.length ?? 0) !== sites).map(([key]) => key);
    expect(stale, 'repaired or moved: change its entry in ALLOWED').toEqual([]);
  });

  it.each([
    ['only data', "async function f() { const { data } = await supabase.from('t').select('*').single(); return data; }", 'read t'],
    ['nothing', "async function f() { await db.from('t').insert({ a: 1 }); }", 'insert t'],
    ['taken and not used', "async function f() { const { error: e } = await db.from('t').update({}).eq('a', 1); void e; }", 'update t'],
    ['a function', "async function f() { await db.rpc('go', {}); }", 'rpc go'],
    ['a stored file', "async function f() { await supabase.storage.from(BUCKET).remove(['k']); }", 'remove BUCKET'],
    ['swallowed', "function f() { db.from('t').insert({}).then(() => {}, () => {}); }", 'insert t'],
    ['a query built first', "async function f() { let q = db.from('t').select('*'); q = q.eq('a', 1); const { data } = await q; return data; }", 'read t'],
    ['side by side', "async function f() { const [a, b] = await Promise.all([db.from('t').select('*'), db.from('u').select('*')]); if (a.error) throw a.error; return b.data; }", 'read u'],
    ['the whole answer, error unread', "async function f() { const r = await db.from('t').select('*'); return r.data; }", 'read t'],
    ['through this.supabase', "class A { async f() { const { data } = await this.supabase.from('t').select('*'); return data; } }", 'read t'],
  ])('refuses: %s', (_what, code, key) => {
    expect(uncheckedCalls(code).map((f) => f.key)).toEqual([key]);
  });

  it.each([
    ['the helpers', "async function f() { const a = await mustRead('n', db.from('t').select('*')); await tryWrite('n', db.from('t').insert(a)); void tryWrite('n', db.rpc('go')); }"],
    ['error used', "async function f() { const { data, error } = await db.from('t').select('*'); if (error) throw error; return data; }"],
    ['error under another name', "async function f() { const { error: e } = await db.from('t').insert({}); if (e) throw e; }"],
    ['the whole answer', "async function f() { const r = await db.from('t').select('*'); if (r.error) throw r.error; return r.data; }"],
    ['side by side', "async function f() { const [a, { error }] = await Promise.all([db.from('t').select('*'), db.from('u').select('*')]); if (a.error || error) throw error; }"],
    ['assigned later', "async function f() { let data, error; ({ data, error } = await db.from('t').select('*')); if (error) throw error; return data; }"],
    ['handed on', "async function f() { return rowsOf(await db.from('t').select('*')); }"],
    ['not a database', "async function f() { await Promise.all(Array.from([1], g)); Buffer.from('a'); }"],
  ])('accepts: %s', (_what, code) => {
    expect(uncheckedCalls(code)).toEqual([]);
  });
});
