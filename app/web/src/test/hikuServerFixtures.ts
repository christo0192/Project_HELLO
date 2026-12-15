/**
 * Ask Hiku (M047): server-shaped data for the reports slice (S7) and the go-live cards (S8), for the unit
 * tests and the e2e fake API alike. Every string is copied from the API, not from the web's own copy, so a
 * test fails when the page stops drawing what the server really sends:
 *   - reports: app/api/src/lib/hiku/report-messages.ts and reports.ts (`buildReportCard`, `buildReportPrint`);
 *   - digest: report-messages.ts `HIKU_DIGEST_TEXT` / `digestBody`, digest.ts (the card);
 *   - go-live: app/api/src/lib/hiku/go-live-messages.ts and tools/go-live-tools.ts (`previewEnable`);
 *   - dialler: app/api/src/lib/hiku/dialler-messages.ts and tools/dialler-tools.ts (`previewPause`,
 *     `previewResume`), on origin/feat/hiku-dialler.
 * No date here depends on today.
 */
import type { HikuDigestCard, HikuPendingCard, HikuReportCard, HikuReportPrint } from '../lib/hiku/types';

export const SERVER_REPORT_ID = '9b7e5d1f-4d66-4b9f-9a72-2e3f4a5b6c01';
export const SERVER_JOB_ID = '5e4d3c2b-1a09-4f8e-9d7c-6b5a4f3e2d01';

/** A job report as `buildReportCard` makes it: two blocks, a rate, a missing figure, a block with no as-of. */
export function serverReportCard(reportId: string = SERVER_REPORT_ID): HikuReportCard {
  return {
    type: 'report',
    report_id: reportId,
    title: 'Job report, 2026-12-08 to 2026-12-14',
    // S7 follow-up: the job's title as the server read it, and its id apart.
    scope: 'One job: Senior Backend Engineer - Payments Platform',
    scope_id: SERVER_JOB_ID,
    blocks: [
      {
        heading: 'Pipeline and verdicts',
        note: 'These figures use IST days. Verdict counts leave out candidates whose result is blocked from use.',
        as_of: 'Data as of 2026-12-14 09:30 (IST)',
        rows: [
          { label: 'Came in', value: 1240 },
          { label: 'Called', value: 120 },
          { label: 'Connected', value: 73 },
          { label: 'Scored by Christy', value: 61 },
          { label: 'Verdict Select', value: 18 },
          { label: 'Verdict Borderline', value: 'not available' },
        ],
      },
      {
        heading: 'Screening funnel',
        note: 'These figures use UTC days, not IST days. Verdict counts include candidates whose result is blocked from use.',
        as_of: 'Data as of: not available',
        rows: [
          { label: 'Candidates dialled', value: 120 },
          { label: 'Candidates reached', value: 73 },
          { label: 'Reached, of dialled', value: '61.0% (73 of 120)' },
          { label: 'Select, of scored', value: '29.5% (18 of 61)' },
        ],
      },
    ],
    exports: ['csv', 'print'],
  };
}

/** The same report's print export (`buildReportPrint`). */
export function serverReportPrint(reportId: string = SERVER_REPORT_ID): HikuReportPrint {
  const card = serverReportCard(reportId);
  return {
    report_id: reportId,
    kind: 'job_week',
    title: card.title,
    scope: card.scope,
    scope_id: card.scope_id,
    from: '2026-12-08',
    to: '2026-12-14',
    generated_at: '2026-12-14T04:05:00.000Z',
    lines: ['Prepared by HIKU on 2026-12-14 09:35 (IST) from HIKU data you may see.'],
    blocks: card.blocks,
    footer: 'Figures are counts from HIKU. Rates show the two counts they come from.',
  };
}

/** The CSV export's file name (`reportCsvFilename`). */
export function serverReportCsvFilename(reportId: string = SERVER_REPORT_ID): string {
  return `hiku-report-${reportId}.csv`;
}

/** A digest card and the body `digestBody` writes for it, word for word. */
export const SERVER_DIGEST_CARD: HikuDigestCard = {
  type: 'digest',
  items: [
    { code: 'dialler_halted', count: 1 },
    { code: 'ashby_operations_failed', count: 2 },
    { code: 'appointments_overdue', count: 3 },
    { code: 'hiku_actions_unresolved', count: 1 },
  ],
};
export const SERVER_DIGEST_BODY =
  "Today so far: Christy's calling is halted. 2 Ashby Live Jobs operations have failed. 3 Christy callbacks are overdue. 1 of my confirmed actions still have an unclear outcome. Ask me for details.";

