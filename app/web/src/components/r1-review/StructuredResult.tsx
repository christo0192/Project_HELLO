/**
 * Overview of a structured interview (structured Lexy bots, design v3 1.3): the verdict the bot's
 * scorecard gave and the reasons it wrote, the coverage, the warnings, each must-have check with what
 * Lexy decided during the call and what the rating found after it, the main interview's topics by
 * section, the topics that were never asked, and the turns where Lexy may have said something about pay,
 * dates or terms.
 *
 * It draws only what the API sends (`readStructuredReview`): a shared viewer's answer has no
 * requirements, pass rules, level texts, weights or section goals, so none of them appear. Text the API
 * wrote is shown as it comes; a code only through the words in `lib/r1-review.ts`.
 *
 * A quote and a flagged turn are buttons that open the Recording tab at that turn, as on a role-play's
 * Overview. A verdict and a signal always carry their word: the colour only repeats it.
 */
import { useId } from 'react';
import type { ReactNode } from 'react';
import { cx } from '../design';
import { FAMILY_CLASSES, ratingFamily, type JudgementFamily } from '../design/tones';
import { ScorePips } from '../session/ScoreVerdict';
import { attemptLabels, clockText } from '../../lib/r1-recording';
import {
  formatLevel,
  placeTurns,
  reasonRepeatsHeadline,
  structuredAuditWords,
  structuredCheckWords,
  structuredCoverageSentence,
  structuredCriteriaResult,
  structuredFlagWords,
  structuredFollowUpWords,
  structuredKindWords,
  structuredLiveGate,
  structuredNoVerdictSentence,
  structuredSignalSentence,
  structuredStatusWords,
  structuredTopicNotAsked,
  structuredVerdictOf,
  structuredWarningSentences,
  trustChecks,
} from '../../lib/r1-review';
import type {
  PlacedTurn,
  StructuredCheckResult,
  StructuredEvidenceView,
  StructuredReviewView,
  StructuredTopicView,
} from '../../lib/r1-review';
import type { R1ReviewResponse } from '../../lib/r1-types';
import { formatWeightPercent } from '../../lib/scorecard-weights';
import { SeekChip } from './OverviewPanel';
import type { TurnTarget } from './OverviewPanel';
import { VerdictBlock } from './VerdictBlock';

export interface StructuredResultProps {
  review: R1ReviewResponse;
  structured: StructuredReviewView;
  candidateName: string;
  onOpenTurn: (target: TurnTarget) => void;
}

const FOCUS = 'focus:outline-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ink)]';

/** A check's family: passed is ready, not met is closed, not clear needs a second look. */
const CHECK_FAMILY: Readonly<Record<StructuredCheckResult, JudgementFamily>> = {
  passed: 'ready',
  not_met: 'closed',
  not_clear: 'unresolved',
};

function Section({ title, aside, children }: { title: string; aside?: ReactNode; children: ReactNode }) {
  const id = useId();
  return (
    <section aria-labelledby={id}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5 border-b border-line pb-2">
        <h2 id={id} className="text-section text-ink">
          {title}
        </h2>
        {aside}
      </div>
      {children}
    </section>
  );
}

/** Finds a transcript turn by its index; a turn the attempt does not have, or has twice, opens nothing. */
type TurnFinder = (turnIndex: number) => PlacedTurn | null;

