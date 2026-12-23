/**
 * A real PostgreSQL for the role suite, on this machine only.
 *
 * The migration chain takes about a minute, so it is applied once into a template database named after the
 * content of the migrations; every run then copies that template (seconds) and seeds the copy. A changed or
 * added migration changes the name, so a stale chain is never used.
 */
import { createHash } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { REPO } from './where.mjs';

const HERE = import.meta.dirname;
export const MIGRATIONS = path.join(REPO, 'app/supabase/migrations');
export const DB_NAME = 'role_suite';

/** psql's own commands are not SQL. */
const withoutMeta = (sql) => sql.split('\n').filter((line) => !/^\s*\\/.test(line)).join('\n');

export class LocalPostgres {
  constructor({ bin, dataDir, port }) {
    Object.assign(this, { bin, dataDir, port, child: null });
  }

  exe(name) {
    return path.join(this.bin, process.platform === 'win32' ? `${name}.exe` : name);
  }

  /** Runs SQL text; throws with the server's own message. */
  run(database, sql) {
    const args = ['-h', '127.0.0.1', '-p', String(this.port), '-U', 'postgres', '-d', database, '-q', '-t', '-A', '-v', 'ON_ERROR_STOP=1'];
    try {
      return execFileSync(this.exe('psql'), [...args, '-f', '-'], {
        input: sql, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, PGCLIENTENCODING: 'UTF8', PGOPTIONS: '-c client_min_messages=warning' },
      }).trim();
    } catch (error) {
      const last = String(error.stdout ?? '').trim().split('\n').at(-1) ?? '';
      throw new Error(`${last ? `after "${last.slice(0, 200)}": ` : ''}${String(error.stderr || error.message).split('\n').slice(0, 12).join('\n')}`);
    }
  }

  async start() {
    if (!existsSync(path.join(this.dataDir, 'PG_VERSION'))) {
      rmSync(this.dataDir, { recursive: true, force: true });
      mkdirSync(path.dirname(this.dataDir), { recursive: true });
      execFileSync(this.exe('initdb'), ['-D', this.dataDir, '-U', 'postgres', '-A', 'trust', '-E', 'UTF8', '--locale=C'], { stdio: 'ignore' });
    }
    // Loopback only, and no durability: the data is synthetic and rebuilt on every run.
    this.child = spawn(this.exe('postgres'), [
      '-D', this.dataDir, '-p', String(this.port), '-c', 'listen_addresses=127.0.0.1', '-c', 'fsync=off',
      '-c', 'synchronous_commit=off', '-c', 'full_page_writes=off', '-c', 'shared_buffers=64MB', '-c', 'max_connections=40',
    ], { stdio: ['ignore', 'ignore', 'pipe'] });
    let log = '';
    this.child.stderr.on('data', (chunk) => { log = (log + chunk).slice(-4000); });
    this.child.on('exit', (code) => { this.exited = code ?? -1; });
    for (let i = 0; i < 120; i += 1) {
      if (this.exited !== undefined) throw new Error(`PostgreSQL stopped (${this.exited}):\n${log}`);
      try { this.run('postgres', 'select 1'); return; } catch { await new Promise((r) => setTimeout(r, 250)); }
    }
    throw new Error(`PostgreSQL did not start:\n${log}`);
  }

  /** The template with every migration in it. Returns { template, applied } (applied = 0 when it was cached). */
  buildTemplate(log) {
    const files = readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort();
    const bootstrap = readFileSync(path.join(HERE, 'bootstrap.sql'), 'utf8');
    const digest = createHash('sha256').update(bootstrap);
    for (const file of files) digest.update(file).update(readFileSync(path.join(MIGRATIONS, file)));
    const template = `chain_${digest.digest('hex').slice(0, 16)}`;
    const found = this.run('postgres', `select 1 from pg_database where datname = '${template}' and datistemplate`);
    if (found === '1') return { template, files: files.length, applied: 0 };

    for (const old of this.run('postgres', `select datname from pg_database where datname like 'chain\\_%'`).split('\n').filter(Boolean)) {
      this.run('postgres', `alter database ${old} is_template false`);
      this.run('postgres', `drop database ${old}`);
    }
    this.run('postgres', `drop database if exists ${DB_NAME} with (force)`);
    this.run('postgres', `do $$ declare r text; begin
      foreach r in array array['anon','authenticated','service_role','supabase_admin','authenticator'] loop
        if exists (select 1 from pg_roles where rolname = r) then execute format('drop owned by %I', r); execute format('drop role %I', r); end if;
      end loop; end $$;`);
    this.run('postgres', `create database ${template}`);
    this.run('postgres', `alter database ${template} set search_path = "$user", public, extensions`);
    this.run(template, bootstrap);
    // One session for the whole chain (starting psql is the slow part), one transaction per file as a release does.
    const chain = files.map((file) => `\\echo ${file}\nbegin;\n${withoutMeta(readFileSync(path.join(MIGRATIONS, file), 'utf8'))}\ncommit;\n`);
    log(`applying ${files.length} migrations (once; the result is kept)`);
    this.run(template, chain.join(''));
    this.run('postgres', `alter database ${template} is_template true`);
    return { template, files: files.length, applied: files.length };
  }

  /** A fresh copy for this run. */
  createRunDatabase(template) {
    this.run('postgres', `drop database if exists ${DB_NAME} with (force)`);
    this.run('postgres', `create database ${DB_NAME} template ${template}`);
    this.run('postgres', `alter database ${DB_NAME} set search_path = "$user", public, extensions`);
  }

  stop() {
    if (!this.child || this.exited !== undefined) return;
    try { execFileSync(this.exe('pg_ctl'), ['-D', this.dataDir, '-m', 'fast', '-w', 'stop'], { stdio: 'ignore' }); } catch { this.child.kill(); }
  }
}
