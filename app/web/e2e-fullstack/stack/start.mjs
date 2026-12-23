/**
 * Boots the whole product on this machine and keeps it running until it is stopped.
 *
 *   node e2e-fullstack/stack/start.mjs        (in app/web; Playwright runs the same command)
 *
 * PostgreSQL 17 with every migration, PostgREST, the API process (src/index.ts), the web app on Vite, and
 * small stand-ins for what lives outside: Google sign-in, file storage and the model. Nothing here reaches
 * the network, reads a .env file or needs a secret: every key is made up at the start of the run.
 *
 * Needs two programs this repository does not ship (see README.md):
 *   ROLE_SUITE_PG_BIN      the bin folder of PostgreSQL 17 (with contrib)
 *   ROLE_SUITE_POSTGREST   the PostgREST executable
 * and optionally ROLE_SUITE_WORK (a folder for the database and logs, default .work beside this suite) and
 * ROLE_SUITE_REPO (another checkout to test with this same suite).
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, openSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { BRAIN_MODEL, startBrain } from './brain.mjs';
import { DB_NAME, LocalPostgres } from './db.mjs';
import { startGateway } from './gateway.mjs';
import { accessToken, signJwt } from './jwt.mjs';
import { LOGINS, buildSeed, seedSql } from './seed.mjs';
import { PORTS, REPO, WORK, origin } from './where.mjs';

const HERE = import.meta.dirname;
const WEB = path.join(REPO, 'app/web');
const API = path.join(REPO, 'app/api');
const started = Date.now();
const log = (text) => console.log(`[stack ${((Date.now() - started) / 1000).toFixed(0).padStart(3)}s] ${text}`);
const need = (name, what) => {
  const value = process.env[name];
  if (!value || !existsSync(value)) throw new Error(`${name} must point at ${what} (see e2e-fullstack/README.md)`);
  return value;
};

const children = [];
/** Windows needs these to run a program at all; nothing else of the caller's environment is passed on. */
const system = Object.fromEntries(['PATH', 'Path', 'SystemRoot', 'TEMP', 'TMP', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'HOME', 'ComSpec', 'PATHEXT']
  .filter((name) => process.env[name]).map((name) => [name, process.env[name]]));

function run(name, command, args, options) {
  // Straight into the file, so a program's last words are kept even when it takes the stack down with it.
  const file = openSync(path.join(WORK, `${name}.log`), 'w');
  const child = spawn(command, args, { stdio: ['ignore', file, file], ...options });
  child.on('exit', (code) => { if (!stopping) { console.error(`[stack] ${name} stopped (${code}); see ${path.join(WORK, `${name}.log`)}`); stop(1); } });
  children.push(child);
  return child;
}

async function until(what, check, seconds = 120) {
  const deadline = Date.now() + seconds * 1000;
  let last = '';
  while (Date.now() < deadline) {
    try { if (await check()) return; last = 'not yet'; } catch (error) { last = error.message; }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  throw new Error(`${what} was not ready after ${seconds}s (${last})`);
}

let stopping = false;
let pg = null;
function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  for (const child of children) child.kill();
  pg?.stop();
  process.exit(code);
}
process.on('SIGINT', () => stop());
process.on('SIGTERM', () => stop());

/** Every feature production has on, on; every background worker that would call a provider, off. */
const apiEnv = (keys) => ({
  ...system,
  NODE_ENV: 'development',
  DOTENV_CONFIG_PATH: path.join(WORK, 'there-is-no-env-file'),
  PORT: String(PORTS.api),
  WEB_ORIGIN: origin(PORTS.web),
  SUPABASE_URL: origin(PORTS.gateway),
  SUPABASE_SERVICE_ROLE_KEY: keys.service,
  CANDIDATE_LIST_MODE: 'server', CALIBRATION_PAGE: 'on', CANDIDATE_TA_DECISION: 'on', TA_PENDING_AGENT_ENABLED: 'on',
  PHONE_SCREENING_ENABLED: 'true', PHONE_RUNTIME_ENABLED: 'false', R1_ENABLED: 'true', WHATSAPP_ENABLED: 'false',
  HIKU_ENABLED: 'true', HIKU_PILOT_USER_IDS: '*', HIKU_ENGINE: 'step', HIKU_BRAIN_URL: origin(PORTS.brain), HIKU_BRAIN_SECRET: keys.brain, HIKU_CHAT_MODEL: BRAIN_MODEL,
  ...Object.fromEntries(['WRITES', 'LIVE_EDITS', 'ASHBY_GO_LIVE', 'LEXY_GO_LIVE', 'TEST_CALLS', 'DIALLER_CONTROL', 'DIALLER_RESUME', 'REPORTS', 'DB_QUERY',
    'ASHBY_READ', 'MEMORY', 'USER_AGENTS', 'ASHBY_WRITE', 'REVIEWS', 'BUCKETS'].map((name) => [`HIKU_${name}_ENABLED`, 'true'])),
  RATE_LIMIT_IP: '100000', RATE_LIMIT_DEFAULT: '100000', RATE_LIMIT_STRICT: '100000', RATE_LIMIT_ROLE_DRAFT: '100000',
});