function TurnButton({ turnIndex, find, onOpen, children }: { turnIndex: number; find: TurnFinder; onOpen: (turn: PlacedTurn) => void; children: ReactNode }) {
  const turn = find(turnIndex);
  const shape = 'flex w-full min-w-0 items-start gap-2 rounded-control border px-2.5 py-1.5 text-left';
  const text = <span className="min-w-0 break-words text-sm text-ink">{children}</span>;
  const chip = <SeekChip turnIndex={turnIndex} sec={turn?.startSec ?? null} />;
  if (!turn) {
    return (
      <p className={cx(shape, 'border-line')}>
        {chip}
        {text}
      </p>
    );
  }
  return (
    <button
      type="button"
      onClick={() => onOpen(turn)}
      className={cx(shape, 'min-h-9 border-[var(--control)] transition-colors duration-hover ease-out hover:bg-surface-secondary motion-reduce:transition-none', FOCUS)}
    >
      {/* The name says the turn once: the visible chip repeats it, so it is hidden from assistive tech. */}
      <span className="sr-only">Open the recording at turn {turnIndex}{turn.startSec !== null ? `, ${clockText(turn.startSec)}` : ''}: </span>
      <span aria-hidden="true" className="shrink-0">{chip}</span>
      {text}
    </button>
  );
}

function Quotes({ evidence, find, onOpen }: { evidence: readonly StructuredEvidenceView[]; find: TurnFinder; onOpen: (turn: PlacedTurn) => void }) {
  if (evidence.length === 0) return null;
  return (
    <ul aria-label="Quotes" className="mt-2 space-y-1.5">
      {evidence.map((item, index) => (
        <li key={`${item.turnIndex}-${index}`}>
          <TurnButton turnIndex={item.turnIndex} find={find} onOpen={onOpen}>
            <span>“{item.quote}”</span>
            {item.outsideTopic && <span className="ml-1 text-meta text-ink-tertiary">From another answer</span>}
          </TurnButton>
        </li>
      ))}
    </ul>
  );
}

/** A reading in its word, in its family's colour; the word carries it, the colour only repeats it. */
function Reading({ words, family }: { words: string; family: JudgementFamily | null }) {
  return <span className={cx('text-label font-semibold', family ? FAMILY_CLASSES[family].text : 'text-ink')}>{words}</span>;
}

function SignalReading({ topic }: { topic: StructuredTopicView }) {
  const sentence = structuredSignalSentence(topic);
  if (!sentence || !topic.signalWord) return null;
  const family = ratingFamily(topic.level, 5);
  return (
    <span className="flex flex-wrap items-center gap-2">
      <Reading words={topic.signalWord} family={family} />
      {topic.level !== null && (
        <>
          <ScorePips level={topic.level} max={5} family={family} />
          <span aria-hidden="true" className={cx('text-meta tabular-nums', family ? FAMILY_CLASSES[family].text : 'text-ink-tertiary')}>
            {formatLevel(topic.level)}/5
          </span>
          <span className="sr-only">{formatLevel(topic.level)} out of 5</span>
        </>
      )}
    </span>
  );
}

/**
 * The staff-only parts of a topic (question, requirements, pass rule, level texts), each only when the
 * API sent it: a shared viewer's answer has none, so nothing is drawn.
 */
function StaffDetails({ topic, check }: { topic: StructuredTopicView; check: boolean }) {
  const passRule = topic.passRule?.trim() ?? null;
  const levels = topic.levels ?? [];
  const rows: Array<[string, string]> = [];
  if (topic.question?.trim()) rows.push(['Question', topic.question.trim()]);
  if (topic.requirements?.trim()) rows.push(['What you are looking for', topic.requirements.trim()]);
  if (check && topic.passRule !== undefined) {
    // Only an open-ended check with no pass rule can never fail; a yes/no check still fails on a confirmed no.
    const unset = topic.kind === 'open_ended' ? 'Not set, so this check cannot fail.' : 'Not set.';
    rows.push(['Counts as a pass when', passRule ? passRule : unset]);
  }
  if (rows.length === 0 && levels.length === 0) return null;
  return (
    <div className="mt-2 space-y-1.5">
      {rows.length > 0 && (
        <dl className="space-y-1 text-sm">
          {rows.map(([term, text]) => (
            <div key={term}>
              <dt className="text-meta font-medium text-ink-tertiary">{term}</dt>
              <dd className="max-w-prose break-words text-ink-secondary">{text}</dd>
            </div>
          ))}
        </dl>
      )}
      {levels.length > 0 && (
        <details className="text-sm">
          <summary className={cx('inline-flex min-h-9 cursor-pointer items-center text-label font-medium text-ink', FOCUS)}>
            How answers are rated
          </summary>
          {topic.levelsGeneral && <p className="mt-1 text-meta text-ink-tertiary">The general level descriptions were used for this topic.</p>}
          <dl className="mt-1 space-y-1">
            {levels.map((level) => (
              <div key={level.signal}>
                <dt className="text-meta font-medium text-ink">{level.word}</dt>
                <dd className="max-w-prose break-words text-ink-secondary">{level.text}</dd>
              </div>
            ))}
          </dl>
        </details>
      )}
    </div>
  );
}

