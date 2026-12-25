/**
 * The bot's length, as one line at the top of the Questions tab: "Estimated length: about 20 minutes".
 * There is no maximum: Lexy takes the time each topic needs. Over the 60-minute safety stop a second
 * line says what happens then, in words; it never blocks publishing.
 */
import { estimateMinutes, estimateOverSafetyStop } from '../../lib/lexy-bots-estimate';
import { LENGTH_FIELD_ID, issueWords } from './script-model';

export function EstimatedLength({ seconds }: { seconds: number }) {
  const minutes = estimateMinutes(seconds);
  return (
    <div id={LENGTH_FIELD_ID} tabIndex={-1} className="flex flex-col gap-1" data-lexy-length="">
      <p className="text-label tabular-nums text-ink">{`Estimated length: about ${minutes} minutes`}</p>
      {estimateOverSafetyStop(seconds) && <p className="text-label font-medium text-warning-text">{issueWords('estimate_over_safety_stop')}</p>}
    </div>
  );
}
