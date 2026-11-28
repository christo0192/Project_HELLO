/**
 * The staged role-play's call map, inside Overview (M037). One row per stage with its actual interval on
 * the role-play clock beside the nominal plan, and under each what happened there: the four facts and
 * how each was found, every objection's surface, reason, test and the whole progression of answers, the
 * pricing path, price raised early (parked and noted for HR) and the red flags. Every place in the call
 * is a button that opens the recording at that turn, as a quote does in the scorecard.
 *
 * Only a staged attempt reaches this panel (`stagedCallMapFor` is null for legacy). An incomplete,
 * truncated, unreadable or withheld map says so in words before anything else, and a withheld one shows
 * the stage timings only.
 *
 * It prints positions through the host's `Chip`, so the review screen's one position style stays in the
 * files that own it.
 */
import { useId } from 'react';
import type { ComponentType, ReactNode } from 'react';
import { InlineNotice, StatusBadge } from '../design';
import { clockText } from '../../lib/r1-recording';
import type { StagedCallMapView, StagedEvidence, StagedObjectionRow, StagedStageRow } from '../../lib/r1-staged-review';

export interface CallMapChipProps {
  turnIndex: number;
  sec: number | null;
}

export interface CallMapPanelProps {
  view: StagedCallMapView;
  Chip: ComponentType<CallMapChipProps>;
  onOpen: (evidence: StagedEvidence) => void;
}

const STATE_NOTICE: Readonly<Record<StagedCallMapView['state'], string | null>> = {
  complete: null,
  incomplete: 'This call map is incomplete: the interview ended, or its record stopped, before every stage was accounted for. Read the parts below as partial.',
  truncated: 'This call map was cut short to fit its size limit. Some evidence is missing, so the staged score is not available.',
  unavailable: 'The call map for this staged attempt is missing or could not be read. The current score and the transcript are unaffected.',
  withheld: 'An appeal blocks use of this result, so only the stage timings are shown.',
};

const focusRing =
  'focus:outline-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ink)]';

function Evidence({ evidence, label, Chip, onOpen }: { evidence: StagedEvidence | null; label: ReactNode; Chip: CallMapPanelProps['Chip']; onOpen: CallMapPanelProps['onOpen'] }) {
  const body = (
    <>
      {evidence?.turnIndex != null ? <Chip turnIndex={evidence.turnIndex} sec={evidence.startSec} /> : null}
      <span className="min-w-0 text-sm text-ink">
        {label}
        {evidence?.quote && (
          <>
            {' '}
            <span className="bg-wash">“{evidence.quote}”</span>
            {/* No span was recorded: this is the whole turn, for the reviewer to find the claim in. */}
            {evidence.wholeTurn && <span className="text-ink-tertiary"> (the whole turn)</span>}
          </>
        )}
        {evidence && evidence.turnIndex === null && <span className="text-ink-tertiary"> (turn unknown)</span>}
      </span>
    </>
  );
  const shape = 'flex w-full items-start gap-2 rounded-control border px-2.5 py-1.5 text-left';
  if (!evidence || evidence.row === null) return <p className={`${shape} border-line`}>{body}</p>;
  return (
    <button
      type="button"
      onClick={() => onOpen(evidence)}
      className={`${shape} border-[var(--control)] transition-colors duration-hover ease-out hover:bg-surface-secondary ${focusRing}`}
    >
      {body}
    </button>
  );
}

const claims = (n: number) => (n === 1 ? '1 claim to check' : `${n} claims to check`);
/** Repeated instances past the listed ones: counted exactly, said plainly, never silently dropped. */
const notListed = (n: number, noun: string) => `${n} ${noun}${n === 1 ? ' was' : 's were'} counted but not listed.`;

function interval(stage: StagedStageRow): string {
  if (!stage.reached) return 'Not reached';
  const from = stage.fromSec === null ? '?' : clockText(stage.fromSec);
  const to = stage.toSec === null ? 'not closed' : clockText(stage.toSec);
  return `${from} to ${to}`;
}

function ObjectionBlock({ objection, Chip, onOpen }: { objection: StagedObjectionRow; Chip: CallMapPanelProps['Chip']; onOpen: CallMapPanelProps['onOpen'] }) {
  const progression = objection.answers.map((answer) => answer.words).join(', then ');
  return (
    <div className="space-y-1.5">
      <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
        <span className="font-medium text-ink">{objection.label}</span>
        <StatusBadge tone="neutral" wrap>
          {objection.resolved ? 'Resolved' : 'Not resolved'}
        </StatusBadge>
      </p>
      {objection.surface ? (
        <Evidence evidence={objection.surface} label={`Raised${objection.reasonLabel ? `, reason: ${objection.reasonLabel}` : ''}`} Chip={Chip} onOpen={onOpen} />
      ) : (
        <p className="text-sm text-ink-tertiary">Not raised.</p>
      )}
      {objection.test && <Evidence evidence={objection.test} label="Her test question" Chip={Chip} onOpen={onOpen} />}
      {objection.answers.length > 0 ? (
        <>
          <p className="text-sm text-ink-secondary">Answers: {progression}.</p>
          {objection.answers.map((answer, index) => (
            <Evidence key={index} evidence={answer.evidence} label={`Answer ${index + 1}: ${answer.words}`} Chip={Chip} onOpen={onOpen} />
          ))}
        </>
      ) : (
        objection.surface && <p className="text-sm text-ink-tertiary">No answer was classified.</p>
      )}
      {objection.counted && (
        <Evidence evidence={objection.counted.evidence} label={`Answer counted for this worry: ${objection.counted.words}`} Chip={Chip} onOpen={onOpen} />
      )}
    </div>
  );
}

