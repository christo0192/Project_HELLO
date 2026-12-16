/**
 * LaneAgentPickers: one job's "Cold bot" and "Warm bot" on Ashby Live Jobs (0208).
 *
 * Each picker offers only agents of its type. "Job's own agent" means the column is empty and the
 * job's main agent calls the lane when it is of that type (the effective agent, challenge M4).
 * Under each picker one always-visible line says who calls that stage now, or why nobody does
 * ("No cold bot attached: nobody in New Lead will be called"). A running test shows when it
 * ends, with End test and Check again. Admins save through a confirmation; anyone else reads.
 */
import { useEffect, useId, useState } from 'react';
import { Button, Combobox, Field, InlineNotice, cx } from '../design';
import type { ComboboxOption } from '../design';
import { ConfirmButton } from './ConfirmButton';
import {
  LANE_BOT,
  LANE_STAGE,
  endRoutingTest,
  jobLaneLine,
  routingErrorCopy,
  setMappingLanes,
  testLine,
  type Lane,
  type RoutingAgent,
  type RoutingControl,
  type RoutingJob,
  type RoutingTest,
} from '../../lib/phone-routing';

export interface LaneAgentPickersProps {
  job: RoutingJob;
  jobName: string;
  control: RoutingControl;
  agents: RoutingAgent[];
  tests: RoutingTest[];
  /** Name of any agent id (the page's roles list); falls back to "an agent". */
  agentName: (id: string | null) => string;
  canEdit: boolean;
  lanesEnabled: boolean;
  onChanged: () => Promise<void> | void;
  onTest: (lane: Lane, trigger: HTMLButtonElement) => void;
  onCheckTest: (test: RoutingTest, trigger: HTMLButtonElement) => void;
}

const LANES: Lane[] = ['cold', 'warm'];
const OWN = '';

/** What the picker shows as selected: the job's own column, else "Job's own agent". */
function initialChoice(lane: RoutingJob['cold']): string {
  return lane.own && lane.roleId ? lane.roleId : OWN;
}

export function LaneAgentPickers({
  job,
  jobName,
  control,
  agents,
  tests,
  agentName,
  canEdit,
  lanesEnabled,
  onChanged,
  onTest,
  onCheckTest,
}: LaneAgentPickersProps) {
  const rawId = useId().replace(/:/g, '-');
  const [choice, setChoice] = useState<Record<Lane, string>>({ cold: initialChoice(job.cold), warm: initialChoice(job.warm) });
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  // A fresh read (after a save or a switch) resets the pickers to what is saved.
  useEffect(() => {
    setChoice({ cold: initialChoice(job.cold), warm: initialChoice(job.warm) });
  }, [job.cold, job.warm]);

  const changed = LANES.some((l) => choice[l] !== initialChoice(job[l]));
  const jobTests = tests.filter((t) => t.mappingId === job.mappingId);

  async function save() {
    setError(null);
    setNote(null);
    try {
      await setMappingLanes(job.mappingId, choice.cold || null, choice.warm || null);
      setNote(`Bots saved for ${jobName}.`);
    } catch (e) {
      setError(routingErrorCopy(e));
    } finally {
      await onChanged();
    }
  }

  async function endTest(test: RoutingTest) {
    setError(null);
    setNote(null);
    try {
      await endRoutingTest(test.id);
      setNote('Test ended.');
    } catch (e) {
      setError(routingErrorCopy(e));
    } finally {
      await onChanged();
    }
  }

  function ownLabel(lane: Lane): string {
    const main = job.mainRoleId;
    const mainName = main ? agentName(main) : null;
    const fits = agents.some((a) => a.id === main && a.botType === lane);
    if (mainName && fits) return `Job's own agent (${mainName})`;
    return 'None';
  }

  const saveSummary = [
    `Save bots for ${jobName}?`,
    `Cold bot: ${choice.cold ? agentName(choice.cold) : ownLabel('cold')}.`,
    `Warm bot: ${choice.warm ? agentName(choice.warm) : ownLabel('warm')}.`,
    'People already queued are handed to the new bot before their next call; a call in progress finishes.',
  ].join(' ');

  return (
    <div className="col-span-full flex min-w-0 flex-col gap-3 rounded-control border border-glass-ring p-3" data-testid="lane-agents">
      <div className="grid min-w-0 grid-cols-1 gap-4 md:grid-cols-2">
        {LANES.map((lane) => {
          const options = agents.filter((a) => a.botType === lane);
          const pickerOptions: ComboboxOption[] = [
            { value: OWN, label: ownLabel(lane) },
            ...options.map((a) => ({ value: a.id, label: a.name })),
            // A saved bot that is no longer offered (archived, retyped) stays visible.
            ...(choice[lane] && !options.some((a) => a.id === choice[lane])
              ? [{ value: choice[lane], label: `${agentName(choice[lane])} (cannot call)` }]
              : []),
          ];
          const lineId = `${rawId}-${lane}-line`;
          const line = jobLaneLine(lane, job, control, agentName);
          const blocked = !job[lane].ok || job.status !== 'enabled';
          return (
            <div key={lane} className="flex min-w-0 flex-col gap-1.5">
              <Field label={`${LANE_BOT[lane]} (${LANE_STAGE[lane]})`} id={`${rawId}-${lane}`}>
                {({ id, labelId }) => (
                  <Combobox
                    id={id}
                    labelId={labelId}
                    value={choice[lane]}
                    onChange={(next) => setChoice((c) => ({ ...c, [lane]: next }))}
                    options={pickerOptions}
                    placeholder="Choose a bot"
                    searchLabel={`${LANE_BOT[lane]} options`}
                    listLabel={`${LANE_BOT[lane]}s`}
                    searchable={false}
                    disabled={!canEdit || !lanesEnabled}
                    aria-describedby={lineId}
                  />
                )}
              </Field>
              <p id={lineId} className={cx('text-xs leading-5', blocked ? 'text-warning-text' : 'text-ink-secondary')}>
                {line}
              </p>
            </div>
          );
        })}
      </div>

      {jobTests.map((t) => (
        <div key={t.id} className="flex flex-wrap items-center gap-2 text-sm text-ink">
          <span>{testLine(t)}</span>
          {canEdit && (
            <>
              <Button size="sm" variant="secondary" className="[@media(pointer:coarse)]:h-11" onClick={(e) => onCheckTest(t, e.currentTarget)}>
                Check again
              </Button>
              <Button size="sm" variant="secondary" className="[@media(pointer:coarse)]:h-11" onClick={() => void endTest(t)}>
                End test
              </Button>
            </>
          )}
        </div>
      ))}

      {error && (
        <InlineNotice tone="danger" role="alert">
          {error}
        </InlineNotice>
      )}
      <div role="status">{note && <p className="text-xs text-ink-secondary">{note}</p>}</div>

      {canEdit && (
        <div className="flex flex-wrap items-center gap-2">
          <ConfirmButton
            quiet
            triggerSize="md"
            variant="secondary"
            label="Save bots"
            confirmLabel="Save"
            disabled={!changed || !lanesEnabled}
            summary={saveSummary}
            onConfirm={save}
          />
          {LANES.map((lane) => (
            <Button
              key={lane}
              size="md"
              variant="secondary"
              aria-haspopup="dialog"
              disabled={!lanesEnabled || job.status !== 'enabled' || jobTests.some((t) => t.lane === lane)}
              onClick={(e) => onTest(lane, e.currentTarget)}
            >
              {lane === 'cold' ? 'Test cold bot' : 'Test warm bot'}
            </Button>
          ))}
        </div>
      )}
    </div>
  );
}