/** go-live-messages.ts, the strings a card and an `already_done` answer carry. */
export const GO_LIVE = Object.freeze({
  enableTitle: 'Go live on an Ashby job',
  enableLabel: 'Go live',
  enableWho:
    'Christy calls candidates who reach that stage from now on. If this job was live before, Christy also resumes everyone she had already started on: first calls still waiting, retries, and booked callbacks. Others already waiting in the stage are only called if you import them on Live Jobs.',
  windowOpen: 'The calling window is open, so calls can start as soon as you confirm.',
  alreadyLive: 'That job is already live.',
  alreadyPaused: 'That job is already paused.',
});

/**
 * The go-live card for a resumed job (`previewEnable`: a paused mapping going live again), with all 13
 * facts, both lines and the extra material fields the server puts in the preview.
 */
export function serverGoLiveCard(over: { id: string; expiresAt: string; state?: HikuPendingCard['state'] }): HikuPendingCard {
  const preview = {
    title: GO_LIVE.enableTitle,
    facts: [
      { label: 'Agent', value: 'Senior Backend Engineer, Bengaluru (Go, Kafka, payments platform)' },
      { label: 'Bot type', value: 'Reactivation' },
      { label: 'Agent owner', value: 'Another staff member' },
      { label: 'Questions', value: '7' },
      { label: 'Scorecard', value: 'Set' },
      { label: 'Ashby job', value: 'Senior Backend Engineer - Payments Platform (Bengaluru, hybrid)' },
      { label: 'Ashby job id', value: 'f3b2c1d0-9e8f-4a7b-8c6d-5e4f3a2b1c0d' },
      { label: 'Stage that starts a call', value: 'The stage set on this mapping' },
      { label: 'Hello Christy stage in the job plan', value: 'Yes' },
      { label: 'Status now', value: 'Paused' },
      { label: 'After you confirm', value: 'Live' },
      { label: "Christy's calling halt", value: 'Off' },
      { label: 'Calling window', value: 'Open now (09:00 to 21:00 IST)' },
    ],
    lines: [GO_LIVE.enableWho, GO_LIVE.windowOpen],
    mapping_id: '2c1b0a9f-8e7d-4c6b-9a5f-4e3d2c1b0a01',
    mapping_status: 'paused',
    halted: false,
    phone_enabled: true,
  };
  return {
    id: over.id,
    tool: 'ashby.enable_mapping',
    label: GO_LIVE.enableLabel,
    // The server's preview carries material fields beyond title/facts/lines; the card ignores them.
    preview: preview as HikuPendingCard['preview'],
    preview_hash: 'sha256-go-live-resumed',
    expires_at: over.expiresAt,
    state: over.state ?? 'pending',
  };
}

/** dialler-messages.ts: the two dialler cards' strings. */
export const DIALLER = Object.freeze({
  haltTitle: "Halt all of Christy's calling",
  haltLabel: 'Halt all calls',
  resumeTitle: "Resume Christy's calling",
  resumeLabel: 'Resume calling',
  pauseEscalate: 'Calling is already halted; this raises the reason in force, so only that reason can clear it.',
  pauseEveryJob: "This stops new calls for every job at once, not one job. Lexy's AI interviews are not affected.",
  pauseInProgress: 'A call already in progress carries on to its end. First calls and retries wait, and are dialled after the halt is cleared.',
  pauseReconnect:
    'If a call drops while calling is halted, it is reconnected only if the halt is cleared within about 30 minutes; after that the call is closed and scored as it stands.',
  pauseCallbacks:
    "A booked callback whose time passes while calling is halted is dialled after the halt is cleared that day; once the day's calling window closes it is marked missed and the person goes back into the queue for an ordinary call.",
  pauseOwnerTest: 'An owner test call that is already set up can still go through an operator pause.',
  pauseClear: 'Only an admin can clear the halt, by naming its reason.',
  resumeEveryJob: 'This lets Christy call again for every live job at once. Paused jobs stay paused.',
  resumeWho:
    "Christy then calls everyone already due, shortly: first calls, retries, reconnects and booked callbacks, a few at a time. First calls and retries stay within the day's dial limit.",
  resumeOwnerTest:
    'If an owner test call is set up right now, clearing the halt stops it from being placed, and other calls wait until that set-up expires (up to 10 minutes).',
  windowClosed: 'The calling window is closed right now; calls start when it opens at 09:00 IST.',
});

