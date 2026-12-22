/**
 * Shared HOISTED api mock for Mission Control tests.
 *
 * vi.hoisted guarantees the mock exists before any static import of the
 * mocked api module (the same pattern as DashboardPage.test). The hoisted
 * value is assigned to a normal const and re-exported (a hoisted binding
 * itself cannot be exported). Every test file registers
 * `vi.mock('../../../api', () => ({ api: missionApi.api, ApiError:
 * missionApi.ApiError }))` and configures the fns it needs in beforeEach.
 */
import { vi } from 'vitest';

const hoisted = vi.hoisted(() => {
  class ApiError extends Error {
    status: number;
    constructor(message: string, status: number) {
      super(message);
      this.name = 'ApiError';
      this.status = status;
    }
  }

  const fns = {
    getMe: vi.fn(),
    status: vi.fn(),
    listAdminSessions: vi.fn(),
    listAdminAllowlist: vi.fn(),
    addAdminAllowlistEntry: vi.fn(),
    updateAdminAllowlistEntry: vi.fn(),
    handoverAdminAllowlistRecords: vi.fn(),
    listAdminQuotas: vi.fn(),
    createQuotaPolicy: vi.fn(),
    updateQuotaPolicy: vi.fn(),
    listAdminAudit: vi.fn(),
    toggleMaintenance: vi.fn(),
    overrideSession: vi.fn(),
    // The operator halt in the page header (OperatorHaltControl).
    getPhoneHealth: vi.fn(),
    setPhoneHalt: vi.fn(),
    clearPhoneHalt: vi.fn(),
    // The R1 section (usage tiles and allocation).
    getR1Usage: vi.fn(),
    getR1Settings: vi.fn(),
    // The Stages section (M031 Ashby stage catalogue).
    listAshbyStageCatalog: vi.fn(),
    refreshAshbyStageCatalog: vi.fn(),
    labelAshbyStage: vi.fn(),
    // The Overview's Ashby sync line (M045 S1w).
    getAshbyHealth: vi.fn(),
    // The Overview's LiveKit Cloud usage card (0232). Answers an ok, below-70% month by default.
    getLiveKitUsage: vi.fn(),
  };

  /** The default LiveKit usage answer: ok, both meters below the 70% line. */
  const livekitUsageOk = () =>
    Promise.resolve({
      state: 'ok',
      month_start: '2026-12-01',
      computed_at: '2026-12-10T12:00:00.000Z',
      plan_label: 'ship',
      warn_percent: 70,
      alert_percent: 90,
      level: 'ok',
      worst_meter: 'sip',
      webrtc: { used_minutes: 5113, phone_minutes: 5113, browser_minutes: 0, allowance_minutes: 150000, percent: 3.4, projected_percent: 10.5 },
      sip: { used_minutes: 2942, allowance_minutes: 5000, percent: 58.8, projected_percent: 85.3 },
      cloud_calls: 4583,
      live_calls: 0,
      startup_seconds: 19,
    });

  const api = {
    getMe: fns.getMe,
    status: fns.status,
    listAdminSessions: fns.listAdminSessions,
    listAdminAllowlist: fns.listAdminAllowlist,
    addAdminAllowlistEntry: fns.addAdminAllowlistEntry,
    updateAdminAllowlistEntry: fns.updateAdminAllowlistEntry,
    handoverAdminAllowlistRecords: fns.handoverAdminAllowlistRecords,
    listAdminQuotas: fns.listAdminQuotas,
    createQuotaPolicy: fns.createQuotaPolicy,
    updateQuotaPolicy: fns.updateQuotaPolicy,
    listAdminAudit: fns.listAdminAudit,
    toggleMaintenance: fns.toggleMaintenance,
    overrideSession: fns.overrideSession,
    getPhoneHealth: fns.getPhoneHealth,
    setPhoneHalt: fns.setPhoneHalt,
    clearPhoneHalt: fns.clearPhoneHalt,
    getR1Usage: fns.getR1Usage,
    getR1Settings: fns.getR1Settings,
    listAshbyStageCatalog: fns.listAshbyStageCatalog,
    refreshAshbyStageCatalog: fns.refreshAshbyStageCatalog,
    labelAshbyStage: fns.labelAshbyStage,
    getAshbyHealth: fns.getAshbyHealth,
    // A test may configure fns.getLiveKitUsage; left unconfigured (or reset) it answers the ok month.
    getLiveKitUsage: (...args: unknown[]) =>
      (fns.getLiveKitUsage as (...a: unknown[]) => unknown)(...args) ?? livekitUsageOk(),
  };

  return { api, fns, ApiError };
});

export const missionApi = hoisted;
export const apiFns = hoisted.fns;
