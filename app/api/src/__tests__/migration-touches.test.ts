/**
 * `support/migration-touches.ts` decides, for five guard tests, whether a later migration touches what
 * they protect. Here: how it reads SQL. Each guard runs the forms of a change over its own objects.
 */
import { describe, expect, it } from 'vitest';
import { harmless } from './support/migration-touch-cases.js';
import {
  learnFrom, migrationFiles, migrationText, readStatements, schemaChangingFunctions, touchesOf, unreviewedTouches,
} from './support/migration-touches.js';

const T = { relations: ['guarded'], functions: ['guarded_fn'] };
const S = { shapes: ['guarded'] };

describe('reading SQL', () => {
  it('drops comments, keeps strings apart, and reads a dollar-quoted body as code', () => {
    const [one, two] = readStatements(`-- x ' ;\nSELECT 'it''s -- not a comment; ' /* ; /* ; */ */ , E'a\\';b' ; do $a$ begin perform "Weird"."X"(); end $a$`);
    expect(one).toEqual({ code: "select '0' , '1'", literals: ["it's -- not a comment; ", "a';b"] });
    expect(two.code).toBe('do ; begin perform weird.x(); end ;');
  });

  it('reads every migration of the repository, and refuses a file it cannot read', () => {
    for (const file of migrationFiles()) expect(readStatements(migrationText(file)).length, file).toBeGreaterThan(0);
    expect(() => readStatements("select 'open")).toThrow(/unterminated/);
    expect(() => readStatements('/* open')).toThrow(/unterminated/);
    expect(() => readStatements('do $$ begin')).toThrow(/unterminated/);
  });
});

describe('what counts as a touch', () => {
  it.each([
    ['a read in a function', 'create function screening_v2.f() returns setof screening_v2.guarded language sql as $$ select g.* from screening_v2.guarded g join guarded h on h.id = g.id $$;'],
    ['a row type', 'create function screening_v2.f() returns void language plpgsql as $$ declare r screening_v2.guarded%rowtype; begin select * into r from guarded for update; end $$;'],
    ['another schema', 'alter table other.guarded add column x int;'],
    ['a longer name', 'alter table screening_v2.guarded_more add column x int; drop table screening_v2.not_guarded;'],
    ['a string that only talks about it', "insert into screening_v2.notes (t) values ('see guarded');"],
    ['a query built from variables', 'create function screening_v2.f(q text) returns setof uuid language plpgsql as $$ declare n int; begin execute q into n; return query execute q; end $$;'],
    ['a call', 'select screening_v2.guarded_fn(1);'],
  ])('not: %s', (_form, sql) => {
    expect(touchesOf(sql, T)).toEqual([]);
  });

  it.each([
    ['a write from a new function', 'create function screening_v2.f() returns void language sql as $$ insert into screening_v2.guarded (id) values (1) $$;', ['insert into: guarded']],
    ['a foreign key to it', 'create table screening_v2.n (g uuid references screening_v2.guarded (id));', ['references: guarded']],
    ['a form nobody listed', 'select 1 into screening_v2.guarded;', ['other use: guarded']],
    ['a cascade', 'drop type screening_v2.some_type cascade;', ['drop with cascade: every object']],
    ['an escaped name', 'alter table screening_v2.U&"gu\\0061rded" add column x int;', ['an escaped identifier: every object']],
    ['text run from a variable', 'create function screening_v2.f(q text) returns void language plpgsql as $$ begin execute q; end $$;', ['dynamic SQL: target not readable']],
    ['a body in plain quotes', "create function screening_v2.f() returns void language plpgsql as 'begin drop table screening_v2.guarded; end';", ['drop table: guarded']],
  ])('yes: %s', (_form, sql, touches) => {
    expect(touchesOf(sql, T)).toEqual(touches);
  });

  it('for a table many functions write, a function may write rows but a migration may not', () => {
    const write = 'update screening_v2.guarded set x = 1';
    expect(touchesOf(`create function screening_v2.f() returns void language sql as $$ ${write} $$;`, S)).toEqual([]);
    expect(touchesOf(`${write};`, S)).toEqual(['update: guarded']);
    expect(touchesOf(`do $$ begin ${write}; end $$;`, S)).toEqual(['update: guarded']);
    expect(touchesOf('create function screening_v2.f() returns void language sql as $$ alter table guarded add column x int $$;', S)).toEqual(['alter table: guarded']);
  });

  it('an index of the table is the table, also when only its name is written', () => {
    const learned = learnFrom(['create unique index if not exists uq_odd_name on screening_v2.guarded (id);']);
    expect(touchesOf('drop index screening_v2.uq_odd_name;', T, learned)).toEqual(['drop index: guarded']);
    expect(touchesOf('drop index screening_v2.uq_other;', T, learned)).toEqual([]);
  });

  it('a call to a function that itself changes the schema is reported', () => {
    const arm = "create function screening_v2.arm() returns void language plpgsql as $$ begin execute format('drop trigger t on screening_v2.%I', 'x'); end $$;";
    expect(schemaChangingFunctions(arm)).toEqual(['arm']);
    expect(touchesOf('select screening_v2.arm();', T, learnFrom([arm]))).toEqual(['call of a schema-changing function: arm']);
    expect(touchesOf('grant execute on function screening_v2.arm() to service_role;', T, learnFrom([arm]))).toEqual([]);
  });

  it('a privilege loop over named functions counts only for a guarded function it matches', () => {
    const loop = (names: string) => `do $$ declare f regprocedure; begin for f in select p.oid::regprocedure from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'screening_v2' and (p.proname like 'whatsapp\\_%' or p.proname in (${names})) loop
      execute format('grant execute on function %s to service_role', f); end loop; end; $$;`;
    expect(touchesOf(loop("'other_fn'"), T)).toEqual([]);
    expect(touchesOf(loop("'other_fn', 'guarded_fn'"), T)).toEqual(['dynamic SQL: guarded_fn']);
    expect(touchesOf(loop("'other_fn'").replace('whatsapp\\_%', 'guarded\\_%'), T)).toContain('dynamic SQL: guarded_fn');
  });
});

describe('the answer a guard asserts', () => {
  const file = '0138_ashby_pipeline_progress.sql';
  const nothing = { relations: ['no_such_table'] };

  it('reports a new migration that touches, passes one that does not, and reports a dead entry', () => {
    const readable = Object.fromEntries(Object.entries(unreviewedTouches(file, nothing, {})).map(([f]) => [f, 'x']));
    expect(unreviewedTouches(file, nothing, readable, { '9999_a.sql': harmless({ tables: ['no_such_table'], functions: [] }) })).toEqual({});
    expect(unreviewedTouches(file, nothing, readable, { '9999_a.sql': 'drop table no_such_table;' })).toEqual({ '9999_a.sql': ['drop table: no_such_table'] });
    expect(Object.keys(unreviewedTouches(file, nothing, { ...readable, '0139_ashby_progress_worker.sql': 'x' }))).toEqual(['0139_ashby_progress_worker.sql']);
  });
});
