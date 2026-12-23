/**
 * The full-stack role suite: the real web app against the real API against a real PostgreSQL with every
 * migration. README.md says how to run it. `e2e/` next door is the fast suite with a pretend API; the two
 * share nothing but the Vite config.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, devices } from '@playwright/test';
import { PORTS, origin } from './stack/where.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ARTIFACTS = path.join(HERE, '.artifacts');

export default defineConfig({
  testDir: HERE,
  // Neither vitest (src/**/*.test.*) nor the e2e suite (*.e2e.ts) collects this name.
  testMatch: /.*\.fullstack\.ts$/,
  outputDir: path.join(ARTIFACTS, 'test-results'),
  // One database, one order: what the last tests change must not be seen by the first ones.
  workers: 1,
  fullyParallel: false,
  forbidOnly: Boolean(process.env.CI),
  retries: 0,
  timeout: 90_000,
  expect: { timeout: 20_000 },
  reporter: [['list'], ['json', { outputFile: path.join(ARTIFACTS, 'results.json') }]],
  use: {
    ...devices['Desktop Chrome'],
    viewport: { width: 1440, height: 900 },
    baseURL: origin(PORTS.web),
    locale: 'en-IN',
    timezoneId: 'Asia/Kolkata',
    reducedMotion: 'reduce',
    // The dev server's report-only policy flags Vite's own style tags; the policy has its own unit tests.
    bypassCSP: true,
    serviceWorkers: 'block',
    actionTimeout: 30_000,
    trace: 'retain-on-failure',
  },
  webServer: {
    command: 'node e2e-fullstack/stack/start.mjs',
    cwd: path.resolve(HERE, '..'),
    url: origin(PORTS.ready),
    // ROLE_SUITE_REUSE=1: use the stack you started yourself (quicker while writing tests).
    reuseExistingServer: process.env.ROLE_SUITE_REUSE === '1',
    timeout: 900_000,
    stdout: 'pipe',
    stderr: 'pipe',
  },
});
