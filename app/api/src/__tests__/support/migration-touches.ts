/**
 * Which later migrations really touch a table, view or function that a guard test protects?
 *
 * Several migration tests pin one old migration and must turn red when a LATER migration changes
 * what it declared. They used to hold a list of every later file name, so each new migration had to
 * be added by hand even when it had nothing to do with the guarded objects. They now ask this file.
 *
 * It reads SQL as text (no Postgres here) and it is written to fail closed:
 *   - comments go (line and nested block), text inside strings and dollar quotes is still read, and
 *     case, quoted identifiers, spacing and the schema prefix do not matter;
 *   - naming a protected TABLE or VIEW is harmless only in a form known to be a read (from, join,
 *     a column or a type of it). Every other form counts, also one nobody thought of;
 *   - naming a protected FUNCTION is harmless only as a call. Every statement about it counts;
 *   - an index of a protected table counts as the table;
 *   - SQL built at run time counts when a protected name stands in one of its strings, and also when
 *     its target cannot be read from the text ("dynamic SQL"). The same goes for a call to a function
 *     that itself runs DDL, for statements about the whole schema, and for a drop with CASCADE.
 *
 * A migration that does touch a protected object is not forbidden: it gets one entry in that guard's
 * REVIEWED map, next to the reason why the guard's claims still hold. A migration that touches none
 * of them needs no entry anywhere.
 *
 * Limits: a protected name that is itself glued together from pieces ('ashby_' || 'progress_runs')
 * is seen only as "dynamic SQL", never by name; a statement that runs one readable string and one
 * unreadable variable shows only the first; and a change made outside the migrations is not seen at
 * all (scripts/verify-prod-function-drift.sh reads the live functions).
 *
 * Not a `.test.ts` file, so vitest does not collect it as a suite.
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const MIGRATIONS_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../../supabase/migrations',
);

const SCHEMA = 'screening_v2';

/** What a guard protects. Names are bare, all in schema screening_v2. */
export interface ProtectedObjects {
  /** Tables and views: any statement about them and any write to their rows counts. */
  relations?: readonly string[];
  /** Tables whose rows many functions write: what a function writes later does not count, all else does. */
  shapes?: readonly string[];
  functions?: readonly string[];
  /**
   * `table.name`: constraints, triggers and indexes of tables that are shared with other work. Any
   * statement that names it counts, and so does one that renames, moves or drops its table.
   */
  names?: readonly string[];
  /** `table.column` of tables that are shared with other work: any statement about the column counts. */
  columns?: readonly string[];
}

// ── Reading SQL ─────────────────────────────────────────────────────────

interface Statement {
  /** Lower case, no comments, one space between words; each string literal is `'<index>'`. */
  code: string;
  literals: string[];
}

