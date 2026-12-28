/**
 * API surface for the Maya Screen recruiter dashboard.
 *
 * All requests are routed through `apiClient` which attaches the
 * Supabase bearer access token from the in-memory session.  No token
 * copy is stored in localStorage/sessionStorage/cookies by this module.
 *
 * 401 responses dispatch an `auth:unauthorized` custom event that the
 * AuthProvider listens for to clear the session and force re-login.
 */

import { apiClient, ApiError } from './lib/api-client';
import type {
  AdminAllowlistAddInput,
  AdminAllowlistAddResponse,
  AdminAllowlistHandoverInput,
  AdminAllowlistHandoverResponse,
  AdminAllowlistListResponse,
  AdminAllowlistUpdateInput,
  AdminAllowlistUpdateResponse,
  AshbyMappingInput,
  AshbyMappingCreated,
  AshbyJobsResponse,
  AshbyMcHealthResponse,
  AshbyMcMappingsResponse,
  AshbyMcWorkflowsResponse,
  AshbyMcActionResponse,
  AshbyMcArchiveResponse,
  AshbyManualInviteResponse,
  AshbyFeedbackFormResponse,
  AshbyScorecardBindingPreviewResponse,
  AshbyCandidateWorkflowResponse,
  HikuReviewResponse,
  AdminMaintenanceInput,
  AdminAuditListResponse,
  AdminMember,
  AdminMemberUpdateInput,
  AdminSessionListResponse,
  AdminSessionOverrideInput,
  FunnelSummaryResponse,
  FunnelFailuresResponse,
  FunnelCandidatesResponse,
  FunnelRefreshResponse,
  AppealCreateInput,
  AppealCreateResponse,
  AppealGrantResult,
  AppealListResponse,
  AppealReviewInput,
  Assessment,
  Candidate,
  CandidateConsentStatus,
  CandidateConsentStatusInput,
  CandidateConsentSubmitInput,
  CandidateConsentSubmitResponse,
  CandidateConsentTemplate,
  CandidatePreflightResult,
  CandidateDetail,
  CandidatePhoneAttemptsResponse,
  CandidateAshbyJob,
  CandidatesSummary,
  CandidateInviteExchangeResponse,
  CandidateInviteResult,
  ConsentCheckResponse,
  ConsentSubmitInput,
  ConsentSubmitResponse,
  ConsentStatusResponse,
  ConsentTemplateResponse,
  ConsentType,
  ConsentWithdrawInput,
  ConsentWithdrawResponse,
  HealthResult,
  MeResponse,
  Note,
  NoteAnchor,
  NoteListResponse,
  NotificationIntentListResponse,
  PublicStatus,
  QuotaPolicyInput,
  QuotaPolicyListResponse,
  QuotaPolicyMutationResponse,
  RecordingDownloadResponse,
  Role,
  RoleDeleteResult,
  RoleInput,
  PhoneAppointmentCancelInput,
  PhoneAppointmentCreateInput,
  PhoneAppointmentPatchInput,
  PhoneAppointmentWriteResponse,
  PhoneCalendarResponse,
  PhoneCancelResponse,
  PhoneCandidateAppointmentCreateInput,
  PhoneCandidateAppointmentPatchInput,
  PhoneHaltClearResponse,
  PhoneHaltInput,
  PhoneHaltResponse,
  PhoneHaltStateResponse,
  PhoneHealthResponse,
  PhoneRescreenInput,
  PhoneRescreenResponse,
  PhoneScreeningsResponse,
  PhoneVerificationInput,
  PhoneVerificationResponse,
  PhoneSlotsResponse,
  PutRoleScorecardInput,
  RedistributeWeightsInput,
  RedistributeWeightsResponse,
  RoleScorecardResponse,
  ScorecardMetricCreateInput,
  ScorecardMetricDraft,
  ScorecardMetricDraftInput,
  ScorecardMetricTemplate,
  ScorecardMetricUpdateInput,
  SessionDetail,
  StartLiveKitResult,
  StartScreeningResult,
  StatusTransitionResponse,
  TurnResult,
  UploadResumeResult,
  RoleDraftJob,
  RoleQuestionPartsEntry,
  ReviewMark,
} from './types';
import type {
  R1AvailabilityResponse,
  R1CancelPendingRejectResponse,
  R1OkResponse,
  R1RecordingPlayback,
  R1ReissueResponse,
  R1ReviewMark,
  R1ReviewResponse,
  R1QueueQuery,
  R1QueueResponse,
  R1RoundsResponse,
  R1SendInput,
  R1SendResponse,
  R1SettingsPatch,
  R1SettingsResponse,
  R1UsageResponse,
} from './lib/r1-types';
import type { LiveKitUsageResponse } from './lib/livekitUsage';
import type { TaPendingAgentRun, TaPendingAgentRunCreated, TaPendingAgentStatus } from './lib/ta-pending-agent-types';
import type {
  AshbyStageCatalogRefreshResponse,
  AshbyStageCatalogResponse,
  AshbyStageMilestone,
  AshbyStageMilestoneUpdateResponse,
} from './lib/ashby-stages';
import { readIntegrityFrame, readIntegrityReviewSaved, readR1Integrity } from './lib/r1-integrity';
import type { IntegrityDecision } from './lib/r1-integrity';
import type {
  HikuArchiveResponse,
  HikuRenameResponse,
  HikuRatingResponse,
  HikuRatingValue,
  HikuCancelResponse,
  HikuConfirmInput,
  HikuConversationDetailResponse,
  HikuConfirmResponse,
  HikuConversationListResponse,
  HikuCreateConversationInput,
  HikuCreateConversationResponse,
  HikuDeclineResponse,
  HikuDigestOptInResponse,
  HikuDigestResponse,
  HikuEventsResponse,
  HikuHealthResponse,
  HikuPictureUploadResponse,
  HikuProgressResponse,
  HikuDocumentResponse,
  HikuReportPrintResponse,
  HikuReportResponse,
  HikuSendMessageInput,
  HikuSendMessageResponse,
  HikuUploadResponse,
} from './lib/hiku/types';
import {
  r1MeetBookingsPath,
  r1MeetStaffTrialBody,
  r1MeetStaffTrialPath,
  readR1MeetBookings,
  readR1MeetStaffTrialAnswer,
} from './lib/r1-meet-bookings';
import type { R1MeetBookingsQuery } from './lib/r1-meet-bookings';
import type {
  BucketColour,
  BucketCreateResponse,
  BucketForCandidate,
  BucketListResponse,
  BucketMark,
  BucketMembersResponse,
  BucketMessage,
  BucketNotificationsResponse,
  BucketOpenResponse,
  BucketShare,
  BucketThreadResponse,
  Bucket,
} from './lib/buckets-types';
import { parseCandidateWhatsapp, parseWhatsappThreads, type WhatsappThread } from './lib/whatsapp';
import type {
  LexyEligibleList,
  LexyInviteResponse,
  LexyTestNumbersResponse,
  WhatsappAnswerBot,
  WhatsappAnswerList,
  WhatsappAnswerWrite,
  WhatsappAnswerWriteResponse,
  WhatsappBookSwitchRequest,
  WhatsappNaturalSwitchRequest,
  WhatsappConversation,
  WhatsappConversationList,
  WhatsappOverview,
  WhatsappQuestionList,
  WhatsappSwitchName,
  WhatsappSwitchResponse,
} from './lib/whatsapp-staff-types';
import type {
  WhatsappStaffHandbackResult,
  WhatsappStaffReplyRequest,
  WhatsappStaffReplySendResult,
  WhatsappStaffReplySettings,
  WhatsappStaffReplyState,
  WhatsappStaffReplySwitchResult,
} from './lib/whatsapp-staff-reply-types';
import type {
  KnowledgeCheckBody,
  KnowledgeCheckResult,
  KnowledgeHistory,
  KnowledgeItemEdit,
  KnowledgeItemList,
  KnowledgeItemResponse,
  KnowledgeItemWrite,
  KnowledgeOverview,
  KnowledgeQuestionList,
  KnowledgeQuestionWords,
  KnowledgeSettings,
  KnowledgeSettingsWrite,
  KnowledgeTryRequest,
  KnowledgeTryResponse,
} from './lib/bot-knowledge-types';
import type { SourceBot, SourceDetail, SourceList, SourceRow, SourceSwitches } from './lib/bot-sources-types';

export { ApiError };

const request = apiClient.request;

