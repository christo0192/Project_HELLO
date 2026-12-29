/**
 * Made-up migrations for the guards that use `migration-touches.ts`: for one protected object, the ways
 * a later migration could change it. A guard runs them through the same function it runs on the real
 * files, and each must be reported. `HARMLESS` must not be.
 *
 * Not a `.test.ts` file, so vitest does not collect it as a suite.
 */
type Case = [form: string, sql: string];

/** `screening_v2.ashby_x` -> spellings Postgres takes for the same object. */
const spellings = (name: string): string[] => [
  `screening_v2.${name}`,
  name,
  `SCREENING_V2.${name.toUpperCase()}`,
  `"screening_v2"."${name}"`,
  `screening_v2 . "${name}"`,
  `screening_v2/* here */.${name}`,
];

export function tableChanges(table: string): Case[] {
  const t = `screening_v2.${table}`;
  return [
    ...spellings(table).map((s): Case => [`alter table ${s}`, `alter table ${s} add column extra text;`]),
    ['alter with if exists, only and line breaks', `ALTER TABLE\n  IF EXISTS ONLY\n  ${t}\n  DROP COLUMN id;`],
    ['alter behind a comment', `-- nothing to see\n/* a /* nested */ note */ alter /* x */ table ${t} disable row level security;`],
    ['drop', `drop table if exists ${t};`],
    ['drop in a list', `drop table screening_v2.some_other_table, ${t};`],
    ['create over it', `create table if not exists ${t} (id uuid);`],
    ['truncate', `truncate ${t};`],
    ['trigger', `create or replace trigger trg_made_up after insert on ${t} for each row execute function screening_v2.made_up();`],
    ['drop trigger', `drop trigger if exists trg_made_up on ${t};`],
    ['policy', `create policy made_up on ${t} for select to authenticated using (true);`],
    ['drop policy', `drop policy made_up on ${t};`],
    ['rule', `create rule made_up as on insert to ${t} do instead nothing;`],
    ['grant', `grant select on table ${t} to authenticated;`],
    ['grant in a list', `grant select on screening_v2.some_other_table, ${t} to anon;`],
    ['grant on the whole schema', 'grant select on all tables in schema screening_v2 to authenticated;'],
    ['grant on the whole schema inside an if', 'do $$ begin if true then grant select on all tables in schema screening_v2 to anon; end if; end $$;'],
    ['revoke', `revoke all on ${t} from service_role;`],
    ['index', `create index if not exists idx_made_up on ${t} (id);`],
    ['comment', `comment on table ${t} is 'another meaning';`],
    ['data rewrite', `update ${t} set id = id;`],
    ['data removal', `delete from ${t};`],
    ['data removal behind a with', `with old as (select 1) delete from ${t} using old;`],
    ['inside a do block', `do $$ begin if true then alter table ${t} add column extra text; end if; end $$;`],
    ['inside a do block with a named tag', `do $made$ begin execute 'drop table ${t}'; end $made$;`],
    ['built with format', `do $$ begin execute format('alter table %I.%I add column extra text', 'screening_v2', '${table}'); end $$;`],
    ['built in a loop over names', `do $$ declare t text; begin foreach t in array array['x', '${table}'] loop execute format('revoke all on screening_v2.%I from service_role', t); end loop; end $$;`],
    ['built from the catalogue', "do $$ declare r record; begin for r in select relname from pg_class loop execute format('drop table screening_v2.%I', r.relname); end loop; end $$;"],
    ['glued together', "do $$ declare v text; begin v := 'ash' || 'by'; execute 'alter table ' || v || ' add column extra text'; end $$;"],
    ['a name cut in two', `do $$ begin execute 'alter table screening_v2.${table.slice(0, 4)}' || '${table.slice(4)} add column extra text'; end $$;`],
    ['a name completed by format', `do $$ declare t text; begin foreach t in array array['${table.slice(4)}'] loop execute format('alter table screening_v2.${table.slice(0, 4)}%s add column extra text', t); end loop; end $$;`],
    ['line breaks written as escapes', `do $$ begin execute E'alter table\\nscreening_v2.${table}\\n\\tadd column extra text'; end $$;`],
    ['run from a variable only', 'do $$ declare v text; begin select body into v from screening_v2.made_up_statements; execute v; end $$;'],
  ];
}

export function viewChanges(view: string): Case[] {
  const v = `screening_v2.${view}`;
  return [
    ...spellings(view).map((s): Case => [`create or replace view ${s}`, `CREATE OR REPLACE VIEW ${s} AS select 1 as x;`]),
    ['drop', `drop view if exists ${v};`],
    ['alter', `alter view ${v} set (security_invoker = false);`],
    ['grant', `grant select on ${v} to anon;`],
    ['comment', `comment on view ${v} is 'another meaning';`],
    ['trigger', `create trigger trg_made_up instead of insert on ${v} for each row execute function screening_v2.made_up();`],
    ['inside a do block', `do $$ begin execute 'create or replace view ${v} as select 1'; end $$;`],
  ];
}

