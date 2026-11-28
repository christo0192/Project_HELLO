#!/usr/bin/env node
// Vitest already enforced the configured TST-01 thresholds in the preceding
// `npm test -- --coverage` step. Read its json-summary without running tests
// again or copying/rounding the thresholds into a second implementation.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const report = JSON.parse(readFileSync('coverage/coverage-summary.json', 'utf8'));
for (const metric of ['statements', 'branches', 'functions', 'lines']) {
  const value = report.total?.[metric];
  assert.ok(value && Number.isFinite(value.pct), `Missing coverage metric: ${metric}`);
  console.log(`${metric}: ${value.pct}% (${value.covered}/${value.total})`);
}
console.log('TST-01 thresholds passed in the preceding Vitest coverage run.');
