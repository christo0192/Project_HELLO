/**
 * Ask Hiku: the registry of ready-made reports. One entry per report; tools/ready-report-tools.ts turns each
 * into a tool. See ready-reports/types.ts for how to add one.
 */

import { dailyFunnelReport } from './daily-funnel.js';
import type { HikuReadyReport } from './types.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const HIKU_READY_REPORTS: readonly HikuReadyReport<any>[] = Object.freeze([dailyFunnelReport]);
