/**
 * The API's modules load in real Node, whichever is entered first. On 2026-12-17 a new import made
 * runtime-workers.ts load before runtime-health.ts, which import each other: the server crashed at
 * startup ("Cannot access 'ASHBY_INGESTION_QUEUE' before initialization") while every test passed,
 * because vitest's own module loader does not fail on such a cycle. So this one runs `node`.
 */
import { describe, it, expect } from 'vitest';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const API = fileURLToPath(new URL('../../', import.meta.url));
const run = promisify(execFile);

describe('the API loads in real Node', () => {
  it.each([
    'app.ts', // what index.ts imports first
    'routes/candidates.ts',
    'integrations/ashby/runtime-workers.ts',
    'integrations/ashby/runtime-health.ts',
    'integrations/ashby/runtime.ts',
    // Calibration slice 2: the continuous engine's new modules, each entered first.
    'lib/hiku/continuous-engine.ts',
    'lib/hiku/turn-client.ts',
    'lib/hiku/session-store.ts',
    'lib/hiku/scripted-turn-driver.ts',
    'lib/hiku/runtime.ts',
    // Lexy vision (0219): the utterance route and the assessment, each entered first.
    'routes/r1-integrity-utterances.ts',
    'services/r1-assessment.ts',
    // M057 Bot knowledge: the route, the save-time check (it imports a route module) and Try it, each first.
    'routes/whatsapp-knowledge.ts',
    'integrations/whatsapp/knowledge-check.ts',
    'integrations/whatsapp/knowledge-try.ts',
    // M067 Sources: the route, the reading queue, the reader and the daily check, each first.
    'routes/whatsapp-sources.ts',
    'integrations/whatsapp/source-queue.ts',
    'integrations/whatsapp/source-reader.ts',
    'integrations/whatsapp/source-watch.ts',
    'integrations/whatsapp/runtime.ts',
  ])('%s', async (entry) => {
    const { stdout } = await run(process.execPath,
      ['--import', 'tsx', '--input-type=module', '-e', `await import('./src/${entry}'); console.log('loaded'); process.exit(0);`],
      { cwd: API, timeout: 90_000, env: { ...process.env, SUPABASE_URL: 'http://127.0.0.1:9', SUPABASE_SERVICE_ROLE_KEY: 'x' } });
    expect(stdout).toContain('loaded');
  }, 100_000);
});
