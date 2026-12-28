/**
 * GET /api/me response shape — recruiter-authenticated ONLY (never public).
 * Returns the current validated JWT email plus the authoritative membership
 * role/active (from the membership resolver threaded through requireAuth).
 */
export interface MeResponse {
  userId: string;
  email: string | null;
  role: 'admin' | 'interviewer' | 'viewer';
  active: boolean;
  /**
   * PR-L: whether the legacy browser screening lane is still enabled
   * (LEGACY_BROWSER_SCREENING_ENABLED). The web hides the legacy "Browser voice
   * screening" card when this is `false`. Clients must treat an absent value as
   * enabled so an older API never hides the card.
   */
  legacyBrowserScreeningEnabled: boolean;
  /**
   * M039: `shared_viewer` for an organisation Google sign-in with no app role (always role
   * `viewer`, limited to the shared candidate and R1 review pages); `staff` for everyone else.
   */
  principal: 'staff' | 'shared_viewer';
  /**
   * M045 S10: present (true) only while CANDIDATE_LIST_MODE=server for a staff principal; the web then
   * reads the Candidates list, its counts, the Dashboard numbers and the booking pick from the server.
   * Absent means the legacy list.
   */
  serverCandidateList?: true;
  /**
   * M047: present (true) only while Ask Hiku is switched on (HIKU_ENABLED) and this user is a pilot
   * interviewer or admin; the web then shows Ask Hiku. Absent means no Ask Hiku.
   */
  hiku?: true;
  /**
   * 0206: present (true) only while CALIBRATION_PAGE=on and this user is a staff interviewer or admin;
   * the web then shows the Calibration page and the candidate page's TA feedback section.
   */
  calibration?: true;
  /**
   * Present (true) only while this server runs R1 interviews (R1_ENABLED=true), for staff; the sidebar
   * then shows R1 interviews without asking the R1 list. Absent: the web asks the list, as before.
   */
  r1?: true;
}