async function main() {
  const pgBin = need('ROLE_SUITE_PG_BIN', 'the bin folder of PostgreSQL 17');
  const postgrest = need('ROLE_SUITE_POSTGREST', 'the PostgREST executable');
  mkdirSync(WORK, { recursive: true });
  const secret = randomBytes(48).toString('hex');
  const roleKey = (role) => signJwt(secret, { iss: 'role-suite', role, exp: Math.floor(Date.now() / 1000) + 24 * 3600 });
  const keys = { service: roleKey('service_role'), anon: roleKey('anon'), brain: randomBytes(32).toString('hex') };

  pg = new LocalPostgres({ bin: pgBin, dataDir: path.join(WORK, 'pgdata'), port: PORTS.postgres });
  await pg.start();
  const chain = pg.buildTemplate(log);
  log(`database: ${chain.files} migrations (${chain.applied ? 'applied now' : 'kept from an earlier run'})`);
  pg.createRunDatabase(chain.template);
  const seed = buildSeed();
  pg.run(DB_NAME, seedSql(seed.rows));
  log('seeded');

  run('postgrest', postgrest, [], {
    env: {
      ...system, PATH: `${pgBin}${path.delimiter}${system.PATH ?? system.Path ?? ''}`,
      PGRST_DB_URI: `postgres://authenticator@127.0.0.1:${PORTS.postgres}/${DB_NAME}`, PGRST_DB_SCHEMAS: 'public,screening_v2,e2e_gateway',
      PGRST_DB_EXTRA_SEARCH_PATH: 'public,extensions', PGRST_DB_ANON_ROLE: 'anon', PGRST_JWT_SECRET: secret, PGRST_DB_MAX_ROWS: '1000',
      // Its listener for schema reloads opens a second connection at the same moment as the first, and on Windows
      // that aborts the program about one start in three. The schema never changes while the suite runs.
      PGRST_DB_CHANNEL_ENABLED: 'false',
      PGRST_SERVER_HOST: '127.0.0.1', PGRST_SERVER_PORT: String(PORTS.postgrest), PGRST_LOG_LEVEL: 'error',
    },
  });
  await startGateway({ port: PORTS.gateway, postgrestPort: PORTS.postgrest, secret, serviceKey: keys.service, files: seed.files });
  await startBrain({ port: PORTS.brain, secret: keys.brain });
  await until('PostgREST', async () => (await fetch(`${origin(PORTS.gateway)}/rest/v1/roles?select=id&limit=1`, {
    headers: { apikey: keys.service, authorization: `Bearer ${keys.service}`, 'accept-profile': 'screening_v2' },
  })).ok);

  run('api', process.execPath, ['--import', pathToFileURL(path.join(HERE, 'net-guard.mjs')).href, '--import', 'tsx', 'src/index.ts'], { cwd: API, env: apiEnv(keys) });
  run('web', process.execPath, [path.join(WEB, 'node_modules/vite/bin/vite.js'), '--config', 'e2e/vite.e2e.config.ts', '--host', '127.0.0.1', '--port', String(PORTS.web), '--strictPort'], {
    cwd: WEB,
    env: {
      ...system, VITE_API_BASE: origin(PORTS.api), VITE_SUPABASE_URL: origin(PORTS.gateway), VITE_SUPABASE_ANON_KEY: keys.anon, VITE_LIVEKIT_URL: 'ws://127.0.0.1:9',
      VITE_CSP_MODE: 'report-only', VITE_CSP_REPORT_ENDPOINT: '', VITE_SSO_PROVIDERS: '', VITE_CANDIDATE_WEBRTC_V2: 'true',
    },
  });

  // The sessions the browser starts from, as supabase-js keeps them after a Google sign-in.
  const sessions = Object.fromEntries(Object.entries(LOGINS).map(([who, login]) => {
    const token = accessToken(secret, login, origin(PORTS.gateway));
    const exp = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')).exp;
    return [who, {
      access_token: token, token_type: 'bearer', expires_in: exp - Math.floor(Date.now() / 1000), expires_at: exp, refresh_token: 'not-used-by-the-suite',
      user: { id: login.id, aud: 'authenticated', role: 'authenticated', email: login.email, app_metadata: { provider: 'google' }, user_metadata: { full_name: login.name }, created_at: new Date().toISOString() },
    }];
  }));
  const me = (who) => fetch(`${origin(PORTS.api)}/api/me`, { headers: { authorization: `Bearer ${sessions[who].access_token}` } });
  await until('the API', async () => (await me('admin')).ok);
  log('API answers a signed-in admin');
  // The list's read model is filled by the API's own background worker; production serves the list from it.
  await until('the Candidates read model', async () => (await (await me('admin')).json()).serverCandidateList === true, 180);
  await until('the web app', async () => (await fetch(origin(PORTS.web))).ok);
  writeFileSync(path.join(WORK, 'run.json'), JSON.stringify({ sessions }));

  // Listening here is what "ready" means to Playwright.
  http.createServer((_req, res) => { res.writeHead(200); res.end('ready'); }).listen(PORTS.ready, '127.0.0.1', () => log('ready'));
}

main().catch((error) => { console.error(`[stack] ${error.message}`); stop(1); });