function TopicNotes({ topic }: { topic: StructuredTopicView }) {
  const followUps = structuredFollowUpWords(topic);
  const flags = [...new Set(topic.flags.map(structuredFlagWords))];
  return (
    <>
      {topic.rationale && <p className="mt-1 max-w-prose break-words text-sm leading-6 text-ink-secondary">{topic.rationale}</p>}
      {followUps && <p className="mt-1 text-meta text-ink-tertiary">Follow-ups: {followUps}</p>}
      {flags.length > 0 && (
        <ul aria-label="Notes" className="mt-1 space-y-0.5">
          {flags.map((flag) => (
            <li key={flag} className="text-meta text-ink-secondary">
              {flag}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

function CheckItem({ topic, find, onOpen }: { topic: StructuredTopicView; find: TurnFinder; onOpen: (turn: PlacedTurn) => void }) {
  const live = structuredLiveGate(topic.liveGate);
  const notAsked = structuredTopicNotAsked(topic.status);
  return (
    <li className="py-3">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h3 className="min-w-0 break-words text-sm font-semibold text-ink">{topic.title || 'Must-have check'}</h3>
        {notAsked ? (
          <span className="text-label text-ink-secondary">Not asked</span>
        ) : (
          topic.result && <Reading words={structuredCheckWords(topic.result)} family={CHECK_FAMILY[topic.result]} />
        )}
      </div>
      <p className="mt-0.5 text-meta text-ink-tertiary">
        {notAsked ? structuredStatusWords(topic.status) : (
          <>
            {topic.result && <>After the call: {structuredCheckWords(topic.result)}. </>}
            During the call: {live ? structuredCheckWords(live) : 'no decision'}.
          </>
        )}
      </p>
      <TopicNotes topic={topic} />
      <Quotes evidence={topic.evidence} find={find} onOpen={onOpen} />
      <StaffDetails topic={topic} check />
    </li>
  );
}

function TopicItem({ topic, find, onOpen }: { topic: StructuredTopicView; find: TurnFinder; onOpen: (turn: PlacedTurn) => void }) {
  const kind = structuredKindWords(topic.kind);
  const notAsked = structuredTopicNotAsked(topic.status);
  const criteria = topic.kind === 'criteria' ? structuredCriteriaResult(topic.criteria, topic.confirmed) : null;
  const status = notAsked ? null : structuredStatusWords(topic.status);
  // Kind, the weight (staff only: absent for a shared viewer) and how far the topic was answered.
  const meta = [kind, typeof topic.weightBps === 'number' ? `Weight ${formatWeightPercent(topic.weightBps)}` : null, status]
    .filter(Boolean)
    .join(' · ');
  let reading: ReactNode;
  if (notAsked) reading = <span className="text-label text-ink-secondary">Not asked</span>;
  else if (criteria) reading = <Reading words={structuredCheckWords(criteria)} family={CHECK_FAMILY[criteria]} />;
  else if (topic.signalWord) reading = <SignalReading topic={topic} />;
  else reading = <span className="text-label text-ink-secondary">{topic.rated ? 'No rating' : 'Not rated'}</span>;
  return (
    <li className="py-3">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
        <div className="min-w-0">
          <h4 className="break-words text-sm font-semibold text-ink">{topic.title || 'Topic'}</h4>
          {meta && <p className="text-meta text-ink-tertiary">{meta}</p>}
        </div>
        {reading}
      </div>
      {notAsked && <p className="mt-0.5 text-meta text-ink-tertiary">{structuredStatusWords(topic.status)}</p>}
      <TopicNotes topic={topic} />
      <Quotes evidence={topic.evidence} find={find} onOpen={onOpen} />
      <StaffDetails topic={topic} check={false} />
    </li>
  );
}

export function StructuredResult({ review, structured, candidateName, onOpenTurn }: StructuredResultProps) {
  const { attempts, assessment } = review;
  // Evidence and flagged turns belong to the attempt that was scored, whichever attempt is on screen.
  const scoredIndex = assessment ? attempts.findIndex((item) => item.session_id === assessment.session_id) : -1;
  const scored = scoredIndex >= 0 ? attempts[scoredIndex] : null;
  const scoredLabel = attempts.length > 1 && scoredIndex >= 0 ? attemptLabels(attempts)[scoredIndex] : null;
  const turns: PlacedTurn[] = scored ? placeTurns(scored, candidateName, null) : [];
  const find: TurnFinder = (turnIndex) => {
    const matches = turns.filter((turn) => turn.turn_index === turnIndex);
    return matches.length === 1 ? matches[0] : null;
  };
  const open = (turn: PlacedTurn) => {
    if (scored) onOpenTurn({ sessionId: scored.session_id, row: turn.row, sec: turn.startSec });
  };

  const verdict = structuredVerdictOf(structured);
  const headline = verdict ? null : structuredNoVerdictSentence(structured);
  const reasons = structured.reasons.filter((reason) => !headline || !reasonRepeatsHeadline(reason.text, headline));
  const coverage = structuredCoverageSentence(structured.coverage);
  const warnings = structuredWarningSentences(structured.warnings);
  // The recording's own notices (partial, audio only, a Meet video still saving), as on a role-play.
  const recordingChecks = trustChecks(null, scored).map((check) => check.text);
  const checks = [...warnings, ...recordingChecks];
  const sections = structured.sections.filter((section) => section.topics.length > 0);
  // A skipped topic is shown once: in its place when the page draws it there, else in the list below.
  const shownIds = new Set([...structured.mustHaves, ...sections.flatMap((section) => section.topics)].map((topic) => topic.id));
  const skippedElsewhere = structured.skipped.filter((topic) => !shownIds.has(topic.id));
  const botLine = structured.botName
    ? `${structured.botName}${structured.botVersion !== null ? `, version ${structured.botVersion}` : ''}`
    : null;

  return (
    <div className="grid gap-x-8 gap-y-6 lg:grid-cols-[minmax(0,1fr)_21rem]">
      <div className="min-w-0 space-y-6">
        <Section
          title="AI recommendation"
          aside={<span className="text-meta text-ink-tertiary">AI rating of this interview. Not a hiring decision.</span>}
        >
          <div className="mt-3 space-y-3">
            {verdict ? (
              <VerdictBlock verdict={verdict} provisionalNote={null} thresholds={null} />
            ) : (
              <div>
                <p className="text-section text-ink">{headline}</p>
                {structured.state === 'cut_short' && (
                  <p className="mt-1 text-sm text-ink-secondary">No verdict was given, and the R1 status was not changed.</p>
                )}
              </div>
            )}
            {reasons.length > 0 && (
              <div>
                <p className="text-label font-medium text-ink">{verdict ? 'Why' : 'Details'}</p>
                <ul className="mt-1 list-disc space-y-1 pl-5 text-sm text-ink-secondary">
                  {reasons.map((reason, index) => (
                    <li key={`${reason.code}-${index}`} className="break-words">
                      {reason.text}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {coverage && (
              <p className="text-sm text-ink-secondary">
                <span className="font-medium text-ink">Coverage: </span>
                {coverage}
              </p>
            )}
            {scoredLabel && <p className="text-sm text-ink-secondary">This result is for {scoredLabel}.</p>}
          </div>
        </Section>

        {structured.mustHaves.length > 0 && (
          <Section title="Must-have checks">
            <ul aria-label="Must-have checks" className="divide-y divide-line">
              {structured.mustHaves.map((topic) => (
                <CheckItem key={topic.id} topic={topic} find={find} onOpen={open} />
              ))}
            </ul>
          </Section>
        )}

        {sections.length > 0 && (
          <Section title="Main interview">
            <div className="divide-y divide-line">
              {sections.map((section, index) => (
                <div key={section.id ?? index} className="pt-4">
                  <h3 className="break-words text-sm font-semibold text-ink">{section.title || `Section ${index + 1}`}</h3>
                  {section.goal?.trim() && (
                    <p className="mt-0.5 max-w-prose break-words text-sm text-ink-secondary">
                      <span className="text-meta font-medium text-ink-tertiary">What you want to learn: </span>
                      {section.goal.trim()}
                    </p>
                  )}
                  <ul aria-label={section.title || `Section ${index + 1}`} className="divide-y divide-line">
                    {section.topics.map((topic) => (
                      <TopicItem key={topic.id} topic={topic} find={find} onOpen={open} />
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          </Section>
        )}

        {skippedElsewhere.length > 0 && (
          <Section title="Not asked">
            <ul className="divide-y divide-line">
              {skippedElsewhere.map((topic) => (
                <li key={topic.id} className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5 py-2 text-sm">
                  <span className="min-w-0 break-words text-ink">{topic.title || 'Topic'}</span>
                  <span className="text-meta text-ink-tertiary">{structuredStatusWords(topic.status)}</span>
                </li>
              ))}
            </ul>
          </Section>
        )}
      </div>

      <div className="min-w-0 space-y-6">
        <Section title="Check before trusting it">
          {checks.length === 0 && structured.audit.length === 0 ? (
            <p className="pt-3 text-sm text-ink-secondary">Nothing to flag.</p>
          ) : (
            <>
              {checks.length > 0 && (
                <ul className="divide-y divide-line">
                  {checks.map((text) => (
                    <li key={text} className="py-2 text-sm text-ink">
                      {text}
                    </li>
                  ))}
                </ul>
              )}
              {structured.audit.length > 0 && (
                <div className="pt-3">
                  <p className="text-sm font-medium text-ink">{structured.auditNote ?? 'Lexy may have said something about pay, dates or terms'}</p>
                  <p className="mt-0.5 text-meta text-ink-tertiary">Listen to these turns. This never changes the verdict.</p>
                  <ul aria-label="Turns to check" className="mt-2 space-y-1.5">
                    {structured.audit.map((entry, index) => (
                      <li key={`${entry.turnIndex}-${index}`}>
                        <TurnButton turnIndex={entry.turnIndex} find={find} onOpen={open}>
                          Lexy may have mentioned {structuredAuditWords(entry.flags)}
                        </TurnButton>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </>
          )}
        </Section>
        {(botLine || structured.roleName) && (
          <Section title="Interview">
            <dl className="mt-3 space-y-2 text-sm">
              {botLine && (
                <div>
                  <dt className="text-meta font-medium text-ink-tertiary">Interview bot</dt>
                  <dd className="break-words text-ink">{botLine}</dd>
                </div>
              )}
              {structured.roleName && (
                <div>
                  <dt className="text-meta font-medium text-ink-tertiary">Role Lexy named</dt>
                  <dd className="break-words text-ink">{structured.roleName}</dd>
                </div>
              )}
            </dl>
          </Section>
        )}
      </div>
    </div>
  );
}
