/**
 * The Meet bookings list: when, whom, where it is and why, where it came from (the public booking link
 * or Ashby), and when it was made and last changed.
 *
 * The read carries no name, so a row offers the way to the candidate and not who they are. It prints
 * words only: a status, a reason or a source by its code, an id and a version never reach the page. The
 * source is plain text with no colour: colour carries the four state families only. Every time is
 * India time and says so.
 *
 * Admins also get a "Staff trial" column (M044 S01): a switch per booking while it has no interview bot
 * yet, so staff can try the candidate-only video on their own bookings first. Once the bot exists the
 * switch goes and the column says what was chosen and what the bot records. The change itself is the
 * page's (`onStaffTrialChange`); this file only asks for it and says how it went.
 */
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Switch, TBody, THead, Table, Td, Th, Tr } from '../design';
import { Tag } from '../design/candidate';
import { apiErrorCopy } from '../../lib/api-error-copy';
import {
  meetBookingReasonText,
  meetBookingSlot,
  meetBookingSourceText,
  meetBookingStamp,
  meetBookingTerm,
  meetStaffTrialChangeable,
  meetStaffTrialRefusalText,
  meetVideoSourceText,
} from '../../lib/r1-meet-bookings';
import type { R1MeetBooking } from '../../lib/r1-meet-bookings';

/** Marks or unmarks one booking; resolves once the page shows the new value, rejects with the API's error. */
export type MeetStaffTrialChange = (booking: R1MeetBooking, next: boolean) => Promise<void>;

const ROW_LINK =
  'inline-flex min-h-6 items-center whitespace-nowrap font-medium text-ink underline underline-offset-2 hover:text-ink-secondary focus:outline-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ink)]';

const WIDE = 'hidden md:table-cell';

function Stamps({ booking }: { booking: R1MeetBooking }) {
  const created = meetBookingStamp(booking.created_at);
  const updated = meetBookingStamp(booking.updated_at);
  return (
    <>
      <p>Created {created}</p>
      {/* To the minute, as printed: a booking nobody has touched says one time, once. */}
      {updated !== created && <p>Updated {updated}</p>}
    </>
  );
}

function failureWords(error: unknown): string {
  const status = (error as { status?: unknown } | null)?.status;
  return (typeof status === 'number' ? meetStaffTrialRefusalText(status) : null) ?? apiErrorCopy(error);
}

/**
 * The staff-trial cell. While the marker can change: the switch, and one line kept free under it for
 * "Saving" or a refusal, so the row never changes height. After that: what was chosen, and what the
 * bot records.
 */
function StaffTrialCell({ booking, slotText, onChange }: {
  booking: R1MeetBooking;
  slotText: string;
  onChange: MeetStaffTrialChange;
}) {
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const video = meetVideoSourceText(booking.video_source);

  if (!meetStaffTrialChangeable(booking)) {
    if (booking.staff_trial !== true && booking.video_source !== 'candidate') return null;
    return (
      <div className="text-label text-ink-secondary">
        {booking.staff_trial === true && <p className="font-medium text-ink">Staff trial</p>}
        {video !== null && <p className="text-meta">{video}</p>}
      </div>
    );
  }

  const change = (next: boolean) => {
    if (saving) return;
    setSaving(true);
    setProblem(null);
    onChange(booking, next)
      .catch((error: unknown) => setProblem(failureWords(error)))
      .finally(() => setSaving(false));
  };

  return (
    <div className="min-w-[9rem]">
      <Switch
        size="sm"
        checked={booking.staff_trial === true}
        onCheckedChange={change}
        disabled={saving}
        aria-busy={saving}
        label={
          <>
            Staff trial<span className="sr-only"> for {slotText}</span>
          </>
        }
      />
      {/* Always here, so the row keeps its height and a change in it is announced. */}
      <p className="mt-1 min-h-4 max-w-xs text-meta text-ink-secondary" role="status" aria-live="polite">
        {saving ? 'Saving…' : problem}
      </p>
    </div>
  );
}

function BookingRow({ booking, onStaffTrialChange }: { booking: R1MeetBooking; onStaffTrialChange?: MeetStaffTrialChange }) {
  const { candidate_id: candidateId, round_id: roundId } = booking;
  const slot = meetBookingSlot(booking.start_at, booking.end_at);
  const term = meetBookingTerm(booking.status, booking.reason);
  const reason = meetBookingReasonText(booking.reason, booking.source);
  const source = meetBookingSourceText(booking.source);
  return (
    <Tr>
      <Td className="py-2.5">
        <p className="font-medium md:whitespace-nowrap">{slot.day}</p>
        <p className="text-label text-ink-secondary md:whitespace-nowrap">{slot.time}</p>
        {/* The columns this width has no room for. */}
        <div className="mt-0.5 text-meta text-ink-tertiary md:hidden">
          <p>Source: {source}</p>
          <Stamps booking={booking} />
        </div>
      </Td>
      <Td className="py-2.5">
        {candidateId === null ? (
          <span className="text-label text-ink-secondary">No candidate matched</span>
        ) : (
          // Every row says the same words, so each link carries its slot as its own name.
          <Link to={`/candidates/${candidateId}?tab=r1`} className={ROW_LINK}>
            Open candidate<span className="sr-only"> for {slot.text}</span>
          </Link>
        )}
        {roundId !== null && (
          <div className="mt-1">
            <Link to={`/interviews/${roundId}`} className={ROW_LINK}>
              Open R1 review<span className="sr-only"> for {slot.text}</span>
            </Link>
          </div>
        )}
      </Td>
      <Td className="py-2.5">
        <Tag tone={term.tone} srPrefix="Status:">{term.label}</Tag>
        {reason !== null && <p className="mt-1 max-w-xs text-meta text-ink-secondary">{reason}</p>}
      </Td>
      {onStaffTrialChange !== undefined && (
        <Td className="py-2.5">
          <StaffTrialCell booking={booking} slotText={slot.text} onChange={onStaffTrialChange} />
        </Td>
      )}
      <Td className={`${WIDE} whitespace-nowrap py-2.5 text-label text-ink-secondary`}>{source}</Td>
      <Td className={`${WIDE} whitespace-nowrap py-2.5 text-label text-ink-secondary`}>
        <Stamps booking={booking} />
      </Td>
    </Tr>
  );
}

export function MeetBookingsTable({ bookings, onStaffTrialChange }: {
  bookings: readonly R1MeetBooking[];
  /** Admins only: the staff-trial column, and how a change is made. Absent = no such column. */
  onStaffTrialChange?: MeetStaffTrialChange;
}) {
  return (
    <Table bare caption="Meet bookings" focusWhenScrolling>
      <THead>
        <tr>
          <Th>Slot (IST)</Th>
          <Th>Candidate</Th>
          <Th>Status</Th>
          {onStaffTrialChange !== undefined && <Th>Staff trial</Th>}
          <Th className={WIDE}>Source</Th>
          <Th className={WIDE}>Created and updated</Th>
        </tr>
      </THead>
      <TBody>
        {bookings.map((booking) => (
          <BookingRow key={booking.id} booking={booking} onStaffTrialChange={onStaffTrialChange} />
        ))}
      </TBody>
    </Table>
  );
}