const DOLLAR_TAG = /\$(?:[A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*)?\$/y;

/** Skips a (nested) block comment that starts at `at`; returns the index after it. */
function skipBlockComment(sql: string, at: number): number {
  let depth = 0;
  let i = at;
  while (i < sql.length) {
    if (sql.startsWith('/*', i)) { depth += 1; i += 2; }
    else if (sql.startsWith('*/', i)) { depth -= 1; i += 2; if (depth === 0) return i; }
    else i += 1;
  }
  throw new Error('unterminated block comment');
}

/**
 * End (exclusive) and text of the quoted run that starts at `at`; `''` is one quote. In an E'' string a
 * written line break or tab is a space, and a letter written as a code cannot be compared: it is marked.
 */
function readQuoted(sql: string, at: number, quote: string, backslash: boolean): { end: number; text: string } {
  let text = '';
  let i = at + 1;
  while (i < sql.length) {
    if (backslash && sql[i] === '\\') {
      const next = sql[i + 1] ?? '';
      text += /[nrtbf]/.test(next) ? ' ' : /[xuU0-7]/.test(next) ? ' escaped_identifier ' : next;
      i += 2;
    }
    else if (sql[i] !== quote) { text += sql[i]; i += 1; }
    else if (sql[i + 1] === quote) { text += quote; i += 2; }
    else return { end: i + 1, text };
  }
  throw new Error(`unterminated ${quote}`);
}

const statementCache = new Map<string, readonly Statement[]>();
/** The top-level statements of `sql`, each text read once. */
export function readStatements(sql: string): readonly Statement[] {
  let statements = statementCache.get(sql);
  if (!statements) statementCache.set(sql, (statements = parseStatements(sql)));
  return statements;
}

/** A dollar-quoted body stays inside its statement, read as code. */
function parseStatements(sql: string): Statement[] {
  const statements: Statement[] = [];
  let code = '';
  let literals: string[] = [];
  const literal = (text: string) => { code += ` '${literals.length}' `; literals.push(text.toLowerCase()); };
  const finish = () => {
    const squashed = code.replace(/\s+/g, ' ').replace(/ ?\. ?/g, '.').trim();
    if (squashed !== '') statements.push({ code: squashed, literals });
    code = '';
    literals = [];
  };

  const read = (text: string, nested: boolean): void => {
    let i = 0;
    while (i < text.length) {
      const c = text[i];
      if (c === '-' && text[i + 1] === '-') {
        const eol = text.indexOf('\n', i);
        i = eol === -1 ? text.length : eol;
      } else if (c === '/' && text[i + 1] === '*') {
        code += ' ';
        i = skipBlockComment(text, i);
      } else if (c === "'") {
        const escaped = /(?:^|[^\w$])e$/i.test(text.slice(Math.max(0, i - 2), i));
        const run = readQuoted(text, i, "'", escaped);
        if (escaped) code = code.slice(0, -1);
        literal(run.text);
        i = run.end;
      } else if (c === '"') {
        const run = readQuoted(text, i, '"', false);
        // U&"..." spells a name with escapes: it cannot be compared, so it is reported.
        code += /u&$/i.test(text.slice(Math.max(0, i - 2), i)) ? ' escaped_identifier ' : run.text.toLowerCase();
        i = run.end;
      } else if (c === '$' && !/[\w$]/.test(text[i - 1] ?? ' ')) {
        DOLLAR_TAG.lastIndex = i;
        const tag = DOLLAR_TAG.exec(text)?.[0];
        if (!tag) { code += c; i += 1; continue; }
        const close = text.indexOf(tag, i + tag.length);
        if (close === -1) throw new Error(`unterminated ${tag}`);
        const body = text.slice(i + tag.length, close);
        const before = { code, count: literals.length };
        try {
          code += ' ; ';
          read(body, true);
          code += ' ; ';
        } catch {
          // Plain text in dollar quotes ("don't"): keep it as a string, it is read as one.
          code = before.code;
          literals.length = before.count;
          literal(body);
        }
        i = close + tag.length;
      } else if (c === ';' && !nested) {
        finish();
        i += 1;
      } else {
        code += c.toLowerCase();
        i += 1;
      }
    }
  };
  read(sql, false);
  finish();
  return statements;
}

// ── Classifying one mention ─────────────────────────────────────────────

const DDL_HEAD =
  /^(create|alter|drop|grant|revoke|comment|truncate|security|lock|copy|reindex|cluster|refresh|import)\b/;
const ABOUT_FUNCTION =
  /^(?:create(?: or replace)?|alter|drop|comment on|(?:grant|revoke)\b.*? on|security label.*? on) (?:function|procedure|routine|aggregate)s?\b/;
const ROW_WRITES = new Set(['insert into', 'update', 'delete from', 'merge into']);

/** `create or replace function` -> `create function`, `revoke all on` -> `revoke`. */
function headLabel(segment: string): string {
  if (/^(grant|revoke|truncate|lock|copy|reindex|cluster)\b/.test(segment)) return /^\w+/.exec(segment)![0];
  const words = segment
    .replace(/^create( or replace)?( unique| temp| temporary| unlogged| constraint| recursive)*/, 'create')
    .replace(/^refresh materialized/, 'refresh');
  return /^comment on \w+|^\w+ (?:materialized )?\w+/.exec(words)?.[0] ?? words.slice(0, 20);
}

/** Every mention of `name`, bare or in screening_v2, with the text around it. */
function mentions(segment: string, name: string): { before: string; after: string }[] {
  if (!segment.includes(name)) return [];
  const re = new RegExp(`(?<![\\w$.])(?:(?:\\w+\\.)?${SCHEMA}\\.)?${name}(?![\\w$])`, 'g');
  return [...segment.matchAll(re)].map((m) => ({
    before: segment.slice(0, m.index),
    after: segment.slice(m.index + m[0].length),
  }));
}

/** How a mention of a table or view is used, or null for a read. `strict`: only a form that is surely a change. */
function relationUse(segment: string, before: string, after: string, strict: boolean): string | null {
  const write = /\b(insert into|update|delete from|merge into)(?: only)? $/.exec(before);
  if (write && !/\bfor (?:no key )?update $/.test(before)) return write[1];
  if (/\breferences $/.test(before)) return 'references';
  // Read next to another table: `from a, t` and `delete from a using t`.
  if (!DDL_HEAD.test(segment) && /\b(?:from|using)\b.*, \(* ?$|\busing(?: only)? \(* ?$/.test(before)) return null;
  if (/\b(?:from|join)(?: only| lateral)* \(* ?$/.test(before) && !/^copy\b/.test(segment)) return null;
  const head = DDL_HEAD.test(segment);
  // A column or a type of it: `t.id`, `t%rowtype`. In DDL only a comment names a column this way.
  if (!head && /^(?:\.\w|%(?:row)?type\b)/.test(after)) return null;
  if (/\bfor (?:(?:no key )?update|(?:key )?share) of(?: \w+ ?,)* $/.test(before)) return null;
  if (head) {
    // A statement about a function names its argument and result types: not a change of the table.
    return ABOUT_FUNCTION.test(segment) ? null : headLabel(segment);
  }
  return strict ? null : 'other use';
}

/** How a mention of a function is used, or null for a call. */
function functionUse(segment: string, before: string): string | null {
  if (!/^(create|alter|drop|grant|revoke|comment|security)\b/.test(segment)) return null;
  // `create function f(`, and every name of `drop function f(), g()` or `grant execute on function f(), g()`.
  const about = ABOUT_FUNCTION.exec(segment);
  if (!about) return null;
  if (/^create/.test(segment) && before.slice(about[0].length).trim() !== '') return null;
  return headLabel(segment);
}

// ── SQL that is built or reached indirectly ─────────────────────────────

const RUNS_TEXT = /(?<!\bgrant )(?<!\brevoke )(?<!\bfor )\bexecute\b(?! (?:function|procedure|on)\b)/;
const BUILT_CHANGE =
  /(?:^|;|\b(?:begin|then|else|loop)\s)\s*(?:do|alter|drop|create|grant|revoke|truncate|insert into|update|delete from|merge into|comment on)\b/;
/** Reading back an existing definition, usually to run an edited copy of it. */
const READS_DEFINITION = /\bpg_get_(?:functiondef|viewdef|triggerdef|ruledef|indexdef)\b/;
const CATALOG = /\b(pg_class|pg_proc|pg_tables|pg_views|pg_constraint|pg_trigger|pg_policies|pg_policy|pg_index|pg_indexes|pg_namespace|information_schema)\b/;

/** Any statement that stands as text in a string: what `execute` runs is then at least partly readable. */
const SQL_TEXT = /^\s*(?:select|with|lock|set|reset|analyze|vacuum|refresh|reindex|notify|perform|call|explain|comment)\b/;
const OBJECT_KIND =
  /^(?:table|view|function|procedure|routine|index|trigger|policy|rule|type|sequence|schema|domain|constraint|into|from|on|only|if|not|exists|or|replace|unique|materialized|concurrently|all)$/;

/** A piece of SQL text that a statement runs. `open`: more text may be glued to its end. */
interface Built { text: string; open: boolean }

/** What this built statement changes (one name or a list), as far as its text says; undefined when it says nothing. */
function targetOf(text: string): string | undefined {
  const flat = text.replace(/\s+/g, ' ').trim();
  const direct =
    /^(?:alter|drop|create(?: or replace)?|truncate|insert|update|delete|merge)(?: (?:table|view|function|procedure|into|from|only|if|not|exists|type|sequence|schema))* ([^\s,]+(?: ?, ?[^\s,]+)*)/.exec(flat);
  const viaOn = /^(?:create|drop|alter|comment|grant|revoke)\b.*? on (?:(?:table|function|procedure|only) )*([^\s,]+(?: ?, ?[^\s,]+)*)/.exec(flat);
  const usesOn = /^(?:create(?: or replace)?(?: unique| constraint)* (?:index|trigger|policy|rule)|(?:drop|alter) (?:trigger|policy|rule)|comment|grant|revoke)\b/.test(flat);
  return (usesOn ? viaOn : direct)?.[1];
}

/** The target is the last word of a text that more text may be glued to, so the word may go on. */
const targetIsCut = ({ text, open }: Built): boolean => {
  const target = targetOf(text);
  return open && target !== undefined && /[\w$]$/.test(target) && text.endsWith(target);
};

/** Does this built statement say in plain text what it changes? */
function targetIsReadable(built: Built): boolean {
  // `grant <role> to <role>` has no object.
  if (/^\s*(?:grant|revoke)\s+\w+\s+(?:to|from)\b/.test(built.text)) return true;
  const target = targetOf(built.text);
  return target !== undefined && !OBJECT_KIND.test(target) && !/%|\|\||^'/.test(target) && !/\.$/.test(target) && !targetIsCut(built);
}

const builtCache = new WeakMap<Statement, readonly Built[]>();
/** The change statements a top-level statement builds and runs, if it runs any text. */
function builtChanges(statement: Statement): readonly Built[] {
  let built = builtCache.get(statement);
  if (!built) builtCache.set(statement, (built = findBuiltChanges(statement)));
  return built;
}

function findBuiltChanges({ code, literals }: Statement): Built[] {
  if (!RUNS_TEXT.test(code)) return [];
  const glues = /\|\||\bconcat(?:_ws)?\b|\bstring_agg\b|\bformat\b/.test(code);
  // `execute '..'` and `execute format('..', ..)` run that text and nothing else.
  const alone = (i: number) => code.split(';').some((part) => new RegExp(`\\bexecute (?:format ?\\( ?)?'${i}'`).test(part) && !part.includes('||'));
  const inStrings = literals.map((text, i): Built => ({ text, open: glues && !alone(i) }));
  const parts = code.split(';').map((s) => s.trim());
  const inBody = parts
    .map((text, i): Built => ({ text, open: /^\|\|/.test(parts[i + 1] ?? '') }))
    .filter(({ text, open }) => open || /%(?:\d+\$)?[is](?![a-z])/.test(text));
  return [...inStrings, ...inBody].filter(({ text }) => BUILT_CHANGE.test(text));
}

/** In a loop over names in the text: does each name stand on its own, with nothing glued to it? */
function loopedNamesAreWhole(statement: Statement, built: readonly Built[]): boolean {
  const { code, literals } = statement;
  const format = built.every((b) => !targetIsCut(b) && !/[\w$]%|%(?:\d+\$)?[isl][\w$]/.test(targetOf(b.text) ?? ''));
  const startsWithLetters = (i: string) => /^[\w$]/.test(literals[Number(i)]);
  const before = [...code.matchAll(/'(\d+)' \|\| (?!')/g)].every((m) => {
    const text = literals[Number(m[1])];
    return !/[\w$]$/.test(text) || !built.some((b) => b.text === text);
  });
  const after = [...code.matchAll(/(?<!' )\|\| '(\d+)'/g)].every((m) => !startsWithLetters(m[1]));
  return format && before && after;
}

/**
 * The `like` and `in` names of a loop over pg_proc, the way the privilege loops are written:
 * `where n.nspname = '..' and (p.proname like '..' or p.proname in ('..', '..')) loop`. Null for any other shape.
 */
function loopedFunctionNames(statement: Statement): RegExp[] | null {
  if ((statement.code.match(/\bfor \w+ in\b|\bforeach\b|\bwhile\b/g) ?? []).length !== 1) return null;
  const loop =
    /\bfor \w+ in select p\.oid::regprocedure(?: as \w+)? from pg_proc p join pg_namespace n on n\.oid = p\.pronamespace where n\.nspname = '\d+' and \(?((?: ?(?:or )?p\.proname (?:like '\d+'|= '\d+'|in \((?: ?'\d+' ?,?)+\)))+) ?\)? loop\b/
      .exec(statement.code);
  if (!loop) return null;
  return [...loop[1].matchAll(/'(\d+)'/g)].map((m) => {
    const pattern = statement.literals[Number(m[1])]
      .replace(/\\_/g, '\u0000')
      .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      .replace(/%/g, '.*')
      .replace(/_/g, '.')
      .replace(/\u0000/g, '_');
    return new RegExp(`^${pattern}$`);
  });
}

/** Objects a built statement may reach although its text does not say so: the names, or `null` for unknown. */
function hiddenTargets(statement: Statement, functions: readonly string[]): string[] | null {
  if (RUNS_TEXT.test(statement.code) && READS_DEFINITION.test(statement.code)) return null;
  const built = builtChanges(statement);
  // Text from a variable only. `return query execute` and `execute .. into` need rows back, so they cannot run DDL.
  const blind = statement.code.split(';').some((part) => RUNS_TEXT.test(part) && !/\b(?:return query|for \w+ in|for) execute\b|\bexecute\b.*\binto (?:strict )?\w+/.test(part));
  if (blind && built.length === 0 && !statement.literals.some((l) => SQL_TEXT.test(l))) return null;
  if (built.every(targetIsReadable)) return [];
  const looped = loopedFunctionNames(statement);
  if (looped) return functions.filter((fn) => looped.some((re) => re.test(fn)));
  // `foreach t in array array['a', 'b']`: the names are in the text, and are matched as strings.
  const named = /\bforeach \w+ in array array ?\[/.test(statement.code) && !CATALOG.test(statement.code);
  return named && loopedNamesAreWhole(statement, built) ? [] : null;
}

/** Statements that reach every object of the schema, or objects they do not name. */
function schemaWide(code: string): string | null {
  const names = new RegExp(`\\b${SCHEMA}\\b`).test(code);
  if (names && /^(?:grant|revoke)\b.* on all (?:tables|functions|procedures|routines)\b/.test(code)) return 'grant on the whole schema';
  if (names && /^(?:alter|drop) schema\b/.test(code)) return 'alter or drop the schema';
  if (/^(?:drop|reassign) owned\b/.test(code)) return 'drop or reassign owned';
  if (/^drop\b.*\bcascade\b/.test(code) || /^alter table\b.*\bdrop\b.*\bcascade\b/.test(code)) return 'drop with cascade';
  if (/\bescaped_identifier\b/.test(code)) return 'an escaped identifier';
  if (/^(?:insert into|update|delete from) (?:only )?(?:pg_catalog\.|pg_(?:class|proc|constraint|trigger|policy|index|attribute|namespace)\b)/.test(code)) return 'write to the catalogue';
  return null;
}

/** Functions that change the schema when they are called (`impact_facts_arm`). */
export function schemaChangingFunctions(sql: string): string[] {
  const found: string[] = [];
  for (const statement of readStatements(sql)) {
    const name = new RegExp(`^create(?: or replace)? (?:function|procedure) (?:${SCHEMA}\\.)?(\\w+)`).exec(statement.code)?.[1];
    if (!name) continue;
    const body = statement.code.split(';').slice(1).map((s) => s.trim());
    const plain = body.some((s) => /(?:^|\b(?:then|else|begin|loop) )(?:create|alter|drop|truncate) (?!table if not exists pg_temp)\w/.test(s));
    if (plain || builtChanges(statement).length > 0) found.push(name);
  }
  return found;
}

// ── The answer for one migration ────────────────────────────────────────

/** What the other migrations tell: `[index, its table]`, and the functions that change the schema. */
export interface Learned {
  indexes: readonly (readonly [string, string])[];
  changers: ReadonlySet<string>;
}

const CREATE_INDEX = new RegExp(
  `\\bcreate (?:unique )?index (?:concurrently )?(?:if not exists )?(?:${SCHEMA}\\.)?(\\w+) on (?:only )?(?:${SCHEMA}\\.)?(\\w+)`,
  'g',
);

export function learnFrom(migrations: readonly string[]): Learned {
  const indexes: [string, string][] = [];
  const changers = new Set<string>();
  for (const sql of migrations) {
    for (const statement of readStatements(sql)) {
      for (const m of statement.code.matchAll(CREATE_INDEX)) indexes.push([m[1], m[2]]);
    }
    for (const fn of schemaChangingFunctions(sql)) changers.add(fn);
  }
  return { indexes, changers };
}

/**
 * Every way `sql` touches a protected object, as sorted `<statement>: <object>` lines; empty when it
 * touches none. `dynamic SQL` lines are about SQL whose target the text does not show.
 */
export function touchesOf(sql: string, wanted: ProtectedObjects, learned: Learned = learnFrom([])): string[] {
  const found = new Set<string>();
  const relations = [...(wanted.relations ?? []), ...(wanted.shapes ?? [])];
  const shapes = new Set(wanted.shapes ?? []);
  const functions = wanted.functions ?? [];
  const pair = (c: string) => c.split('.') as [string, string];
  const names = (wanted.names ?? []).map(pair);
  const columns = (wanted.columns ?? []).map(pair);
  const indexes = learned.indexes.filter(([, table]) => relations.includes(table));

  const scanSegment = (segment: string, strict: boolean, inFunction: boolean) => {
    for (const table of relations) {
      for (const { before, after } of mentions(segment, table)) {
        const use = relationUse(segment, before, after, strict);
        const routine = shapes.has(table) && ((ROW_WRITES.has(use ?? '') && inFunction) || use === 'references' || use === 'other use');
        if (use && !routine) found.add(`${use}: ${table}`);
      }
      if (/^(?:alter|drop|comment on|reindex) (?:index|sequence)\b/.test(segment) && new RegExp(`(?<![\\w$])${table}_\\w`).test(segment)) {
        found.add(`${headLabel(segment)}: ${table}`);
      }
    }
    for (const [index, table] of indexes) {
      if (/^(?:alter|drop|comment on|reindex) index\b/.test(segment) && mentions(segment, index).length > 0) {
        found.add(`${headLabel(segment)}: ${table}`);
      }
    }
    for (const fn of functions) {
      for (const { before } of mentions(segment, fn)) {
        const use = functionUse(segment, before);
        if (use) found.add(`${use}: ${fn}`);
      }
    }
    if (!DDL_HEAD.test(segment)) return;
    const isAbout = (table: string) => mentions(segment, table).some(({ before }) => /^(?:alter table|comment on column)(?: if exists)?(?: only)? $/.test(before));
    /** The whole table goes away under its name, and what stands on it with it. */
    const isLost = (table: string) =>
      (/ (?:rename to|set schema) /.test(segment) && isAbout(table)) || (/^drop table\b/.test(segment) && mentions(segment, table).length > 0);
    for (const [table, name] of names) {
      const switchedOff = / (?:disable|enable) (?:replica |always )?trigger (?:all|user)\b/.test(segment) && isAbout(table);
      if (mentions(segment, name).length > 0 || switchedOff || isLost(table)) found.add(`${headLabel(segment)}: ${table}.${name}`);
    }
    for (const [table, column] of columns) {
      if (isLost(table) || (isAbout(table) && new RegExp(`(?<![\\w$])${column}(?![\\w$])`).test(segment))) found.add(`${headLabel(segment)}: ${table}.${column}`);
    }
  };

  const everyName = [...relations, ...functions, ...names.map(([, name]) => name)];
  // `begin`, `then`, `else` and `loop` stand in front of the next statement of a body.
  const segments = (part: string) => part.split(/\b(?:begin|then|else|loop|declare)\b/).map((t) => t.trim()).filter((t) => t !== '');
  const scanWide = (part: string) => {
    for (const text of [part.trim(), ...segments(part)]) {
      const wide = schemaWide(text);
      if (wide) found.add(`${wide}: every object`);
    }
  };
  for (const statement of readStatements(sql)) {
    const inFunction = /^create(?: or replace)? (?:function|procedure)\b/.test(statement.code);
    for (const part of statement.code.split(';')) {
      for (const segment of segments(part)) scanSegment(segment, false, inFunction);
      scanWide(part);
    }
    const commentText = /^comment on\b/.test(statement.code);
    const built = builtChanges(statement);
    // A statement over names from a list that may drop, rename or move a whole table, or switch off its triggers.
    const moves = [...built.map((b) => b.text), ...statement.literals].some((t) => /\brename\s+to\b|\bset\s+schema\b|\btrigger\s+(?:all|user)\b|%s\s*$/.test(t));
    const losesTables = built.some((b) => !targetIsReadable(b) && (/\bdrop\s+table\b/.test(b.text) || (moves && /\balter\s+table\b/.test(b.text))));
    for (const text of commentText ? [] : statement.literals) {
      const flat = text.replace(/"/g, '').replace(/\s+/g, ' ').replace(/ ?\. ?/g, '.').trim();
      if (BUILT_CHANGE.test(flat) || RUNS_TEXT.test(statement.code)) {
        for (const part of flat.split(';')) {
          for (const segment of segments(part)) scanSegment(segment, true, inFunction);
          scanWide(part);
        }
      }
      if (built.length > 0) {
        for (const name of everyName) if (mentions(flat, name).length > 0) found.add(`dynamic SQL: ${name}`);
        for (const [table, own] of losesTables ? [...names, ...columns] : []) {
          if (mentions(flat, table).length > 0) found.add(`dynamic SQL: ${table}.${own}`);
        }
      }
    }
    const hidden = hiddenTargets(statement, functions);
    if (hidden === null) found.add('dynamic SQL: target not readable');
    else for (const name of hidden) found.add(`dynamic SQL: ${name}`);
    for (const fn of learned.changers) {
      const call = mentions(statement.code, fn).some(({ before, after }) => /^ ?\(/.test(after) && !/\b(?:function|procedure|routine) $/.test(before));
      if (call) found.add(`call of a schema-changing function: ${fn}`);
    }
  }
  return [...found].sort();
}

// ── The answer for the repository ───────────────────────────────────────

const lf = (text: string) => text.replace(/\r\n/g, '\n');

/** Every migration file name, in the order they apply. */
export function migrationFiles(): string[] {
  return readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
}

const cache = new Map<string, string>();
export function migrationText(file: string): string {
  let text = cache.get(file);
  if (text === undefined) {
    text = lf(readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8'));
    cache.set(file, text);
  }
  return text;
}

let repository: Learned | undefined;
/** What the migrations of this repository tell. */
export function repositoryLearned(): Learned {
  repository ??= learnFrom(migrationFiles().map(migrationText));
  return repository;
}

const scanned = new Map<string, (readonly [string, string[]])[]>();
/** `{ file: touches }` for every migration after `file` that touches a protected object. */
export function laterTouches(
  file: string,
  wanted: ProtectedObjects,
  madeUp: Readonly<Record<string, string>> = {},
): Record<string, string[]> {
  const files = migrationFiles();
  const at = files.indexOf(file);
  if (at === -1) throw new Error(`${file} is not a migration`);
  const scan = (named: readonly [string, string][]) =>
    named.map(([name, sql]) => [name, touchesOf(sql, wanted, repositoryLearned())] as const).filter(([, touches]) => touches.length > 0);
  // The repository's files do not change during a run, so their answer is worked out once.
  const key = `${file} ${JSON.stringify(wanted)}`;
  let real = scanned.get(key);
  if (!real) scanned.set(key, (real = scan(files.slice(at + 1).map((f) => [f, migrationText(f)]))));
  return Object.fromEntries([...real, ...scan(Object.entries(madeUp))]);
}

/**
 * What a guard asserts to be `{}`: later migrations that touch a protected object and are not in
 * `reviewed`, and entries of `reviewed` that touch none (so the map cannot fill up with dead names).
 */
export function unreviewedTouches(
  file: string,
  wanted: ProtectedObjects,
  reviewed: Readonly<Record<string, string>>,
  madeUp: Readonly<Record<string, string>> = {},
): Record<string, string[]> {
  const touches = laterTouches(file, wanted, madeUp);
  const out: Record<string, string[]> = {};
  for (const [name, found] of Object.entries(touches)) if (!(name in reviewed)) out[name] = found;
  for (const name of Object.keys(reviewed)) if (!(name in touches)) out[name] = ['reviewed, but touches nothing protected: remove the entry'];
  return out;
}

/**
 * Later migrations that declare one of `functions` again although `registered` (the numbers a text
 * extractor reads, `PHONE_MIGRATIONS`) does not hold them: a test that reads the newest registered
 * body would then read an old one.
 */
export function unregisteredRedeclarations(
  file: string,
  functions: readonly string[],
  registered: readonly string[],
  madeUp: Readonly<Record<string, string>> = {},
): string[] {
  return Object.entries(laterTouches(file, { functions }, madeUp))
    .filter(([name, touches]) => touches.some((t) => t.startsWith('create function: ')) && !registered.includes(name.slice(0, 4)))
    .map(([name]) => name);
}

/** The functions `sql` declares, in file order, each once. */
export function declaredFunctions(sql: string): string[] {
  const re = new RegExp(`^create(?: or replace)? function (?:${SCHEMA}\\.)?(\\w+)`);
  return [...new Set(readStatements(sql).flatMap((s) => re.exec(s.code)?.[1] ?? []))];
}