export const api = {
  health: () => request<HealthResult>('/api/health'),

  // Phase 9: bounded public status + authoritative /api/me
  status: () => request<PublicStatus>('/api/status'),
  getMe: () => request<MeResponse>('/api/me'),

  // Roles
  listRoles: () => request<Role[]>('/api/roles'),
  /**
   * Ask Hiku — START a drafting job. Returns as soon as the row exists.
   *
   * Three short calls instead of one ten-minute stream: the work outlives the
   * request, so a refresh picks it back up and a proxy idle timeout cannot
   * destroy it.
   */
  startRoleDraft: (jobRole: string) =>
    request<RoleDraftJob>('/api/roles/draft', {
      method: 'POST',
      body: JSON.stringify({ job_role: jobRole }),
    }),
  /**
   * The caller's live drafting job, if any.
   *
   * What a reload asks. The job id lives in component state and nowhere else,
   * so without this a refresh abandoned a running job that kept billing and
   * whose result no endpoint could name.
   */
  getActiveRoleDraft: () =>
    request<{ active: RoleDraftJob | null }>('/api/roles/draft'),
  getRoleDraft: (id: string) => request<RoleDraftJob>(`/api/roles/draft/${id}`),
  /** Stops the v4-pro spending, not just the spinner. */
  cancelRoleDraft: (id: string) =>
    request<{ cancelled: boolean }>(`/api/roles/draft/${id}/cancel`, { method: 'POST' }),
  /**
   * Rewrite one question so the phone gate will read it aloud.
   *
   * Synchronous, unlike drafting: one short sentence, one short generation,
   * no job row to poll. A 422 means the model tried twice and could not — the
   * caller shows that message rather than treating it as an outage.
   */
  /**
   * The parts the phone bot listens for under each question (read-only). An
   * empty list (switch off, not readable) means the editor shows nothing.
   */
  getRoleQuestionParts: (id: string) =>
    request<{ questions: RoleQuestionPartsEntry[] }>(`/api/roles/${id}/question-parts`),
  rephraseQuestion: (question: string) =>
    request<{ question: string }>('/api/roles/questions/rephrase', {
      method: 'POST',
      body: JSON.stringify({ question }),
    }),
  /**
   * "Shorten with Ask Hiku": the job description rewritten to at most 1,500
   * characters from its own facts. Writes nothing; a 422 carries a plain
   * message, and the caller leaves the person's text as it was.
   */
  shortenJobDescription: (jd: string, title?: string) =>
    request<{ jd: string; dropped_numbers?: string[] }>('/api/roles/jd/shorten', {
      method: 'POST',
      body: JSON.stringify(title && title.trim() ? { jd, title: title.trim().slice(0, 200) } : { jd }),
    }),
  /**
   * Remove a role. ARCHIVES it when candidates or sessions reference it.
   *
   * The caller must tell the operator WHICH happened — "gone from the list"
   * looks identical either way, and the difference decides whether they can
   * expect to find it again.
   */
  deleteRole: (id: string) =>
    request<RoleDeleteResult>(`/api/roles/${id}`, { method: 'DELETE' }),
  getRole: (id: string) => request<Role>(`/api/roles/${id}`),
  /** 0169: copy an agent (questions, scorecard, bot type; never its Ashby job links). */
  duplicateRole: (id: string) =>
    request<Role>(`/api/roles/${id}/duplicate`, { method: 'POST', body: JSON.stringify({}) }),
  /** 0169: archive an agent (refused with the server's sentence while a live Ashby job uses it). */
  archiveRole: (id: string) =>
    request<{ outcome: 'archived' }>(`/api/roles/${id}/archive`, { method: 'POST', body: JSON.stringify({}) }),
  createRole: (body: RoleInput) =>
    request<Role>('/api/roles', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  // `is_active` is not on the form (RoleInput): only Reactivate sends it.
  updateRole: (id: string, body: Partial<RoleInput> & { is_active?: boolean }) =>
    request<Role>(`/api/roles/${id}`, {
      method: 'PUT',
      body: JSON.stringify(body),
    }),

  // Resumes / candidates
  uploadResume: (file: File, roleId?: string) => {
    const form = new FormData();
    form.append('file', file);
    if (roleId) form.append('role_id', roleId);
    return request<UploadResumeResult>('/api/resumes', {
      method: 'POST',
      body: form,
    });
  },
  listCandidates: (roleId?: string) =>
    request<Candidate[]>(
      `/api/candidates${roleId ? `?role_id=${encodeURIComponent(roleId)}` : ''}`,
    ),
  getCandidate: (id: string) =>
    request<CandidateDetail>(`/api/candidates/${id}`),
  requestCandidatePhoneCall: (id: string) =>
    request<{ ok: true; status: 'requested' | 'already_requested' }>(
      `/api/candidates/${id}/phone-call`,
      { method: 'POST', body: JSON.stringify({ confirm: true }) },
    ),
  // 0114 (C8): lift a same-role duplicate-application hold. The server
  // resolves the held engagement from the candidate; nothing dials here.
  releaseCandidatePhoneDuplicateHold: (id: string) =>
    request<{ ok: true; status: 'released'; engagement_id: string; prerequisite_status: string | null }>(
      `/api/candidates/${encodeURIComponent(id)}/phone/release-duplicate-hold`,
      { method: 'POST', body: JSON.stringify({ confirm: true }) },
    ),
  getCandidatePhoneScreenings: (id: string) =>
    request<PhoneScreeningsResponse>(`/api/candidates/${encodeURIComponent(id)}/phone-cycles`),
  scheduleCandidatePhoneAppointment: (id: string, body: PhoneCandidateAppointmentCreateInput) =>
    request<PhoneAppointmentWriteResponse>(`/api/candidates/${encodeURIComponent(id)}/phone-appointments`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  rescheduleCandidatePhoneAppointment: (id: string, appointmentId: string, body: PhoneCandidateAppointmentPatchInput) =>
    request<PhoneAppointmentWriteResponse>(
      `/api/candidates/${encodeURIComponent(id)}/phone-appointments/${encodeURIComponent(appointmentId)}`,
      { method: 'PATCH', body: JSON.stringify(body) },
    ),
  cancelCandidatePhoneAppointment: (id: string, appointmentId: string, body: PhoneAppointmentCancelInput) =>
    request<PhoneCancelResponse>(
      `/api/candidates/${encodeURIComponent(id)}/phone-appointments/${encodeURIComponent(appointmentId)}`,
      { method: 'DELETE', body: JSON.stringify(body) },
    ),
  requestPhoneRescreen: (id: string, body: PhoneRescreenInput) =>
    request<PhoneRescreenResponse>(`/api/candidates/${encodeURIComponent(id)}/phone-rescreens`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  verifyCandidatePhone: (id: string, body: PhoneVerificationInput) =>
    request<PhoneVerificationResponse>(
      `/api/candidates/${encodeURIComponent(id)}/phone-number-verification`,
      { method: 'POST', body: JSON.stringify(body) },
    ),
  getCandidatesSummary: () =>
    request<CandidatesSummary>('/api/candidates/summary'),
  /** The non-archived Ashby jobs the Candidates page filters by (viewer+). */
  listCandidateAshbyJobs: () =>
    request<{ jobs: CandidateAshbyJob[] }>('/api/candidates/ashby-jobs'),

  // ── R1 (WebRTC sales role-play): HR side ────────────────────────
  // Sends and lifecycle actions need interviewer or above;
  // reads need viewer. Settings and usage are admin-only. The API re-checks
  // the role on every request regardless of what is sent here.
  // `sendR1Round` and `reissueR1Round` return the candidate's join URL
  // exactly once: callers must hold it in memory only, never persist it.
  getR1Availability: () =>
    request<R1AvailabilityResponse>('/api/interview-rounds/availability'),
  listR1Rounds: (candidateId: string) =>
    request<R1RoundsResponse>(
      `/api/candidates/${encodeURIComponent(candidateId)}/interview-rounds`,
    ),
  // The queue, one server page at a time. The API applies the candidate-access rule, so the rows and
  // the total are only ever what this person may see. A search is a candidate's name, which goes in no
  // URL, so it travels in the body of a POST.
  listR1Queue: ({ view, sort, page, pageSize, search, includeDryRuns }: R1QueueQuery = {}) => {
    const params = new URLSearchParams();
    if (view) params.set('view', view);
    if (sort) params.set('sort', sort);
    if (page) params.set('page', String(page));
    if (pageSize) params.set('page_size', String(pageSize));
    if (includeDryRuns) params.set('dry_runs', 'include');
    const query = params.toString();
    const suffix = query ? `?${query}` : '';
    return search
      ? request<R1QueueResponse>(`/api/interview-rounds/search${suffix}`, { method: 'POST', body: JSON.stringify({ q: search }) })
      : request<R1QueueResponse>(`/api/interview-rounds${suffix}`);
  },
  sendR1Round: (candidateId: string, body: R1SendInput) =>
    request<R1SendResponse>(
      `/api/candidates/${encodeURIComponent(candidateId)}/interview-rounds`,
      { method: 'POST', body: JSON.stringify(body) },
    ),
  cancelR1Round: (roundId: string) =>
    request<R1OkResponse>(`/api/interview-rounds/${encodeURIComponent(roundId)}/cancel`, {
      method: 'POST',
    }),
  reissueR1Round: (roundId: string) =>
    request<R1ReissueResponse>(`/api/interview-rounds/${encodeURIComponent(roundId)}/reissue`, {
      method: 'POST',
    }),
  grantR1Retake: (roundId: string) =>
    request<R1OkResponse>(
      `/api/interview-rounds/${encodeURIComponent(roundId)}/grant-retake`,
      { method: 'POST' },
    ),
  // One attempt's recording: a GET (viewers may not POST), so every staff role can mint. The answer
  // is always 200 with a `state` for the expected conditions (still recording, failed, deleted);
  // only access, throttling and storage trouble are errors. URLs are short-lived: mint on an
  // explicit action, never on mount, and never log or render one.
  getR1Recording: (roundId: string, sessionId: string) =>
    request<R1RecordingPlayback>(
      `/api/interview-rounds/${encodeURIComponent(roundId)}/recording?session_id=${encodeURIComponent(sessionId)}`,
    ),
  // One round as a reviewer sees it. Carries no link: a recording is minted by `getR1Recording`.
  getR1Review: (roundId: string) =>
    request<R1ReviewResponse>(`/api/interview-rounds/${encodeURIComponent(roundId)}/review`),
  // The R1 bookings over Google Meet a person may see. Read through the strict reader: an answer that
  // is not in the contract shape is refused, and `meet_enabled: false` (Meet is off) is an empty page.
  listR1MeetBookings: (query: R1MeetBookingsQuery = {}) =>
    request<unknown>(r1MeetBookingsPath(query)).then(readR1MeetBookings),
  // M044: a round's integrity observations (staff only; never on the shared-viewer allow-list). Read
  // through the strict reader: a route the API does not have yet reads as absent, never as a crash.
  getR1Integrity: (roundId: string) =>
    request<unknown>(`/api/interview-rounds/${encodeURIComponent(roundId)}/integrity`).then(readR1Integrity),
  // One evidence still: a signed URL that lives for minutes. Minted on a click, never on mount, and
  // never logged, stored or rendered as text.
  getR1IntegrityFrame: (roundId: string, flagId: string, n: number) =>
    request<unknown>(
      `/api/interview-rounds/${encodeURIComponent(roundId)}/integrity/flags/${encodeURIComponent(flagId)}/frames/${encodeURIComponent(String(n))}`,
    ).then(readIntegrityFrame),
  saveR1IntegrityReview: (roundId: string, flagId: string, body: { decision: IntegrityDecision; note: string }) =>
    request<unknown>(
      `/api/interview-rounds/${encodeURIComponent(roundId)}/integrity/flags/${encodeURIComponent(flagId)}/review`,
      { method: 'POST', body: JSON.stringify(body) },
    ).then(readIntegrityReviewSaved),
  /** M044 S01, interviewer and up: mark or unmark a Meet booking as a staff trial; answers the booking now. */
  setR1MeetStaffTrial: (bookingId: string, staffTrial: boolean) =>
    request<unknown>(r1MeetStaffTrialPath(bookingId), { method: 'PUT', body: r1MeetStaffTrialBody(staffTrial) })
      .then(readR1MeetStaffTrialAnswer),
  cancelR1PendingReject: (roundId: string) =>
    request<R1CancelPendingRejectResponse>(
      `/api/interview-rounds/${encodeURIComponent(roundId)}/cancel-pending-reject`,
      { method: 'POST' },
    ),
  getR1Settings: () => request<R1SettingsResponse>('/api/admin/r1/settings'),
  updateR1Settings: (patch: R1SettingsPatch) =>
    request<R1SettingsResponse>('/api/admin/r1/settings', {
      method: 'PUT',
      body: JSON.stringify(patch),
    }),
  getR1Usage: () => request<R1UsageResponse>('/api/admin/r1/usage'),
  /** 0232, admin only: month-to-date LiveKit Cloud usage against the plan allowances (read only). */
  getLiveKitUsage: () => request<LiveKitUsageResponse>('/api/admin/livekit-usage'),

  // Screening
  startScreening: (candidateId: string) =>
    request<StartScreeningResult>('/api/screening/start', {
      method: 'POST',
      body: JSON.stringify({ candidate_id: candidateId }),
    }),
  startLiveKitScreening: (candidateId: string) =>
    request<StartLiveKitResult>('/api/livekit/start', {
      method: 'POST',
      body: JSON.stringify({ candidate_id: candidateId }),
    }),
  issueLiveKitInvite: (candidateId: string, sessionId: string) =>
    request<CandidateInviteResult>('/api/livekit/invite', {
      method: 'POST',
      body: JSON.stringify({ candidate_id: candidateId, session_id: sessionId }),
    }),
  exchangeCandidateInvite: (token: string) =>
    // 200 → full CandidateInviteExchangeResult (join token). 202 → a
    // {status:'preparing'} body when on-demand orchestration could not confirm a
    // ready worker (design §2.3b B-i); the invite is not consumed, so the caller
    // shows "Preparing your interview…" and retries.
    request<CandidateInviteExchangeResponse>('/api/livekit/exchange', {
      method: 'POST',
      body: JSON.stringify({ token }),
    }),
  candidateLiveKitPreflight: (inviteToken: string) =>
    request<CandidatePreflightResult>('/api/livekit/preflight', {
      method: 'POST',
      body: JSON.stringify({ invite_token: inviteToken }),
    }),
  /**
   * Signal that the candidate's screening is over.
   *
   * `keepalive: true` is a MITIGATION, not the mechanism. A browser that is
   * being torn down (tab close, navigation, backgrounded mobile app) will
   * cancel an ordinary in-flight fetch, and this call was the only thing that
   * completed the session and finalized the recording from the client side.
   * `keepalive` lets the request survive the unload.
   *
   * It is explicitly not load-bearing: the server-side convergence path (the
   * 0038 terminal-transition trigger + finalize worker + sweeper) must remain
   * correct with this call deleted entirely, and the API suite asserts exactly
   * that. Treat this as shortening the common-case latency, never as the
   * reason the recording converges.
   */
  completeCandidateScreening: (sessionId: string, grantToken: string) =>
    request<{
      status: string;
      recording_status?: 'ready' | 'fallback_required' | 'pending';
    }>(`/api/livekit/${sessionId}/complete`, {
      method: 'POST',
      headers: { 'x-grant-token': grantToken },
      keepalive: true,
    }),
  uploadCandidateRecording: (sessionId: string, grantToken: string, blob: Blob) => {
    const form = new FormData();
    form.append('file', blob, 'screening.webm');
    return request<{ ok: true; object_key: string; sha256: string }>(
      `/api/livekit/${sessionId}/recording`,
      {
        method: 'POST',
        headers: { 'x-grant-token': grantToken },
        body: form,
      },
    );
  },
  turn: (sessionId: string, text: string) =>
    request<TurnResult>(`/api/screening/${sessionId}/turn`, {
      method: 'POST',
      body: JSON.stringify({ text }),
    }),
  getSession: (sessionId: string) =>
    request<SessionDetail>(`/api/screening/${sessionId}`),
  assess: (sessionId: string) =>
    request<Assessment>(`/api/assess/${sessionId}`, { method: 'POST' }),

  // MIG-06: On-demand recruiter recording download URL
  getRecordingDownloadUrl: (sessionId: string) =>
    request<RecordingDownloadResponse>(`/api/recordings/${sessionId}/download`),
  getAttemptRecordingDownloadUrl: (attemptId: string) =>
    request<RecordingDownloadResponse>(`/api/recordings/attempts/${attemptId}/download`),
  /**
   * `opts.sessionId` (M013 S02): only that session's legs (bound by consent
   * or by recording evidence), OLDEST first, as the Review tab lists them.
   */
  getCandidatePhoneAttempts: (
    candidateId: string,
    before?: string,
    opts?: { sessionId?: string; limit?: number },
  ) => {
    const query = new URLSearchParams();
    if (opts?.limit != null) query.set('limit', String(opts.limit));
    if (before) query.set('before', before);
    if (opts?.sessionId) query.set('session_id', opts.sessionId);
    const qs = query.toString();
    return request<CandidatePhoneAttemptsResponse>(
      `/api/candidates/${candidateId}/phone-attempts${qs ? `?${qs}` : ''}`,
    );
  },

  // ── Consent routes (GOV-03/GOV-08/GOV-09/GOV-10) ─────────────────

  /** Submit consent (accept or decline specific consent types). */
  submitConsent: (body: ConsentSubmitInput) =>
    request<ConsentSubmitResponse>('/api/consent/submit', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  /** Get candidate's current consent status. */
  getConsentStatus: (candidateId: string) =>
    request<ConsentStatusResponse>(`/api/consent/${candidateId}/status`),

  /** Check if candidate has granted required consent types (GOV-10). */
  checkConsent: (candidateId: string, required: ConsentType[]) =>
    request<ConsentCheckResponse>('/api/consent/check', {
      method: 'POST',
      body: JSON.stringify({ candidate_id: candidateId, required }),
    }),

  /** Withdraw previously granted consent (GOV-09). */
  withdrawConsent: (body: ConsentWithdrawInput) =>
    request<ConsentWithdrawResponse>('/api/consent/withdraw', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  /** Get active privacy notice templates (GOV-08). */
  getConsentTemplates: () =>
    request<ConsentTemplateResponse[]>('/api/consent/templates'),

  // ── Phase 9: candidate pre-join consent (invite-opaque, public) ──

  /** Bounded consent/template status for an opaque invite token. */
  candidateConsentStatus: (body: CandidateConsentStatusInput) =>
    request<CandidateConsentStatus>('/api/candidate-consent/status', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  /** Active Legal-approved consent template for a bounded locale. */
  getCandidateConsentTemplate: (locale: string) =>
    request<CandidateConsentTemplate>(
      `/api/candidate-consent/template?locale=${encodeURIComponent(locale)}`,
    ),

  /** Append-only consent grant/decline bound to the invite (never consumes it). */
  submitCandidateConsent: (body: CandidateConsentSubmitInput) =>
    request<CandidateConsentSubmitResponse>('/api/candidate-consent/submit', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  // ── Phase 9: recruiter notes + status transitions ────────────────

  listNotes: (candidateId: string) =>
    request<NoteListResponse>(
      `/api/notes?candidate_id=${encodeURIComponent(candidateId)}`,
    ),
  listRoundNotes: (roundId: string) =>
    request<NoteListResponse>(`/api/notes/rounds/${encodeURIComponent(roundId)}`),
  // 0171: one phone screening's notes (a note with the session and no round).
  listSessionNotes: (sessionId: string) =>
    request<NoteListResponse>(`/api/notes/sessions/${encodeURIComponent(sessionId)}`),

  // ── 0171: Reviewed / Not reviewed. One request each, idempotent; only sent once the API has shown it
  // answers marks (a `review_mark` or `review_state` field in what the page already read). ────────────
  markPhoneReviewed: (sessionId: string) =>
    request<{ review_mark: ReviewMark }>(`/api/review-marks/phone/${encodeURIComponent(sessionId)}`, { method: 'PUT' }),
  unmarkPhoneReviewed: (sessionId: string) =>
    request<{ review_mark: null }>(`/api/review-marks/phone/${encodeURIComponent(sessionId)}`, { method: 'DELETE' }),
  markR1Reviewed: (roundId: string) =>
    request<{ review_mark: R1ReviewMark }>(`/api/review-marks/r1/${encodeURIComponent(roundId)}`, { method: 'PUT' }),
  unmarkR1Reviewed: (roundId: string) =>
    request<{ review_mark: null }>(`/api/review-marks/r1/${encodeURIComponent(roundId)}`, { method: 'DELETE' }),
  addNote: (candidateId: string, note: string, anchor?: NoteAnchor) =>
    request<Note>('/api/notes', {
      method: 'POST',
      body: JSON.stringify({ candidate_id: candidateId, note, ...anchor }),
    }),
  updateCandidateStatus: (candidateId: string, status: string) =>
    request<StatusTransitionResponse>(`/api/notes/${candidateId}/status`, {
      method: 'POST',
      body: JSON.stringify({ status }),
    }),

  // ── Phase 9: notification intents ────────────────────────────────

  listNotificationIntents: () =>
    request<NotificationIntentListResponse>('/api/notifications'),

  // ── Stakeholder report (built in the browser; this only records it) ──

  /** Fire-and-forget audit of a downloaded report: counts and a flag, never content. */
  exportReportAudit: (
    candidateId: string,
    body: { format: 'html'; planned_recordings: number; transcript: boolean },
  ) =>
    request<void>(`/api/export/${encodeURIComponent(candidateId)}/report-audit`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  // ── Phase 9: appeals ─────────────────────────────────────────────

  listAppeals: (candidateId: string) =>
    request<AppealListResponse>(
      `/api/appeals?candidate_id=${encodeURIComponent(candidateId)}`,
    ),
  issueAppealGrant: (candidateId: string, sessionId: string, expiresInHours: number) =>
    request<AppealGrantResult>('/api/appeals/grants', {
      method: 'POST',
      body: JSON.stringify({
        candidate_id: candidateId,
        session_id: sessionId,
        expires_in_hours: expiresInHours,
      }),
    }),
  submitAppeal: (body: AppealCreateInput) =>
    request<AppealCreateResponse>('/api/appeals', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  reviewAppeal: (appealId: string, body: AppealReviewInput) =>
    request<{ ok: boolean }>(`/api/appeals/${appealId}/review`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  // ── Phase 9: admin operations ────────────────────────────────────

  listAdminMembers: () => request<AdminMember[]>('/api/admin/members'),
  updateAdminMember: (userId: string, body: AdminMemberUpdateInput) =>
    request<{ ok: boolean }>(`/api/admin/members/${userId}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  toggleMaintenance: (body: AdminMaintenanceInput) =>
    request<{ ok: boolean; enabled: boolean }>('/api/admin/maintenance', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  overrideSession: (sessionId: string, body: AdminSessionOverrideInput) =>
    request<{ ok: boolean; prior_status?: string | null }>(
      `/api/admin/sessions/${sessionId}/override`,
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
    ),
  // Phase 9 review repair (OPS-01/OPS-05): admin audit / session / quota views
  listAdminAudit: (limit = 50, offset = 0) =>
    request<AdminAuditListResponse>(
      `/api/admin/audit?limit=${limit}&offset=${offset}`,
    ),
  listAdminSessions: (status?: string) =>
    request<AdminSessionListResponse>(
      `/api/admin/sessions${status ? `?status=${encodeURIComponent(status)}` : ''}`,
    ),
  listAdminQuotas: () => request<QuotaPolicyListResponse>('/api/admin/quotas'),
  /**
   * Recruiter-facing funnel summary (interviewer+). Same aggregation as the
   * admin read below — the dashboard KPIs must not be admin-only. `job_id`
   * (an Ashby job mapping id) and `role_id` are exclusive; the server answers
   * both with a 400 and states the filter it applied in `filters`.
   */
  getScreeningFunnel: (params?: { from?: string; to?: string; role_id?: string; job_id?: string }) => {
    const qs = new URLSearchParams();
    if (params?.from) qs.set('from', params.from);
    if (params?.to) qs.set('to', params.to);
    if (params?.role_id) qs.set('role_id', params.role_id);
    if (params?.job_id) qs.set('job_id', params.job_id);
    const q = qs.toString();
    return request<FunnelSummaryResponse>(`/api/funnel/summary${q ? `?${q}` : ''}`);
  },
  /**
   * M045 S6: the same summary with `by_role`, every role's totals over the
   * window, in ONE request (the "Pipeline by role" panel used to ask once per
   * role). An API from before it answers 400 (unknown parameter); the caller
   * falls back to one `getScreeningFunnel` per role.
   */
  getScreeningFunnelByRole: (params?: { from?: string; to?: string }) => {
    const qs = new URLSearchParams();
    if (params?.from) qs.set('from', params.from);
    if (params?.to) qs.set('to', params.to);
    qs.set('breakdown', 'role');
    return request<FunnelSummaryResponse>(`/api/funnel/summary?${qs.toString()}`);
  },
  // Funnel observability (0090 / PR2) — admin-gated reads of the derived
  // funnel views + stored rollup, plus an on-demand rollup recompute.
  getFunnelSummary: (params?: { from?: string; to?: string; role_id?: string }) => {
    const qs = new URLSearchParams();
    if (params?.from) qs.set('from', params.from);
    if (params?.to) qs.set('to', params.to);
    if (params?.role_id) qs.set('role_id', params.role_id);
    const q = qs.toString();
    return request<FunnelSummaryResponse>(`/api/admin/funnel/summary${q ? `?${q}` : ''}`);
  },
  listFunnelFailures: (params?: { stage?: string; from?: string; to?: string; limit?: number }) => {
    const qs = new URLSearchParams();
    if (params?.stage) qs.set('stage', params.stage);
    if (params?.from) qs.set('from', params.from);
    if (params?.to) qs.set('to', params.to);
    if (params?.limit != null) qs.set('limit', String(params.limit));
    const q = qs.toString();
    return request<FunnelFailuresResponse>(`/api/admin/funnel/failures${q ? `?${q}` : ''}`);
  },
  listFunnelCandidates: (params?: {
    role_id?: string;
    furthest_stage?: string;
    drop_reason?: string;
    limit?: number;
    offset?: number;
  }) => {
    const qs = new URLSearchParams();
    if (params?.role_id) qs.set('role_id', params.role_id);
    if (params?.furthest_stage) qs.set('furthest_stage', params.furthest_stage);
    if (params?.drop_reason) qs.set('drop_reason', params.drop_reason);
    if (params?.limit != null) qs.set('limit', String(params.limit));
    if (params?.offset != null) qs.set('offset', String(params.offset));
    const q = qs.toString();
    return request<FunnelCandidatesResponse>(`/api/admin/funnel/candidates${q ? `?${q}` : ''}`);
  },
  refreshFunnel: (windowDays?: number) =>
    request<FunnelRefreshResponse>('/api/admin/funnel/refresh', {
      method: 'POST',
      body: JSON.stringify(windowDays != null ? { window_days: windowDays } : {}),
    }),
  createQuotaPolicy: (body: QuotaPolicyInput) =>
    request<QuotaPolicyMutationResponse>('/api/admin/quotas', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  updateQuotaPolicy: (id: string, body: QuotaPolicyInput) =>
    request<QuotaPolicyMutationResponse>(`/api/admin/quotas/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),

  // ── HIKU access allowlist (0016): normalized-email access gate ────
  listAdminAllowlist: () => request<AdminAllowlistListResponse>('/api/admin/allowlist'),
  addAdminAllowlistEntry: (body: AdminAllowlistAddInput) =>
    request<AdminAllowlistAddResponse>('/api/admin/allowlist', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  updateAdminAllowlistEntry: (id: string, body: AdminAllowlistUpdateInput) =>
    request<AdminAllowlistUpdateResponse>(`/api/admin/allowlist/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  handoverAdminAllowlistRecords: (fromId: string, body: AdminAllowlistHandoverInput) =>
    request<AdminAllowlistHandoverResponse>(`/api/admin/allowlist/${fromId}/handover`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  // ── Ashby Mission Control ────────────────────────────────────────
  // M045 S1w: the Ashby runtime's health, for the sync line on Mission Control. Interviewer and up.
  getAshbyHealth: () =>
    request<AshbyMcHealthResponse>('/api/integrations/ashby/mission-control/health'),
  // Whether candidates added in Ashby are waiting to be imported: the line on Dashboard and Candidates.
  getAshbyIntake: () =>
    request<{ ok: boolean; delayed: boolean }>('/api/integrations/ashby/mission-control/intake'),
  // `limit=200` — the route's maximum. Its default is 50, and the Add-mapping
  // picker marks a job "already mapped" only if its mapping is in this list;
  // a mapping past a short page would read as free and 409 on save. Past 200
  // the answer has `truncated`, for the page to say so, and `mappedJobIds`, for
  // the picker to know every mapped job.
  listAshbyMappings: () =>
    request<AshbyMcMappingsResponse>('/api/integrations/ashby/mission-control/mappings?limit=200'),
  listAshbyWorkflows: () =>
    request<AshbyMcWorkflowsResponse>('/api/integrations/ashby/mission-control/workflows'),
  /**
   * The live Ashby job list (admin-gated server side): every status,
   * confidential jobs already removed. The add-mapping dialog offers only the
   * `Open` ones; the mapping rows use all of them to name a job instead of
   * showing its id. A live provider read, so callers treat it as best effort.
   */
  listAshbyJobs: () =>
    request<AshbyJobsResponse>('/api/integrations/ashby/mission-control/jobs'),
  /**
   * Create (or update) an Ashby job -> role mapping. ALWAYS lands paused.
   *
   * The endpoint has existed since the integration shipped and nothing called
   * it, so the only way to point a new Ashby job at a HIKU role was a hand
   * -rolled authenticated POST. Enabling stays a separate action, still gated
   * in the database on stage completeness and absence of drift.
   *
   * Refusals THROW `ApiError` with the route's code as the message — among
   * them 409 `conflict` (the job already has a live mapping) and 409
   * `archived` (an update addressed to a deleted mapping).
   */
  createAshbyMapping: (body: AshbyMappingInput) =>
    request<AshbyMappingCreated>('/api/integrations/ashby/mission-control/mappings', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  /**
   * 0152: make an Open Ashby job live for AI interviews (no agent, no stages, live at once). The
   * server checks the job is Open; refusals throw `ApiError` with the route's code (409
   * `already_mapped`, `job_not_open`, `job_unknown`; 502 `probe_unavailable`).
   */
  createAshbyInterviewMapping: (body: { external_job_id: string; label?: string }) =>
    request<{ ok: boolean; id: string; status: 'enabled'; kind: 'r1_interview' }>(
      '/api/integrations/ashby/mission-control/mappings/interview',
      { method: 'POST', body: JSON.stringify(body) },
    ),
  pauseAshbyMapping: (id: string, reason?: string) =>
    request<AshbyMcActionResponse>(`/api/integrations/ashby/mission-control/mappings/${id}/pause`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    }),
  resumeAshbyMapping: (id: string) =>
    request<AshbyMcActionResponse>(`/api/integrations/ashby/mission-control/mappings/${id}/resume`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  /**
   * "Delete" a mapping: the route ARCHIVES it — gone from the list, history
   * kept and frozen. Adding the same job again later creates a NEW mapping,
   * paused; the archived one is never brought back. The database
   * refuses an ENABLED mapping (`mapping_enabled`, 409); pause it first.
   * Every refusal throws `ApiError` with the route's code as its message.
   */
  archiveAshbyMapping: (id: string) =>
    request<AshbyMcArchiveResponse>(`/api/integrations/ashby/mission-control/mappings/${id}/archive`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  previewAshbyBacklog: (id: string) =>
    request<import('./types').AshbyBacklogPreviewResponse>(`/api/integrations/ashby/mission-control/mappings/${id}/backlog/preview`, {
      method: 'POST', body: JSON.stringify({}),
    }),
  confirmAshbyBacklog: (id: string, runId: string, expectedCount: number) =>
    request<import('./types').AshbyBacklogConfirmResponse>(`/api/integrations/ashby/mission-control/mappings/${id}/backlog/confirm`, {
      method: 'POST', body: JSON.stringify({ run_id: runId, expected_count: expectedCount }),
    }),
  cancelAshbyWorkflow: (id: string, terminalState: string, reason?: string) =>
    request<AshbyMcActionResponse>(`/api/integrations/ashby/mission-control/workflows/${id}/cancel`, {
      method: 'POST',
      body: JSON.stringify({ terminal_state: terminalState, reason }),
    }),
  /**
   * Issue a usable manual invite link. The response body carries a one-time
   * token in `join_url`'s fragment; the caller must keep it in memory only.
   */
  deliverAshbyManualInvite: (id: string) =>
    request<AshbyManualInviteResponse>(`/api/integrations/ashby/mission-control/workflows/${id}/invite`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  /**
   * Read-only feedback-form SCHEMA discovery for one job (admin-gated server
   * side). Structure only — this never returns feedback content, and viewing
   * it binds nothing.
   */
  discoverAshbyFeedbackForm: (externalJobId: string) =>
    request<AshbyFeedbackFormResponse>(
      `/api/integrations/ashby/mission-control/jobs/${encodeURIComponent(externalJobId)}/feedback-form`,
    ),
  /**
   * Read-only preview of the v2 scorecard binding for one mapping's role
   * (issue #275): which dashboard metrics would land on which form Score
   * field, by name. Structure only; nothing is written or bound by viewing it.
   */
  previewAshbyScorecardBinding: (mappingId: string) =>
    request<AshbyScorecardBindingPreviewResponse>(
      `/api/integrations/ashby/mission-control/mappings/${encodeURIComponent(mappingId)}/scorecard-binding`,
    ),
  /**
   * The Ashby stage catalogue (M031, admin-gated server side): the live jobs'
   * interview-plan stages in plan order, with what each counts as on Business
   * impact. HIKU's table only; no Ashby call.
   */
  listAshbyStageCatalog: () =>
    request<AshbyStageCatalogResponse>('/api/integrations/ashby/mission-control/stage-catalog'),
  /**
   * Re-read every live job's interview plan from Ashby into the catalogue.
   * Never deletes a stage and never overwrites an admin's label. A job Ashby
   * refuses is counted in the answer, not thrown.
   */
  refreshAshbyStageCatalog: () =>
    request<AshbyStageCatalogRefreshResponse>('/api/integrations/ashby/mission-control/stage-catalog/refresh', {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  /**
   * Label one stage. `null` clears the admin's label: the stage returns to
   * its default, if it has one. Refusals throw `ApiError` with the route's code.
   */
  labelAshbyStage: (stageId: string, milestone: AshbyStageMilestone | null) =>
    request<AshbyStageMilestoneUpdateResponse>(
      `/api/integrations/ashby/mission-control/stage-catalog/${encodeURIComponent(stageId)}`,
      { method: 'PATCH', body: JSON.stringify({ milestone }) },
    ),
  // ── Ashby candidate-scoped review ────────────────────────────────
  // Purpose-built READ endpoints. The candidate/session are resolved
  // server-side from the opaque application link id; no candidate id, email,
  // or token ever appears in these URLs.
  getAshbyScopedReview: (applicationLinkId: string) =>
    request<CandidateDetail>(
      `/api/integrations/ashby/review/${encodeURIComponent(applicationLinkId)}`,
    ),
  listAshbyScopedReviewNotes: (applicationLinkId: string) =>
    request<NoteListResponse>(
      `/api/integrations/ashby/review/${encodeURIComponent(applicationLinkId)}/notes`,
    ),

  // ── Ashby candidate-scoped workflow card (read-only) ─────────────
  // Two addresses, ONE projection and one access rule. The normal candidate
  // page knows the candidate id; the scoped review shell only ever knows the
  // opaque application link, and the API resolves the candidate from it
  // server-side under the identical role check.
  getCandidateAshbyWorkflow: (candidateId: string) =>
    request<AshbyCandidateWorkflowResponse>(
      `/api/candidates/${encodeURIComponent(candidateId)}/ashby-workflow`,
    ),
  // M047: Hiku's own review of the phone screening call (admins; 404 while the reviews switch is off).
  getCandidateHikuReview: (candidateId: string) =>
    request<HikuReviewResponse>(`/api/candidates/${encodeURIComponent(candidateId)}/hiku-review`),
  // M050 (W15): Christy's WhatsApp threads for the candidate page's read-only panel, parsed closed.
  getCandidateWhatsapp: (candidateId: string, signal?: AbortSignal): Promise<WhatsappThread[]> =>
    request<unknown>(`/api/candidates/${encodeURIComponent(candidateId)}/whatsapp`, { signal }).then(
      parseWhatsappThreads,
    ),
  // M052: the panel with every lane (Christy and Lexy) and Lexy's invite button, parsed closed.
  getCandidateWhatsappPanel: (candidateId: string, signal?: AbortSignal) =>
    request<unknown>(`/api/candidates/${encodeURIComponent(candidateId)}/whatsapp`, { signal }).then(
      parseCandidateWhatsapp,
    ),

  // ── M052: the staff WhatsApp page (/whatsapp). The API checks every role again. ──
  getWhatsappOverview: (signal?: AbortSignal) => request<WhatsappOverview>('/api/whatsapp/overview', { signal }),
  setWhatsappSwitch: (name: WhatsappSwitchName, on: boolean, expectedVersion: number) =>
    request<WhatsappSwitchResponse>('/api/whatsapp/switches', {
      method: 'POST',
      body: JSON.stringify({ switch: name, on, expected_version: expectedVersion }),
    }),
  listWhatsappConversations: (
    filters: { bot?: 'christy' | 'lexy'; state?: string; needsTeam?: boolean; q?: string; cursor?: string | null },
    signal?: AbortSignal,
  ) => {
    const qs = new URLSearchParams();
    if (filters.bot) qs.set('bot', filters.bot);
    if (filters.state) qs.set('state', filters.state);
    if (filters.needsTeam) qs.set('needs_team', 'true');
    if (filters.q && filters.q.trim().length >= 2) qs.set('q', filters.q.trim().slice(0, 80));
    if (filters.cursor) qs.set('cursor', filters.cursor);
    const query = qs.toString();
    return request<WhatsappConversationList>(`/api/whatsapp/conversations${query ? `?${query}` : ''}`, { signal });
  },
  getWhatsappConversation: (threadId: string, signal?: AbortSignal) =>
    request<WhatsappConversation>(`/api/whatsapp/conversations/${encodeURIComponent(threadId)}`, { signal }),
  markWhatsappConversationDone: (threadId: string) =>
    request<{ status: 'ok' }>(`/api/whatsapp/conversations/${encodeURIComponent(threadId)}/done`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  listWhatsappQuestions: (cursor: string | null, signal?: AbortSignal) =>
    request<WhatsappQuestionList>(
      `/api/whatsapp/questions${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`,
      { signal },
    ),
  dismissWhatsappQuestion: (id: string) =>
    request<{ status: 'ok' }>(`/api/whatsapp/questions/${encodeURIComponent(id)}/dismiss`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  listWhatsappAnswers: (archived: boolean, signal?: AbortSignal) =>
    request<WhatsappAnswerList>(`/api/whatsapp/answers?archived=${archived ? 'true' : 'false'}`, { signal }),
  createWhatsappAnswer: (body: WhatsappAnswerWrite) =>
    request<WhatsappAnswerWriteResponse>('/api/whatsapp/answers', { method: 'POST', body: JSON.stringify(body) }),
  updateWhatsappAnswer: (
    id: string,
    body: { bot: WhatsappAnswerBot; job_mapping_id: string | null; question: string; answer: string },
    expectedVersion: number,
  ) =>
    request<WhatsappAnswerWriteResponse>(`/api/whatsapp/answers/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify({ ...body, expected_version: expectedVersion }),
    }),
  archiveWhatsappAnswer: (id: string) =>
    request<WhatsappAnswerWriteResponse>(`/api/whatsapp/answers/${encodeURIComponent(id)}/archive`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  inviteToLexy: (applicationLinkIds: string[]) =>
    request<LexyInviteResponse>('/api/whatsapp/lexy/invites', {
      method: 'POST',
      body: JSON.stringify({ application_link_ids: applicationLinkIds.slice(0, 50) }),
    }),
  listLexyEligible: (jobMappingId: string, cursor: string | null, signal?: AbortSignal) => {
    const qs = new URLSearchParams({ job_mapping_id: jobMappingId });
    if (cursor) qs.set('cursor', cursor);
    return request<LexyEligibleList>(`/api/whatsapp/lexy/eligible?${qs.toString()}`, { signal });
  },
  inviteLexyAgain: (inviteId: string) =>
    request<{ status: 'ok' }>(`/api/whatsapp/lexy/invites/${encodeURIComponent(inviteId)}/again`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  addLexyTestNumber: (phone: string, expectedVersion: number) =>
    request<LexyTestNumbersResponse>('/api/whatsapp/lexy/test-numbers', {
      method: 'POST',
      body: JSON.stringify({ phone, expected_version: expectedVersion }),
    }),
  clearLexyTestNumbers: (expectedVersion: number) =>
    request<LexyTestNumbersResponse>('/api/whatsapp/lexy/test-numbers/clear', {
      method: 'POST',
      body: JSON.stringify({ expected_version: expectedVersion }),
    }),
  // M053: the "Call me now" switch (409 `not_armed` while the server setting is off).
  setWhatsappTapSwitch: (on: boolean, expectedVersion: number, waitMinutes?: number) =>
    request<WhatsappSwitchResponse>('/api/whatsapp/switches', {
      method: 'POST',
      body: JSON.stringify({
        switch: 'tap',
        on,
        ...(waitMinutes !== undefined ? { wait_minutes: waitMinutes } : {}),
        expected_version: expectedVersion,
      }),
    }),
  // M063: the "Book a call time" switch; 409 `not_armed` while the server setting is off.
  setWhatsappBookSwitch: (on: boolean, expectedVersion: number) =>
    request<WhatsappSwitchResponse>('/api/whatsapp/switches', {
      method: 'POST',
      body: JSON.stringify({ switch: 'book', on, expected_version: expectedVersion } satisfies WhatsappBookSwitchRequest),
    }),
  // M066: the "Natural chat" switch; 409 `not_armed` while the server setting is off.
  // `part` names one of its parts instead ("Everyday times").
  setWhatsappNaturalSwitch: (on: boolean, expectedVersion: number, part: WhatsappNaturalSwitchRequest['switch'] = 'natural') =>
    request<WhatsappSwitchResponse>('/api/whatsapp/switches', {
      method: 'POST',
      body: JSON.stringify({ switch: part, on, expected_version: expectedVersion } satisfies WhatsappNaturalSwitchRequest),
    }),
  // M066 release C: "Hinglish replies", under natural chat; the same refusals.
  setWhatsappHinglishSwitch: (on: boolean, expectedVersion: number) =>
    request<WhatsappSwitchResponse>('/api/whatsapp/switches', {
      method: 'POST',
      body: JSON.stringify({ switch: 'natural_hinglish', on, expected_version: expectedVersion } satisfies WhatsappNaturalSwitchRequest),
    }),
  // M054: TAs reply to a candidate's WhatsApp chat (routes/whatsapp-staff-reply.ts).
  getWhatsappReplyState: (threadId: string, signal?: AbortSignal) =>
    request<WhatsappStaffReplyState>(`/api/whatsapp/conversations/${encodeURIComponent(threadId)}/reply-state`, { signal }),
  sendWhatsappReply: (threadId: string, body: WhatsappStaffReplyRequest) =>
    request<WhatsappStaffReplySendResult>(`/api/whatsapp/conversations/${encodeURIComponent(threadId)}/reply`, {
      method: 'POST',
      body: JSON.stringify({ text: body.text, client_key: body.client_key, seen_until: body.seen_until }),
    }),
  handBackWhatsappChat: (threadId: string) =>
    request<WhatsappStaffHandbackResult>(`/api/whatsapp/conversations/${encodeURIComponent(threadId)}/handback`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  getWhatsappStaffReplySettings: (signal?: AbortSignal) =>
    request<WhatsappStaffReplySettings>('/api/whatsapp/staff-reply/settings', { signal }),
  setWhatsappStaffReplySwitch: (on: boolean, expectedVersion: number) =>
    request<WhatsappStaffReplySwitchResult>('/api/whatsapp/staff-reply/switch', {
      method: 'POST',
      body: JSON.stringify({ on, expected_version: expectedVersion }),
    }),

  // ── M057: Bot knowledge (/bot-knowledge). Admin only until an admin turns on "Let TAs use this page";
  // the API checks every call again. ──
  getBotKnowledgeOverview: (signal?: AbortSignal) =>
    request<KnowledgeOverview>('/api/bot-knowledge/overview', { signal }),
  listBotKnowledgeItems: (q: { bot?: 'christy' | 'lexy'; job?: string; archived?: boolean }, signal?: AbortSignal) => {
    const qs = new URLSearchParams();
    if (q.bot) qs.set('bot', q.bot);
    if (q.job) qs.set('job', q.job);
    if (q.archived) qs.set('archived', '1');
    const query = qs.toString();
    return request<KnowledgeItemList>(`/api/bot-knowledge/items${query ? `?${query}` : ''}`, { signal });
  },
  createBotKnowledgeItem: (body: KnowledgeItemWrite) =>
    request<KnowledgeItemResponse>('/api/bot-knowledge/items', { method: 'POST', body: JSON.stringify(body) }),
  editBotKnowledgeItem: (id: string, body: KnowledgeItemEdit) =>
    request<KnowledgeItemResponse>(`/api/bot-knowledge/items/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
  makeBotKnowledgeItemLive: (id: string, expectedVersion: number) =>
    request<KnowledgeItemResponse>(`/api/bot-knowledge/items/${encodeURIComponent(id)}/live`, {
      method: 'POST',
      body: JSON.stringify({ expected_version: expectedVersion }),
    }),
  archiveBotKnowledgeItem: (id: string, expectedVersion: number) =>
    request<KnowledgeItemResponse>(`/api/bot-knowledge/items/${encodeURIComponent(id)}/archive`, {
      method: 'POST',
      body: JSON.stringify({ expected_version: expectedVersion }),
    }),
  restoreBotKnowledgeItem: (id: string, revisionId: string, expectedVersion: number) =>
    request<KnowledgeItemResponse>(`/api/bot-knowledge/items/${encodeURIComponent(id)}/restore`, {
      method: 'POST',
      body: JSON.stringify({ revision_id: revisionId, expected_version: expectedVersion }),
    }),
  getBotKnowledgeItemHistory: (id: string, cursor?: string | null, signal?: AbortSignal) =>
    request<KnowledgeHistory>(
      `/api/bot-knowledge/items/${encodeURIComponent(id)}/history${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`,
      { signal },
    ),
  getBotKnowledgeHistory: (cursor?: string | null, signal?: AbortSignal) =>
    request<KnowledgeHistory>(`/api/bot-knowledge/history${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`, { signal }),
  checkBotKnowledgeText: (body: KnowledgeCheckBody, signal?: AbortSignal) =>
    request<KnowledgeCheckResult>('/api/bot-knowledge/check', { method: 'POST', body: JSON.stringify(body), signal }),
  listBotKnowledgeQuestions: (q: { bot?: 'christy' | 'lexy'; job?: string }, signal?: AbortSignal) => {
    const qs = new URLSearchParams();
    if (q.bot) qs.set('bot', q.bot);
    if (q.job) qs.set('job', q.job);
    const query = qs.toString();
    return request<KnowledgeQuestionList>(`/api/bot-knowledge/questions${query ? `?${query}` : ''}`, { signal });
  },
  getBotKnowledgeQuestionWords: (id: string, signal?: AbortSignal) =>
    request<KnowledgeQuestionWords>(`/api/bot-knowledge/questions/${encodeURIComponent(id)}/words`, { signal }),
  dismissBotKnowledgeQuestion: (id: string) =>
    request<{ ok: true }>(`/api/bot-knowledge/questions/${encodeURIComponent(id)}/dismiss`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  saveBotKnowledgeSettings: (body: KnowledgeSettingsWrite) =>
    request<{ settings: KnowledgeSettings }>('/api/bot-knowledge/settings', { method: 'PUT', body: JSON.stringify(body) }),
  tryBotKnowledge: (body: KnowledgeTryRequest, signal?: AbortSignal) =>
    request<KnowledgeTryResponse>('/api/bot-knowledge/try', { method: 'POST', body: JSON.stringify(body), signal }),

  // ── M067: Sources, a tab of Bot knowledge. Admins only, reads too. Adding and reading again answer 202:
  // the reading itself runs afterwards, and its result is in `read` of the next GET. ──
  listBotSources: (q: { archived?: boolean } = {}, signal?: AbortSignal) =>
    request<SourceList>(`/api/bot-knowledge/sources${q.archived ? '?archived=1' : ''}`, { signal }),
  getBotSource: (id: string, signal?: AbortSignal) =>
    request<SourceDetail>(`/api/bot-knowledge/sources/${encodeURIComponent(id)}`, { signal }),
  addBotSourceLink: (body: { url: string; label?: string; bot: SourceBot; job_mapping_id: string | null }) =>
    request<{ source: SourceRow }>('/api/bot-knowledge/sources/link', { method: 'POST', body: JSON.stringify(body) }),
  addBotSourceFile: (body: { file: File; label?: string; bot: SourceBot; job_mapping_id: string | null }) => {
    // The text parts go before the file, so the server knows what the file is for when it arrives.
    const form = new FormData();
    form.append('bot', body.bot);
    form.append('job_mapping_id', body.job_mapping_id ?? 'all');
    if (body.label) form.append('label', body.label);
    form.append('file', body.file);
    return request<{ source: SourceRow }>('/api/bot-knowledge/sources/file', { method: 'POST', body: form });
  },
  addBotSourceCopy: (id: string, file: File) => {
    const form = new FormData();
    form.append('source_id', id);
    form.append('file', file);
    return request<{ source: SourceRow }>('/api/bot-knowledge/sources/file', { method: 'POST', body: form });
  },
  readBotSourceAgain: (id: string) =>
    request<{ source: SourceRow }>(`/api/bot-knowledge/sources/${encodeURIComponent(id)}/read`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  setBotSourceSection: (id: string, sectionId: string, body: { use: boolean; waiting_version_id: string; expected_version: number }) =>
    request<{ source: SourceRow }>(
      `/api/bot-knowledge/sources/${encodeURIComponent(id)}/sections/${encodeURIComponent(sectionId)}`,
      { method: 'POST', body: JSON.stringify(body) },
    ),
  makeBotSourceLive: (id: string, body: { waiting_version_id: string; expected_version: number }) =>
    request<{ source: SourceRow }>(`/api/bot-knowledge/sources/${encodeURIComponent(id)}/live`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  editLiveBotSource: (id: string, expectedVersion: number) =>
    request<{ source: SourceRow }>(`/api/bot-knowledge/sources/${encodeURIComponent(id)}/edit`, {
      method: 'POST',
      body: JSON.stringify({ expected_version: expectedVersion }),
    }),
  keepOldBotSource: (id: string, body: { waiting_version_id: string; expected_version: number }) =>
    request<{ source: SourceRow }>(`/api/bot-knowledge/sources/${encodeURIComponent(id)}/dismiss`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  setBotSourceJob: (id: string, jobId: string, expectedVersion: number) =>
    request<{ source: SourceRow }>(`/api/bot-knowledge/sources/${encodeURIComponent(id)}/job`, {
      method: 'POST',
      body: JSON.stringify({ job_mapping_id: jobId, expected_version: expectedVersion }),
    }),
  archiveBotSource: (id: string, expectedVersion: number) =>
    request<{ source: SourceRow }>(`/api/bot-knowledge/sources/${encodeURIComponent(id)}/archive`, {
      method: 'POST',
      body: JSON.stringify({ expected_version: expectedVersion }),
    }),
  restoreBotSource: (id: string, expectedVersion: number) =>
    request<{ source: SourceRow }>(`/api/bot-knowledge/sources/${encodeURIComponent(id)}/restore`, {
      method: 'POST',
      body: JSON.stringify({ expected_version: expectedVersion }),
    }),
  deleteBotSource: (id: string, expectedVersion: number) =>
    request<{ id: string }>(
      `/api/bot-knowledge/sources/${encodeURIComponent(id)}?expected_version=${encodeURIComponent(String(expectedVersion))}`,
      { method: 'DELETE' },
    ),
  saveBotSourcesSwitch: (enabled: boolean, expectedVersion: number) =>
    request<{ switches: SourceSwitches }>('/api/bot-knowledge/sources/switch', {
      method: 'PUT',
      body: JSON.stringify({ enabled, expected_version: expectedVersion }),
    }),

  getAshbyScopedReviewWorkflow: (applicationLinkId: string) =>
    request<AshbyCandidateWorkflowResponse>(
      `/api/integrations/ashby/review/${encodeURIComponent(applicationLinkId)}/workflow`,
    ),

  retryAshbyOperation: (id: string) =>
    request<AshbyMcActionResponse>(`/api/integrations/ashby/mission-control/operations/${id}/retry`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  // ── P7: internal phone screening calendar ────────────────────────
  // Exact P6 contracts. Reads need interviewer or above; every mutation
  // needs admin, and the API re-checks both on every request regardless of
  // what this client sends.
  //
  // ABORT SIGNALS AND WHY THE CALLER STILL NEEDS A STALE LATCH:
  // `signal` is forwarded into `fetch` through `init`. But `request` wraps
  // EVERY fetch rejection — an abort included — into
  // `ApiError('Could not reach the server…', 0)`, so an aborted request is
  // indistinguishable from a genuine network failure by its error alone. A
  // caller that renders errors must therefore keep its own "this effect is
  // stale" latch and drop the result before inspecting it; the signal is
  // only there to stop the request travelling, never to classify it.

  getPhoneCalendar: (from: string, to: string, signal?: AbortSignal) =>
    request<PhoneCalendarResponse>(
      `/api/phone/calendar?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,
      { signal },
    ),

  getPhoneSlots: (date: string, signal?: AbortSignal) =>
    request<PhoneSlotsResponse>(
      `/api/phone/calendar/slots?date=${encodeURIComponent(date)}`,
      { signal },
    ),

  createPhoneAppointment: (input: PhoneAppointmentCreateInput) =>
    request<PhoneAppointmentWriteResponse>('/api/phone/appointments', {
      method: 'POST',
      body: JSON.stringify(input),
    }),

  reschedulePhoneAppointment: (id: string, input: PhoneAppointmentPatchInput) =>
    request<PhoneAppointmentWriteResponse>(
      `/api/phone/appointments/${encodeURIComponent(id)}`,
      { method: 'PATCH', body: JSON.stringify(input) },
    ),

  // DELETE carries a body here because the substrate requires BOTH the
  // operator's reason and the optimistic-concurrency version, and neither
  // belongs in a URL: the reason is audit content and the version is a
  // precondition, not an address.
  cancelPhoneAppointment: (id: string, input: PhoneAppointmentCancelInput) =>
    request<PhoneCancelResponse>(
      `/api/phone/appointments/${encodeURIComponent(id)}`,
      { method: 'DELETE', body: JSON.stringify(input) },
    ),

  // ── The phone admission kill switch (operator halt) ──────────────
  // Health is interviewer or above; both writes are admin-only, and the API
  // re-checks the role on every request. Health answers 200 even when the
  // phone lane is degraded or disabled — `admission` is then null — so a
  // caller must read the BODY, not the status, to know whether the switch
  // could be described. `clearPhoneHalt` must send the reason currently in
  // force; any other answers 409 `halt_reason_mismatch`.
  getPhoneHealth: () => request<PhoneHealthResponse>('/api/phone/health'),
  // M045 S1w: the switch alone, unaudited (M045 S5a). 404 on an older API: the shell then
  // reads `getPhoneHealth` for the rest of the session (lib/phone-halt-read.ts).
  getPhoneHaltState: () => request<PhoneHaltStateResponse>('/api/phone/halt-state'),

  setPhoneHalt: (input: PhoneHaltInput) =>
    request<PhoneHaltResponse>('/api/phone/halt', {
      method: 'POST',
      body: JSON.stringify(input),
    }),

  clearPhoneHalt: (input: PhoneHaltInput) =>
    request<PhoneHaltClearResponse>('/api/phone/halt/clear', {
      method: 'POST',
      body: JSON.stringify(input),
    }),

  // ── Scorecards (Phase 3) ─────────────────────────────────────────
  // Metric LIBRARY ("Scorebar") writes are admin-only server-side; GET (interviewer
  // and up) returns a bare array of snake_case rows. Role scorecard reads need
  // interviewer+ and return camelCase domain objects. The API re-checks
  // the role on every request regardless of what is sent.

  listScorecardMetrics: () =>
    request<ScorecardMetricTemplate[]>('/api/scorecards/metrics'),
  createScorecardMetric: (body: ScorecardMetricCreateInput) =>
    request<ScorecardMetricTemplate>('/api/scorecards/metrics', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  updateScorecardMetric: (id: string, body: ScorecardMetricUpdateInput) =>
    request<ScorecardMetricTemplate>(`/api/scorecards/metrics/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  archiveScorecardMetric: (id: string) =>
    request<ScorecardMetricTemplate>(`/api/scorecards/metrics/${encodeURIComponent(id)}/archive`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  /**
   * Ask Hiku: draft a metric's scoring instruction and 1-4 rubric from its
   * name and description. Synchronous, like `rephraseQuestion`, and it SAVES
   * NOTHING — the caller fills the form and the admin still presses Create. A
   * 422 carries operator-facing copy in its message; 429 means the strict
   * model-invoking bucket is empty.
   */
  draftMetricRubric: (body: ScorecardMetricDraftInput) =>
    request<ScorecardMetricDraft>('/api/scorecards/metrics/draft', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  getRoleScorecard: (roleId: string) =>
    request<RoleScorecardResponse>(
      `/api/scorecards/roles/${encodeURIComponent(roleId)}/scorecard`,
    ),
  putRoleScorecard: (roleId: string, body: PutRoleScorecardInput) =>
    request<RoleScorecardResponse>(
      `/api/scorecards/roles/${encodeURIComponent(roleId)}/scorecard`,
      { method: 'PUT', body: JSON.stringify(body) },
    ),
  redistributeRoleScorecardWeights: (roleId: string, body: RedistributeWeightsInput) =>
    request<RedistributeWeightsResponse>(
      `/api/scorecards/roles/${encodeURIComponent(roleId)}/scorecard/redistribute`,
      { method: 'POST', body: JSON.stringify(body) },
    ),

  /* ── Ask Hiku chat (M047, design 8.4). Shapes: lib/hiku/types.ts. Every route 404s while the API's
     HIKU_ENABLED is off; the page is only reachable when /api/me says `hiku: true`. ── */
  hikuListConversations: (signal?: AbortSignal) =>
    request<HikuConversationListResponse>('/api/hiku/conversations', { signal }),
  hikuCreateConversation: (body: HikuCreateConversationInput) =>
    request<HikuCreateConversationResponse>('/api/hiku/conversations', { method: 'POST', body: JSON.stringify(body) }),
  hikuGetConversation: (conversationId: string, signal?: AbortSignal) =>
    request<HikuConversationDetailResponse>(`/api/hiku/conversations/${encodeURIComponent(conversationId)}`, { signal }),
  /** 202: stored (idempotent on `client_message_id`) and a turn queued. */
  hikuSendMessage: (conversationId: string, body: HikuSendMessageInput) =>
    request<HikuSendMessageResponse>(`/api/hiku/conversations/${encodeURIComponent(conversationId)}/messages`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  /** The long-poll (design 3.8): events after `after`, or `{events: [], idle: true}` when no turn is active. */
  hikuEvents: (conversationId: string, after: number, signal?: AbortSignal) =>
    request<HikuEventsResponse>(
      `/api/hiku/conversations/${encodeURIComponent(conversationId)}/events?after=${encodeURIComponent(String(after))}`,
      { signal },
    ),
  hikuCancelTurn: (turnId: string) =>
    request<HikuCancelResponse>(`/api/hiku/turns/${encodeURIComponent(turnId)}/cancel`, { method: 'POST', body: JSON.stringify({}) }),
  hikuProgress: (conversationId: string, signal?: AbortSignal) =>
    request<HikuProgressResponse>(`/api/hiku/conversations/${encodeURIComponent(conversationId)}/progress`, { signal }),
  hikuHealth: (signal?: AbortSignal) => request<HikuHealthResponse>('/api/hiku/health', { signal }),
  /** Upload a job description into a chat (multipart, one field `file`; same pattern as uploadResume). */
  hikuUploadAttachment: (conversationId: string, file: File, signal?: AbortSignal) => {
    const form = new FormData();
    form.append('file', file);
    return request<HikuUploadResponse>(`/api/hiku/conversations/${encodeURIComponent(conversationId)}/attachments`, {
      method: 'POST',
      body: form,
      signal,
    });
  },
  /** M047 pasted pictures: upload one picture into a chat (multipart, one field `file`), before the message that carries it. */
  hikuUploadPicture: (conversationId: string, file: File, signal?: AbortSignal) => {
    const form = new FormData();
    form.append('file', file);
    return request<HikuPictureUploadResponse>(`/api/hiku/conversations/${encodeURIComponent(conversationId)}/pictures`, {
      method: 'POST',
      body: form,
      signal,
    });
  },
  /** M047 pasted pictures: a stored picture's bytes (the page's own sign-in; the chat's owner only). */
  hikuPicture: (conversationId: string, pictureId: string, signal?: AbortSignal) =>
    apiClient.requestFile(`/api/hiku/conversations/${encodeURIComponent(conversationId)}/pictures/${encodeURIComponent(pictureId)}`, { signal }),
  /** M047 pasted pictures: take back a picture no message carries (the owner only; 204). */
  hikuDeletePicture: (conversationId: string, pictureId: string) =>
    request<void>(`/api/hiku/conversations/${encodeURIComponent(conversationId)}/pictures/${encodeURIComponent(pictureId)}`, { method: 'DELETE' }),
  /** Rename my chat (400 `invalid_request` for an empty or over-long title; 404 for a chat that is not mine or is gone). */
  hikuRenameConversation: (conversationId: string, title: string) =>
    request<HikuRenameResponse>(`/api/hiku/conversations/${encodeURIComponent(conversationId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ title }),
    }),
  /** Set my thumb on one Hiku reply (`note` only with a "not helpful"; left out keeps the note a repeated "not helpful" had). */
  hikuRateReply: (conversationId: string, messageId: string, body: { rating: HikuRatingValue; note?: string | null }) =>
    request<HikuRatingResponse>(
      `/api/hiku/conversations/${encodeURIComponent(conversationId)}/messages/${encodeURIComponent(messageId)}/rating`,
      { method: 'PUT', body: JSON.stringify(body) },
    ),
  /** Take my thumb off one Hiku reply (the same end state when there was none). */
  hikuClearReplyRating: (conversationId: string, messageId: string) =>
    request<HikuRatingResponse>(
      `/api/hiku/conversations/${encodeURIComponent(conversationId)}/messages/${encodeURIComponent(messageId)}/rating`,
      { method: 'DELETE' },
    ),
  /** Delete my chat: it is hidden, never removed (409 `busy_conversation` while Hiku answers, 409 `card_waiting` while a card waits). 204. */
  hikuDeleteConversation: (conversationId: string) =>
    request<void>(`/api/hiku/conversations/${encodeURIComponent(conversationId)}`, { method: 'DELETE' }),
  /** Archive a chat (409 `busy_conversation` while a turn is active). Older pages only: the page now deletes. */
  hikuArchiveConversation: (conversationId: string) =>
    request<HikuArchiveResponse>(`/api/hiku/conversations/${encodeURIComponent(conversationId)}/archive`, { method: 'POST' }),
  /** Single use; 409 already decided or hash mismatch, 410 expired, 503 audit unavailable (design 4). */
  hikuConfirmAction: (actionId: string, body: HikuConfirmInput) =>
    request<HikuConfirmResponse>(`/api/hiku/actions/${encodeURIComponent(actionId)}/confirm`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  hikuDeclineAction: (actionId: string) =>
    request<HikuDeclineResponse>(`/api/hiku/actions/${encodeURIComponent(actionId)}/decline`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  /* Reports and the digest (S7). Every route 404s while its switch is off, and a report that is not yours
     (owner or admin) answers the same 404. */
  hikuReport: (reportId: string, signal?: AbortSignal) =>
    request<HikuReportResponse>(`/api/hiku/reports/${encodeURIComponent(reportId)}`, { signal }),
  /** A document Hiku wrote (owner only; the assembled page as a string, drawn only in a sandboxed frame). */
  hikuDocument: (documentId: string, version: number, signal?: AbortSignal) =>
    request<HikuDocumentResponse>(`/api/hiku/documents/${encodeURIComponent(documentId)}?version=${encodeURIComponent(String(version))}`, { signal }),
  /** The stored report as CSV, with the server's file name (the API audits the export). */
  hikuReportCsv: (reportId: string) =>
    apiClient.requestFile(`/api/hiku/reports/${encodeURIComponent(reportId)}/export?format=csv`),
  /** The print view's data (plain data, no HTML; the API audits the export). */
  hikuReportPrint: (reportId: string, signal?: AbortSignal) =>
    request<HikuReportPrintResponse>(`/api/hiku/reports/${encodeURIComponent(reportId)}/export?format=print`, { signal }),
  /** Ask for today's digest in this chat (the server decides: opt-in, after 09:00 IST, once a day). */
  hikuDigest: (conversationId: string) =>
    request<HikuDigestResponse>(`/api/hiku/conversations/${encodeURIComponent(conversationId)}/digest`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  hikuDigestOptIn: (conversationId: string, optIn: boolean) =>
    request<HikuDigestOptInResponse>(`/api/hiku/conversations/${encodeURIComponent(conversationId)}/digest-opt-in`, {
      method: 'PUT',
      body: JSON.stringify({ opt_in: optIn }),
    }),
  // ── Candidate buckets (DESIGN.md). A 404 / 403 / network error on the two reads means "not on this API". ──
  listBuckets: (signal?: AbortSignal) => request<BucketListResponse>('/api/buckets', { signal }),
  createBucket: (
    body: { name: string; colour?: BucketColour; candidate_ids?: string[] } | { name: string; colour?: BucketColour; rule_params: string },
  ) =>
    request<BucketCreateResponse>('/api/buckets', { method: 'POST', body: JSON.stringify(body) }),
  updateBucket: (id: string, body: { name?: string; colour?: BucketColour }) =>
    request<{ bucket: Bucket }>(`/api/buckets/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(body) }),
  deleteBucket: (id: string) => request<{ ok: true }>(`/api/buckets/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  editBucketMembers: (id: string, body: { add?: string[]; remove?: string[] }) =>
    request<BucketMembersResponse>(`/api/buckets/${encodeURIComponent(id)}/members`, { method: 'POST', body: JSON.stringify(body) }),
  moveBucketMembers: (id: string, body: { candidate_ids: string[]; to: string }) =>
    request<{ moved: number; skipped: number; size_from: number; size_to: number }>(
      `/api/buckets/${encodeURIComponent(id)}/move`,
      { method: 'POST', body: JSON.stringify(body) },
    ),
  getBucket: (id: string, signal?: AbortSignal) => request<BucketOpenResponse>(`/api/buckets/${encodeURIComponent(id)}`, { signal }),
  getBucketsForCandidate: (candidateId: string, signal?: AbortSignal) =>
    request<BucketForCandidate>(`/api/buckets/for-candidate/${encodeURIComponent(candidateId)}`, { signal }),
  getBucketThread: (id: string, candidateId: string, signal?: AbortSignal) =>
    request<BucketThreadResponse>(
      `/api/buckets/${encodeURIComponent(id)}/candidates/${encodeURIComponent(candidateId)}/messages`,
      { signal },
    ),
  postBucketMessage: (id: string, candidateId: string, body: { mark?: BucketMark; body?: string }) =>
    request<{ message: BucketMessage }>(
      `/api/buckets/${encodeURIComponent(id)}/candidates/${encodeURIComponent(candidateId)}/messages`,
      { method: 'POST', body: JSON.stringify(body) },
    ),
  shareBucket: (id: string, email: string) =>
    request<{ share: BucketShare }>(`/api/buckets/${encodeURIComponent(id)}/shares`, { method: 'POST', body: JSON.stringify({ email }) }),
  unshareBucket: (id: string, shareId: string) =>
    request<{ ok: true }>(`/api/buckets/${encodeURIComponent(id)}/shares/${encodeURIComponent(shareId)}`, { method: 'DELETE' }),
  getBucketNotifications: (signal?: AbortSignal) => request<BucketNotificationsResponse>('/api/bucket-notifications', { signal }),
  markBucketNotificationsSeen: (body: { all: true } | { bucket_id: string; candidate_id?: string }) =>
    request<{ unread: number }>('/api/bucket-notifications/seen', { method: 'POST', body: JSON.stringify(body) }),
  // ── TA-pending priority assistant (M059). A 404 / 403 / any failure on the status read: the launcher is not drawn. ──
  getTaPendingAgent: (signal?: AbortSignal) => request<TaPendingAgentStatus>('/api/ta-pending-agent', { signal }),
  startTaPendingAgentRun: (text: string) =>
    request<TaPendingAgentRunCreated>('/api/ta-pending-agent/runs', { method: 'POST', body: JSON.stringify({ request: text }) }),
  getTaPendingAgentRun: (id: string, signal?: AbortSignal) =>
    request<TaPendingAgentRun>(`/api/ta-pending-agent/runs/${encodeURIComponent(id)}`, { signal }),
  cancelTaPendingAgentRun: (id: string) =>
    request<{ ok: true }>(`/api/ta-pending-agent/runs/${encodeURIComponent(id)}/cancel`, { method: 'POST', body: JSON.stringify({}) }),
};