export function CallMapPanel({ view, Chip, onOpen }: CallMapPanelProps) {
  const id = useId();
  const notice = STATE_NOTICE[view.state];
  const detail = view.state !== 'withheld' && view.state !== 'unavailable';
  const objectionOf = (stage: StagedStageRow) => view.objections.find((objection) => objection.stage === stage.id) ?? null;
  const rows = view.stages.filter((stage) => stage.id !== 'finish');

  return (
    <section aria-labelledby={id} data-call-map={view.state}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5 border-b border-line pb-2">
        <h2 id={id} className="text-section text-ink">
          Role-play call map
        </h2>
        <span className="text-meta text-ink-tertiary">Role-play clock, with the plan beside it</span>
      </div>

      {notice && (
        <InlineNotice tone={view.state === 'withheld' ? 'neutral' : 'warning'} role="none" className="mt-3">
          {notice}
        </InlineNotice>
      )}
      {view.aggregated && <p className="mt-2 text-sm text-ink-secondary">Repeated entries are counted rather than listed.</p>}
      {view.skipped > 0 && (
        <p className="mt-2 text-sm text-ink-secondary">
          {view.skipped === 1 ? 'One entry could not be read and is left out.' : `${view.skipped} entries could not be read and are left out.`}
        </p>
      )}

      {detail && (view.redFlags.length > 0 || view.redFlagsNotListed > 0) && (
        <div className="mt-3 space-y-1.5">
          <p className="flex flex-wrap items-center gap-2 text-sm font-semibold text-ink">
            Red flags for HR
            <StatusBadge tone="ink">{claims(view.redFlags.length + view.redFlagsNotListed)}</StatusBadge>
          </p>
          {view.redFlags.map((flag) => (
            <Evidence key={flag.key} evidence={flag.evidence} label={`${flag.words}. ${flag.certainty}.`} Chip={Chip} onOpen={onOpen} />
          ))}
          {view.redFlagsNotListed > 0 && <p className="text-sm text-ink-secondary">{notListed(view.redFlagsNotListed, 'more red flag')}</p>}
        </div>
      )}

      {rows.length > 0 && (
        <ol aria-label="Stages" className="divide-y divide-line">
          {rows.map((stage) => {
            const objection = detail ? objectionOf(stage) : null;
            return (
              <li key={stage.id} className="space-y-2 py-3">
                <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                  <p className="text-sm font-semibold text-ink">{stage.label}</p>
                  <p className="text-meta tabular-nums text-ink-secondary">
                    {interval(stage)}
                    <span className="text-ink-tertiary">
                      {' '}
                      (planned {clockText(stage.plannedFromSec)} to {clockText(stage.plannedToSec)})
                    </span>
                  </p>
                </div>
                {stage.exitWords && <p className="text-sm text-ink-secondary">{stage.exitWords}.</p>}
                {stage.reached && stage.start && stage.start.row !== null && (
                  <Evidence evidence={stage.start} label={`Start of ${stage.label.toLowerCase()}`} Chip={Chip} onOpen={onOpen} />
                )}

                {detail && stage.id === 'discovery' && (
                  <div className="space-y-1.5">
                    <p className="text-sm font-medium text-ink">Discovery across the call</p>
                    {view.facts.map((fact) => (
                      <Evidence key={fact.id} evidence={fact.evidence} label={`${fact.label}: ${fact.words}`} Chip={Chip} onOpen={onOpen} />
                    ))}
                  </div>
                )}

                {objection && <ObjectionBlock objection={objection} Chip={Chip} onOpen={onOpen} />}

                {detail && stage.id === 'pricing' && (
                  <div className="space-y-1.5">
                    <p className="text-sm text-ink">
                      Pricing path: <span className="text-ink-secondary">{view.pricingBranch?.words ?? 'Not recorded'}</span>
                    </p>
                    {view.pricingBranch?.evidence.map((evidence, index) => (
                      <Evidence key={index} evidence={evidence} label="Fact the path rests on" Chip={Chip} onOpen={onOpen} />
                    ))}
                    {(view.earlyPrices.length > 0 || view.earlyPricesNotListed > 0) && (
                      <>
                        <p className="text-sm text-ink">Price raised before pricing</p>
                        {view.earlyPrices.map((price) => (
                          <Evidence
                            key={price.key}
                            evidence={price.evidence}
                            label={price.parkedAloud ? 'Early price mention, parked aloud' : 'Early price mention, noted for HR'}
                            Chip={Chip}
                            onOpen={onOpen}
                          />
                        ))}
                        {view.earlyPricesNotListed > 0 && (
                          <p className="text-sm text-ink-secondary">{notListed(view.earlyPricesNotListed, 'more early price mention')}</p>
                        )}
                      </>
                    )}
                  </div>
                )}

                {detail && stage.id === 'decision_close' && view.enrolment && (
                  <div className="space-y-1.5">
                    <p className="text-sm text-ink">{view.enrolment.words}</p>
                    {/* Said here too: the map is HR's record of the outcome even when the second score is absent. */}
                    {view.enrolment.conditions.length > 0 && (
                      <p className="text-sm text-ink-secondary">Conditions: {view.enrolment.conditions.join('; ')}.</p>
                    )}
                    {view.enrolment.reason && <p className="text-sm text-ink-secondary">{view.enrolment.reason}</p>}
                    {view.enrolment.ask && <Evidence evidence={view.enrolment.ask} label="The enrolment ask" Chip={Chip} onOpen={onOpen} />}
                  </div>
                )}
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}
