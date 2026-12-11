/**
 * One read of a candidate's Ashby workflow, shared by the candidate page and its Profile card
 * (M045 S13).
 *
 * The page reads `/api/candidates/:id/ashby-workflow` for the Phone screening tab's log header, and
 * the Profile tab's `AshbyWorkflowCard` used to read it again, because every tab panel is mounted at
 * once: two identical requests on every page open. The page now hands its read to the card, which
 * then makes no request of its own. Each place keeps its own reading of the result.
 */
import type { AshbyCandidateWorkflow, AshbyCandidateWorkflowResponse } from '../../types';

export type AshbyWorkflowRead =
  | { phase: 'loading' }
  /** The API answered (with a workflow, or `workflow: null` for no Ashby link). */
  | { phase: 'answered'; response: AshbyCandidateWorkflowResponse }
  /** The API adapter has no such read (an embedded host's reduced adapter). */
  | { phase: 'unsupported' }
  | { phase: 'failed'; error: unknown };

/**
 * The page's reading, unchanged: the workflow, `null` only when the read says there is no Ashby link,
 * `undefined` while it is unknown, reading or failed.
 */
export function ashbyWorkflowOf(read: AshbyWorkflowRead): AshbyCandidateWorkflow | null | undefined {
  return read.phase === 'answered' ? (read.response.workflow ?? null) : undefined;
}
