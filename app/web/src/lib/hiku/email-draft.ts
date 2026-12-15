/**
 * Ask Hiku's e-mail draft card (R71 ruling 8): its shape and parser. Nothing is sent from it; the link is kept
 * only for Ashby's own app host.
 */

export interface HikuEmailDraftCard {
  type: 'email_draft';
  candidate_name: string;
  subject: string;
  body: string;
  profile_url: string | null;
  last_line: string;
}

const str = (v: unknown): v is string => typeof v === 'string';

/** The card, checked in full; null when it cannot be drawn. */
export function parseEmailDraftCard(raw: unknown): HikuEmailDraftCard | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (r.type !== 'email_draft' || !str(r.candidate_name) || !str(r.subject) || !str(r.body) || !str(r.last_line)) return null;
  if (r.subject.length > 200 || r.body.length > 4_000) return null;
  let url: string | null = null;
  if (str(r.profile_url)) {
    try {
      const u = new URL(r.profile_url);
      if (u.protocol === 'https:' && u.hostname === 'app.ashbyhq.com') url = u.toString();
    } catch {
      url = null;
    }
  }
  return { type: 'email_draft', candidate_name: r.candidate_name, subject: r.subject, body: r.body, profile_url: url, last_line: r.last_line };
}
