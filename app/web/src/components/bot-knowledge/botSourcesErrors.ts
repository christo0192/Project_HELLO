/**
 * Sources (M067): a refused call as one plain sentence. Only the HTTP status and the stable `error` code
 * decide the line; the numbers of a refusal are read field by field and checked, never printed as sent.
 */
import { bodyOf, errorCode, errorStatus } from './botKnowledgeErrors';
import { READ_WORDS, SOURCES_COPY, overLimitWords, poolWho, tooManySources } from './botSourcesCopy';

/** `read`: the three calls that start a reading (10 an hour together). */
export type SourceAction = 'load' | 'open' | 'read' | 'change' | 'switch';

const num = (v: unknown, fallback: number) => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);

/** The refusals after which the screen shows something old: load it again. */
export function screenIsOld(error: unknown): boolean {
  const code = errorCode(error);
  return code === 'version_conflict' || code === 'waiting_changed' || code === 'already_live' || code === 'invalid_state' || code === 'job_removed' || code === 'locked';
}

export function isSourceGone(error: unknown): boolean {
  return errorStatus(error) === 404 && (bodyOf(error).what ?? 'source') === 'source';
}

/** The id of the source that is already there (409 `duplicate`). */
export function duplicateId(error: unknown): string | null {
  const id = errorCode(error) === 'duplicate' ? bodyOf(error).id : null;
  return typeof id === 'string' ? id : null;
}

function overLimit(error: unknown, othersHaveOwn: boolean): string {
  const body = bodyOf(error);
  if (body.reason !== 'live_chars') return tooManySources(num(body.max_open, 30));
  const bot = body.bot === 'lexy' ? 'lexy' : 'christy';
  const job = typeof body.job_title === 'string' && body.job_title !== '' ? body.job_title : typeof body.job_mapping_id === 'string' ? 'one job' : null;
  return overLimitWords(poolWho(bot, job, othersHaveOwn), num(body.chars, 0), num(body.max_chars, 24_000), num(body.this_source_chars, 0));
}

export function sourcesErrorLine(error: unknown, action: SourceAction, options: { othersHaveOwn?: boolean } = {}): string {
  const status = errorStatus(error);
  const code = errorCode(error);
  if (status === 0) return SOURCES_COPY.notReached;
  if (status === 429) return action === 'read' ? SOURCES_COPY.tooManyReads : SOURCES_COPY.tooManyChanges;
  if (status === 401 || status === 403) return SOURCES_COPY.adminsOnly;
  switch (code) {
    case 'not_armed':
      return SOURCES_COPY.switchedOff;
    case 'not_deployed':
      return SOURCES_COPY.notDeployed;
    case 'version_conflict':
      return action === 'switch' ? SOURCES_COPY.switchConflict : SOURCES_COPY.conflict;
    case 'waiting_changed':
      return SOURCES_COPY.readDuring;
    case 'already_live':
      return SOURCES_COPY.alreadyLive;
    case 'job_removed':
      return SOURCES_COPY.jobRemoved;
    case 'nothing_on':
      return SOURCES_COPY.nothingOn;
    case 'locked':
      return SOURCES_COPY.locked;
    case 'duplicate':
      return SOURCES_COPY.duplicate;
    case 'busy':
      return SOURCES_COPY.busy;
    case 'queue_full':
      return SOURCES_COPY.queueFull;
    case 'over_limit':
      return overLimit(error, options.othersHaveOwn === true);
    case 'too_big':
      return SOURCES_COPY.fileTooBig;
    case 'refused_address':
      return READ_WORDS.refused_address;
    case 'wrong_type':
      return READ_WORDS.wrong_type;
    case 'empty_file':
      return SOURCES_COPY.fileEmpty;
    case 'invalid_state': {
      const reason = bodyOf(error).reason;
      if (reason === 'archived') return SOURCES_COPY.stateArchived;
      if (reason === 'live') return SOURCES_COPY.stateLive;
      return SOURCES_COPY.stateChanged;
    }
    default:
      break;
  }
  if (status === 404) return bodyOf(error).what === 'job' ? SOURCES_COPY.jobGone : SOURCES_COPY.sourceGone;
  if (status === 413) return SOURCES_COPY.fileTooBig;
  if (status === 503) return SOURCES_COPY.unavailable;
  if (action === 'load') return SOURCES_COPY.listFailed;
  if (action === 'open') return SOURCES_COPY.openFailed;
  if (status === 400) return SOURCES_COPY.badRequest;
  return SOURCES_COPY.failed;
}