/**
 * The halt card at its longest: all seven lines (`previewPause` puts the escalation line first, then the
 * four halt lines, the owner-test line and the clearing line; the server builds the escalation line and
 * the owner-test line in different cases, so seven is the most a card can be asked to hold).
 */
export function serverHaltCard(over: { id: string; expiresAt: string }): HikuPendingCard {
  return {
    id: over.id,
    tool: 'dialler.pause_all',
    label: DIALLER.haltLabel,
    preview: {
      title: DIALLER.haltTitle,
      facts: [
        { label: 'Halt reason', value: 'Emergency stop' },
        { label: 'Calling now', value: 'Halted' },
        { label: 'After you confirm', value: 'Halted, reason raised to Emergency stop' },
        { label: 'Calls in progress right now', value: '3' },
        { label: 'In the queue, all jobs (includes paused jobs and people not due yet)', value: 'about 240 (read at 10:12 IST)' },
      ],
      lines: [
        DIALLER.pauseEscalate,
        DIALLER.pauseEveryJob,
        DIALLER.pauseInProgress,
        DIALLER.pauseReconnect,
        DIALLER.pauseCallbacks,
        DIALLER.pauseOwnerTest,
        DIALLER.pauseClear,
      ],
    },
    preview_hash: 'sha256-halt-all',
    expires_at: over.expiresAt,
    state: 'pending',
  };
}

/** The resume card (`previewResume`, window closed): it lasts two minutes. */
export function serverResumeCard(over: { id: string; expiresAt: string }): HikuPendingCard {
  return {
    id: over.id,
    tool: 'dialler.resume',
    label: DIALLER.resumeLabel,
    preview: {
      title: DIALLER.resumeTitle,
      facts: [
        { label: 'Halt in force', value: 'Operator pause' },
        { label: 'Calling now', value: 'Halted' },
        { label: 'After you confirm', value: 'Running' },
        { label: 'In the queue, all jobs (includes paused jobs and people not due yet)', value: 'about 240 (read at 10:12 IST)' },
        { label: 'Calls in progress right now', value: '0' },
        { label: 'Calling window', value: 'Closed now (opens 09:00 IST)' },
      ],
      lines: [DIALLER.resumeEveryJob, DIALLER.resumeWho, DIALLER.resumeOwnerTest, DIALLER.windowClosed],
    },
    preview_hash: 'sha256-resume',
    expires_at: over.expiresAt,
    state: 'pending',
  };
}

/** go-live-messages.ts `HIKU_GO_LIVE_LINES.pauseChristy` and the pause card's title and label. */
export const PAUSE = Object.freeze({
  title: 'Pause calls for an Ashby job',
  label: 'Pause calls',
  christy:
    'Christy stops starting new calls for this job. A call already in progress carries on. Retries and booked callbacks are held, not cancelled: a callback whose time passes while paused is missed, and all of them are dialled when the job goes live again.',
});

/** The pause card for a live Christy job (`previewPause` in tools/go-live-tools.ts). */
export function serverPauseCard(over: { id: string; expiresAt: string }): HikuPendingCard {
  return {
    id: over.id,
    tool: 'ashby.pause_mapping',
    label: PAUSE.label,
    preview: {
      title: PAUSE.title,
      facts: [
        { label: 'Ashby job', value: 'Senior Backend Engineer - Payments Platform (Bengaluru, hybrid)' },
        { label: 'Ashby job id', value: 'f3b2c1d0-9e8f-4a7b-8c6d-5e4f3a2b1c0d' },
        { label: 'Screening', value: "Christy's phone screening" },
        { label: 'Agent', value: 'Senior Backend Engineer, Bengaluru (Go, Kafka, payments platform)' },
        { label: 'Status now', value: 'Live' },
        { label: 'After you confirm', value: 'Paused' },
        { label: 'Reason', value: 'Too many calls' },
      ],
      lines: [PAUSE.christy],
    },
    preview_hash: 'sha256-pause',
    expires_at: over.expiresAt,
    state: 'pending',
  };
}