export function functionChanges(fn: string): Case[] {
  const f = `screening_v2.${fn}`;
  return [
    ...spellings(fn).map((s): Case => [`create or replace function ${s}`, `Create Or Replace Function ${s}(p uuid) returns void language sql as $$ select 1 $$;`]),
    ['create without replace, body in quotes', `create function ${f}() returns int language sql as 'select 1';`],
    ['drop', `drop function if exists ${f}(uuid);`],
    ['drop in a list', `drop function screening_v2.made_up(), ${f}(uuid);`],
    ['alter', `alter function ${f}(uuid) security invoker;`],
    ['rename', `alter function ${f}(uuid) rename to made_up;`],
    ['grant', `grant execute on function ${f}(uuid) to authenticated;`],
    ['grant on the whole schema', 'grant execute on all functions in schema screening_v2 to anon;'],
    ['grant on the whole schema inside a string', "do $$ begin execute 'grant execute on all functions in schema screening_v2 to anon'; end $$;"],
    ['revoke', `REVOKE ALL ON FUNCTION\n  ${f}(uuid)\nFROM service_role;`],
    ['comment', `comment on function ${f}(uuid) is 'another meaning';`],
    ['inside a do block', `do $$ begin drop function ${f}(uuid); end $$;`],
    ['built with format', `do $$ begin execute format('grant execute on function %s(uuid) to anon', '${f}'); end $$;`],
    ['built from the catalogue', "do $$ declare f regprocedure; begin for f in select oid::regprocedure from pg_proc loop execute format('drop function %s', f); end loop; end $$;"],
    ['an edited copy of itself', `do $$ begin execute replace(pg_get_functiondef('${f}(uuid)'::regprocedure), 'a', 'b'); end $$;`],
  ];
}

/** A constraint or a trigger, by its own name, on a table that other work may change. */
export function namedChanges(name: string, table: string): Case[] {
  return [
    ['drop constraint', `alter table screening_v2.${table} drop constraint if exists ${name};`],
    ['add constraint', `ALTER TABLE ${table} ADD CONSTRAINT "${name}" CHECK (true) NOT VALID;`],
    ['rename', `alter table screening_v2.${table} rename constraint ${name.toUpperCase()} to made_up;`],
    ['drop trigger', `drop trigger ${name} on screening_v2.${table};`],
    ['disable trigger', `alter table screening_v2.${table} disable trigger ${name};`],
    ['rename the table', `alter table screening_v2.${table} rename to made_up;`],
    ['move the table', `ALTER TABLE IF EXISTS "${table}" SET SCHEMA archive;`],
    ['drop the table', `drop table screening_v2.some_other_table, ${table};`],
    ['rename the table in a loop', `do $$ declare t text; begin foreach t in array array['${table}'] loop execute format('alter table screening_v2.%I rename to made_up', t); end loop; end $$;`],
    ['inside a do block', `do $$ begin execute 'alter table screening_v2.${table} drop constraint ${name}'; end $$;`],
  ];
}

/** A column of a table that other work may change. */
export function columnChanges(tableAndColumn: string): Case[] {
  const [table, column] = tableAndColumn.split('.');
  return [
    ['drop column', `alter table screening_v2.${table} drop column if exists ${column};`],
    ['alter type', `ALTER TABLE ONLY "screening_v2"."${table}" ALTER COLUMN "${column}" TYPE text;`],
    ['rename', `alter table ${table} rename column ${column.toUpperCase()} to made_up;`],
    ['default', `alter table screening_v2.${table} add column other text, alter column ${column} drop default;`],
    ['comment', `comment on column screening_v2.${table}.${column} is 'another meaning';`],
    ['drop the table', `drop table screening_v2.${table};`],
    ['rename the table', `alter table screening_v2.${table} rename to made_up;`],
    ['drop the table in a loop', `do $$ declare t text; begin foreach t in array array['${table}'] loop execute format('drop table screening_v2.%I', t); end loop; end $$;`],
    ['inside a do block', `do $$ begin execute 'alter table screening_v2.${table} drop column ${column}'; end $$;`],
  ];
}

/** Reads and calls every given object and names it in comments, but changes only its own new things. */
export function harmless(objects: { tables: readonly string[]; functions: readonly string[] }): string {
  const { tables, functions } = objects;
  return [
    ...tables.map((t) => `-- alter table screening_v2.${t} add column extra text;\n/* drop table screening_v2.${t}; */`),
    ...functions.map((f) => `-- create or replace function screening_v2.${f}()`),
    'create table if not exists screening_v2.made_up_notes (id uuid primary key, note text);',
    'alter table screening_v2.made_up_notes enable row level security;',
    'revoke all on screening_v2.made_up_notes from public, anon, authenticated;',
    `comment on table screening_v2.made_up_notes is 'Read next to ${tables.join(', ')}; it does not alter table them.';`,
    'create or replace function screening_v2.made_up_read(p_id uuid) returns jsonb language plpgsql as $$',
    'declare v jsonb;',
    'begin',
    ...tables.map((t) => `  select to_jsonb(x) into v from screening_v2.${t} x where true limit 1;`),
    ...functions.map((f) => `  perform screening_v2.${f}(p_id);`),
    '  insert into screening_v2.made_up_notes (id, note) values (p_id, v::text);',
    '  return v;',
    'end;',
    '$$;',
    'grant execute on function screening_v2.made_up_read(uuid) to service_role;',
    // The same words in another table's name are another table.
    ...tables.map((t) => `create table if not exists screening_v2.${t}_made_up (id uuid);`),
    "notify pgrst, 'reload schema';",
  ].join('\n');
}
