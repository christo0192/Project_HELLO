/**
 * WhatsApp page, Overview tab (M052 design 6.2): the switches of both bots, today's message counts
 * against the limits, whether sending runs, the jobs Lexy cannot see R1 for, and Lexy's test numbers.
 *
 * Every switch asks first and says in one line what the change will do (SWITCH_COPY). Only admins
 * see switches they can flip; everyone else sees On or Off. Each change sends the version the page
 * read; when someone else changed a switch first the API refuses (409) and the page reloads.
 *
 * M054 adds two rows on the same pattern: "Replies from the team" (GET/POST /api/whatsapp/staff-reply/
 * settings|switch; no row while that read is not there) and M053's "Call me now button" (the overview's
 * `tap` field and POST /switches `{switch: 'tap'}`; no row when `tap` is null or absent). The tap switch
 * answers 409 `not_armed` while the server setting is off, said in its own words.
 *
 * M063 adds "Book a call time" on the same pattern (the overview's `book` field and POST /switches
 * `{switch: 'book'}`; no row when `book` is null or absent). While the server setting is off
 * (`book.armed` false) a line under the row says so, and the switch's 409 `not_armed` reads the same way.
 *
 * M066 adds "Natural chat" (both bots) the same way: the overview's `natural` field and `{switch: 'natural'}`; under it
 * "Hinglish replies", drawn only when the overview says whether it is on (`natural.hinglish`).
 */
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../../api';
import { formatDateTime } from '../../lib/datetime';
import {
  SWITCH_COPY,
  type SwitchCopy,
  type WhatsappOverview,
  type WhatsappOverviewBook,
  type WhatsappOverviewNatural,
  type WhatsappOverviewTap,
  type WhatsappSwitchName,
} from '../../lib/whatsapp';
import {
  BOOK_NOT_ARMED_HINT,
  BOOK_NOT_ARMED_LINE,
  EXTRA_SWITCH_COPY,
  NATURAL_NOT_ARMED_HINT,
  NATURAL_NOT_ARMED_LINE,
  NATURAL_PART_HINT,
  TAP_NOT_ARMED_LINE,
  TAP_TEMPLATE_HINT,
  tapWaitLine,
  type ExtraSwitchName,
} from '../../lib/whatsapp-staff-reply';
import type { WhatsappStaffReplySettings } from '../../lib/whatsapp-staff-reply-types';
import { Button, Dialog, GlassPanel, InlineNotice, SectionHeader, StatusBadge, Switch, TextField, Field, cx } from '../design';
import { isNotArmed, whatsappErrorLine } from './whatsappErrors';

type AnySwitch = WhatsappSwitchName | ExtraSwitchName;

interface PendingSwitch {
  name: AnySwitch;
  on: boolean;
}

/** M066: "Natural chat" and its parts: one version, one server setting. */
function isNaturalSwitch(name: AnySwitch): name is 'natural' | 'natural_times' {
  return name === 'natural' || name === 'natural_times';
}

function copyOf(name: AnySwitch): SwitchCopy {
  return name === 'staff_reply' || name === 'tap' || name === 'book' || isNaturalSwitch(name) || name === 'natural_hinglish' ? EXTRA_SWITCH_COPY[name] : SWITCH_COPY[name];
}

export function WhatsappOverviewTab({
  overview,
  canSwitch,
  onChanged,
  onOpenTab,
}: {
  overview: WhatsappOverview;
  canSwitch: boolean;
  /** Read the overview again (after a change, or after a version conflict). */
  onChanged: () => void;
  onOpenTab: (tab: 'conversations' | 'questions') => void;
}) {
  const [pending, setPending] = useState<PendingSwitch | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const returnRef = useRef<HTMLElement | null>(null);
  const [staffReply, setStaffReply] = useState<WhatsappStaffReplySettings | null>(null);
  const s = overview.switches;
  const lexyHeld = s.lexy.auto_held;
  const tap: WhatsappOverviewTap | null = overview.tap && typeof overview.tap === 'object' ? overview.tap : null;
  const book: WhatsappOverviewBook | null = overview.book && typeof overview.book === 'object' ? overview.book : null;
  const natural: WhatsappOverviewNatural | null = overview.natural && typeof overview.natural === 'object' ? overview.natural : null;

  // M054: the staff reply switch has its own read; while it is not there the row is not drawn.
  const readStaffReply = useCallback(async () => {
    try {
      const r = await api.getWhatsappStaffReplySettings();
      setStaffReply(r && typeof r === 'object' && typeof r.version === 'number' ? r : null);
    } catch {
      setStaffReply(null);
    }
  }, []);
  useEffect(() => {
    void readStaffReply();
  }, [readStaffReply]);

  function ask(name: AnySwitch, on: boolean, from: HTMLElement | null) {
    returnRef.current = from;
    setError(null);
    setNotice(null);
    setPending({ name, on });
  }

  async function confirm() {
    if (!pending) return;
    setBusy(true);
    setError(null);
    try {
      if (pending.name === 'staff_reply') {
        await api.setWhatsappStaffReplySwitch(pending.on, staffReply?.version ?? s.version);
      } else if (pending.name === 'tap') {
        await api.setWhatsappTapSwitch(pending.on, tap?.version ?? s.version);
      } else if (pending.name === 'book') {
        await api.setWhatsappBookSwitch(pending.on, book?.version ?? s.version);
      } else if (isNaturalSwitch(pending.name)) {
        await api.setWhatsappNaturalSwitch(pending.on, natural?.version ?? s.version, pending.name);
      } else if (pending.name === 'natural_hinglish') {
        await api.setWhatsappHinglishSwitch(pending.on, natural?.version ?? s.version);
      } else {
        await api.setWhatsappSwitch(pending.name, pending.on, s.version);
      }
      setNotice(`${copyOf(pending.name).title} is now ${pending.on ? 'on' : 'off'}.`);
      setPending(null);
      onChanged();
      void readStaffReply();
    } catch (e) {
      setError(
        pending.name === 'tap' && isNotArmed(e)
          ? TAP_NOT_ARMED_LINE
          : pending.name === 'book' && isNotArmed(e)
            ? BOOK_NOT_ARMED_LINE
            : (isNaturalSwitch(pending.name) || pending.name === 'natural_hinglish') && isNotArmed(e)
              ? NATURAL_NOT_ARMED_LINE
              : whatsappErrorLine(e, 'switch'),
      );
      onChanged();
      void readStaffReply();
    } finally {
      setBusy(false);
    }
  }

  const switchRow = (name: Exclude<AnySwitch, 'cold_rule'>, checked: boolean) => (
    <SwitchRow key={name} name={name} checked={checked} canSwitch={canSwitch} onAsk={ask} />
  );

  const copy = pending ? copyOf(pending.name) : null;
  const t = overview.today;

  return (
    <div className="space-y-6">
      {notice && (
        <InlineNotice tone="success" role="status">
          {notice}
        </InlineNotice>
      )}
      {lexyHeld && (
        <InlineNotice tone="warning" role="status">
          Lexy's invites on R1 are paused by themselves: many candidates entered R1 at once
          {s.lexy.auto_held_at ? ` (${formatDateTime(s.lexy.auto_held_at)})` : ''}. Check those candidates in Ashby, then
          switch Lexy invites on R1 on again to carry on from now.
        </InlineNotice>
      )}
      {!overview.config.can_send && (
        <InlineNotice tone="info">
          WhatsApp is not connected yet, so no message can go out. The switches can still be set.
        </InlineNotice>
      )}
      {overview.config.can_send && !overview.sender.healthy && (
        <InlineNotice tone="warning">
          Sending is not running right now{overview.sender.last_beat_at ? ` (last seen ${formatDateTime(overview.sender.last_beat_at)})` : ''}. Messages wait until it runs again.
        </InlineNotice>
      )}
      {!overview.config.public_booking_on && (
        <InlineNotice tone="info">The interview booking page is not open, so Lexy cannot invite anyone.</InlineNotice>
      )}

      <div className="grid gap-4 lg:grid-cols-2">
        <GlassPanel as="section" level="ruled" padding="md" aria-labelledby="wa-christy-heading">
          <SectionHeader id="wa-christy-heading" level={2} title="Christy" description="Phone screening. WhatsApp before her calls." />
          <div className="mt-3 divide-y divide-rule">
            {switchRow('warm', s.christy.warm)}
            {switchRow('cold', s.christy.cold)}
            {switchRow('tests', s.christy.tests)}
            <ColdRuleRow inForce={s.christy.cold_rule_in_force} canEnd={canSwitch && !s.christy.cold && !s.christy.tests} onAsk={ask} />
            {tap && (
              <SwitchRow name="tap" checked={tap.on} canSwitch={canSwitch} onAsk={ask}>
                <p className="mt-1 text-meta text-ink-secondary">{tapWaitLine(tap.wait_minutes)}</p>
                {!tap.template_ready && <p className="mt-1 text-meta text-ink-secondary">{TAP_TEMPLATE_HINT}</p>}
                <div role="group" aria-label="Call me now today">
                  <dl className="mt-2 grid grid-cols-2 gap-x-6 gap-y-2">
                    <Figure label="Taps today" value={String(tap.today.taps)} />
                    <Figure label="Called within 2 minutes" value={String(tap.today.dialled_2min)} />
                    <Figure label="Missed after a tap" value={String(tap.today.missed)} />
                    <Figure label="Could not call" value={String(tap.today.lapsed)} />
                  </dl>
                </div>
              </SwitchRow>
            )}
            {book && (
              <SwitchRow name="book" checked={book.on} canSwitch={canSwitch} onAsk={ask}>
                {!book.armed && <p className="mt-1 text-meta text-ink-secondary">{BOOK_NOT_ARMED_HINT}</p>}
              </SwitchRow>
            )}
          </div>
        </GlassPanel>

        <GlassPanel as="section" level="ruled" padding="md" aria-labelledby="wa-lexy-heading">
          <SectionHeader id="wa-lexy-heading" level={2} title="Lexy" description="AI interview on Google Meet. WhatsApp invite and chat." />
          <div className="mt-3 divide-y divide-rule">
            {switchRow('lexy_manual', s.lexy.manual)}
            {switchRow('lexy_auto', s.lexy.auto && !lexyHeld)}
            <TestNumbersRow count={s.lexy.test_numbers_count} version={s.version} canEdit={canSwitch} onChanged={onChanged} />
          </div>
        </GlassPanel>
      </div>

      <GlassPanel as="section" level="ruled" padding="md" aria-labelledby="wa-both-heading">
        <SectionHeader id="wa-both-heading" level={2} title="Both bots" />
        <div className="mt-3 divide-y divide-rule">
          <SwitchRow name="pause" checked={s.christy.paused} canSwitch={canSwitch} onAsk={ask}>
            {/* Review minor 6: an admin's pause stores the reason 'operator'; only another reason is a sending fault. */}
            {s.christy.paused && s.christy.pause_reason === 'operator' && (
              <p className="mt-1 text-meta text-ink-secondary">Paused by an admin.</p>
            )}
            {s.christy.paused && s.christy.pause_reason && s.christy.pause_reason !== 'operator' && (
              <p className="mt-1 text-meta text-ink-secondary">Paused by the system after a sending problem. Check the setup before switching it off.</p>
            )}
          </SwitchRow>
          {staffReply && switchRow('staff_reply', staffReply.on)}
          {natural && (
            <SwitchRow name="natural" checked={natural.on} canSwitch={canSwitch} onAsk={ask}>
              {!natural.armed && <p className="mt-1 text-meta text-ink-secondary">{NATURAL_NOT_ARMED_HINT}</p>}
            </SwitchRow>
          )}
          {natural && typeof natural.times === 'boolean' && (
            <SwitchRow name="natural_times" checked={natural.times} canSwitch={canSwitch} onAsk={ask}>
              {!natural.on && <p className="mt-1 text-meta text-ink-secondary">{NATURAL_PART_HINT}</p>}
            </SwitchRow>
          )}
          {natural && typeof natural.hinglish === 'boolean' && switchRow('natural_hinglish', natural.hinglish)}
        </div>
      </GlassPanel>

      <GlassPanel as="section" level="ruled" padding="md" aria-labelledby="wa-today-heading">
        <SectionHeader id="wa-today-heading" level={2} title="Today" description="First messages per day in India time. Replies are not counted." />
        <dl className="mt-3 grid gap-x-6 gap-y-3 sm:grid-cols-2 lg:grid-cols-4">
          <Figure label="First messages, both bots" value={`${t.used} of ${t.total_cap}`} />
          <Figure label="Christy" value={`${t.christy.warm} before calls, ${t.christy.cold} New Lead questions`} />
          <Figure label="Lexy" value={`${t.lexy.invites} invites, ${t.lexy.reminders} reminders (limit ${t.lexy_cap})`} />
          <Figure label="Kept for Christy" value={`${t.reserve} a day`} />
        </dl>
        <div className="mt-4 flex flex-wrap gap-2">
          <Button variant="secondary" size="sm" onClick={() => onOpenTab('conversations')}>
            {overview.needs_team === 1 ? '1 chat needs the team' : `${overview.needs_team} chats need the team`}
          </Button>
          <Button variant="secondary" size="sm" onClick={() => onOpenTab('questions')}>
            {overview.open_questions === 1 ? '1 question to answer' : `${overview.open_questions} questions to answer`}
          </Button>
        </div>
        {!overview.config.lexy_reminder_on && (
          <p className="mt-3 text-meta text-ink-secondary">Lexy's reminder after 48 hours is not set up yet, so no reminder goes.</p>
        )}
        {!overview.config.chat_enabled && (
          <p className="mt-1 text-meta text-ink-secondary">Chat answers are off: candidates who write get a fixed reply.</p>
        )}
      </GlassPanel>

      {overview.jobs_without_r1.length > 0 && (
        <GlassPanel as="section" level="ruled" padding="md" aria-labelledby="wa-r1-heading">
          <SectionHeader
            id="wa-r1-heading"
            level={3}
            title="Jobs where Lexy cannot see R1"
            description="Lexy's invites on R1 skip these jobs until an admin labels their R1 stage as R1 in Ashby Live Jobs, under Stages. A stage named exactly R1 in Ashby is found by itself."
          />
          <ul className="mt-3 space-y-1 text-body text-ink">
            {overview.jobs_without_r1.map((j) => (
              <li key={j.job_mapping_id} className="break-words [overflow-wrap:anywhere]">
                {j.job_title || 'Job not named'}
              </li>
            ))}
          </ul>
          {canSwitch && (
            <Link to="/ashby-mission-control" className="mt-3 inline-block text-label font-medium text-ink underline underline-offset-2">
              Open Ashby Live Jobs
            </Link>
          )}
        </GlassPanel>
      )}

      <Dialog
        open={pending !== null}
        onClose={() => (busy ? undefined : setPending(null))}
        idPrefix="wa-switch"
        title={copy && pending ? `${pending.on ? 'Switch on' : 'Switch off'}: ${copy.title}?` : 'Change switch'}
        description={copy && pending ? (pending.on ? copy.on : copy.off) : undefined}
        returnFocusRef={returnRef}
        busy={busy}
      >
        {error && (
          <InlineNotice tone="danger" role="alert" className="mb-3">
            {error}
          </InlineNotice>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="ghost" onClick={() => setPending(null)} disabled={busy}>
            Cancel
          </Button>
          <Button variant={pending?.on ? 'primary' : 'danger'} onClick={() => void confirm()} loading={busy}>
            {pending?.on ? 'Switch on' : 'Switch off'}
          </Button>
        </div>
      </Dialog>
    </div>
  );
}

function Figure({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0">
      <dt className="text-meta text-ink-secondary">{label}</dt>
      <dd className="mt-0.5 break-words text-body font-medium text-ink [overflow-wrap:anywhere]">{value}</dd>
    </div>
  );
}

function SwitchRow({
  name,
  checked,
  canSwitch,
  onAsk,
  children,
}: {
  name: Exclude<AnySwitch, 'cold_rule'>;
  checked: boolean;
  canSwitch: boolean;
  onAsk: (name: AnySwitch, on: boolean, from: HTMLElement | null) => void;
  /** Lines under the switch (M054: the tap row's wait and counts; the pause row's reason; M063: the book row's hint). */
  children?: ReactNode;
}) {
  const copy = copyOf(name);
  const line = checked ? copy.on : copy.whileOff;
  return (
    <div className="py-3 first:pt-0 last:pb-0" data-switch={name}>
      {canSwitch ? (
        <Switch
          checked={checked}
          onCheckedChange={(next) => onAsk(name, next, document.activeElement as HTMLElement | null)}
          label={copy.title}
          description={line}
        />
      ) : (
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="text-label font-medium text-ink">{copy.title}</p>
            <p className="text-meta text-ink-secondary">{line}</p>
          </div>
          <StatusBadge tone={checked ? 'success' : 'neutral'}>{checked ? 'On' : 'Off'}</StatusBadge>
        </div>
      )}
      {children}
    </div>
  );
}

function ColdRuleRow({
  inForce,
  canEnd,
  onAsk,
}: {
  inForce: boolean;
  canEnd: boolean;
  onAsk: (name: AnySwitch, on: boolean, from: HTMLElement | null) => void;
}) {
  return (
    <div className="flex flex-wrap items-start justify-between gap-3 py-3 last:pb-0">
      <div className="min-w-0 flex-1">
        <p className="text-label font-medium text-ink">{SWITCH_COPY.cold_rule.title}</p>
        <p className="text-meta text-ink-secondary">
          {inForce
            ? 'In force: Christy calls New Lead candidates only after they tap Yes.'
            : 'Not in force: New Lead candidates are called as before WhatsApp.'}
        </p>
      </div>
      {inForce && canEnd && (
        <Button variant="secondary" size="sm" onClick={(e) => onAsk('cold_rule', false, e.currentTarget)}>
          End the rule
        </Button>
      )}
    </div>
  );
}

function TestNumbersRow({
  count,
  version,
  canEdit,
  onChanged,
}: {
  count: number;
  version: number;
  canEdit: boolean;
  onChanged: () => void;
}) {
  const [phone, setPhone] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [clearOpen, setClearOpen] = useState(false);
  const clearRef = useRef<HTMLButtonElement | null>(null);
  const valid = /^\+91[6-9]\d{9}$/.test(phone.replace(/[\s-]/g, ''));

  async function add() {
    if (!valid) {
      setError('Type an Indian mobile number as +91 and ten digits.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await api.addLexyTestNumber(phone.replace(/[\s-]/g, ''), version);
      setPhone('');
      onChanged();
    } catch (e) {
      setError(whatsappErrorLine(e, 'test_number'));
    } finally {
      setBusy(false);
    }
  }

  async function clear() {
    setBusy(true);
    setError(null);
    try {
      await api.clearLexyTestNumbers(version);
      setClearOpen(false);
      onChanged();
    } catch (e) {
      setError(whatsappErrorLine(e, 'test_number'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="py-3 last:pb-0">
      <p className="text-label font-medium text-ink">Test numbers</p>
      <p className="text-meta text-ink-secondary">
        {count === 0
          ? 'None. A test number can get Lexy invites even while her switches are off.'
          : `${count} of 10. These numbers can get Lexy invites even while her switches are off. HIKU keeps only a fingerprint of each number, never the number.`}
      </p>
      {canEdit && (
        <form
          className="mt-2 flex flex-wrap items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void add();
          }}
        >
          <Field label="Add a test number" error={error ?? undefined} className="min-w-0 flex-1">
            {({ id, describedBy, invalid }) => (
              <TextField
                id={id}
                aria-describedby={describedBy}
                aria-invalid={invalid || undefined}
                inputMode="tel"
                autoComplete="off"
                placeholder="+91 98765 43210"
                value={phone}
                onChange={(e) => setPhone(e.target.value.slice(0, 20))}
                size="sm"
              />
            )}
          </Field>
          <Button type="submit" size="sm" variant="secondary" loading={busy} disabled={count >= 10}>
            Add
          </Button>
          {count > 0 && (
            <Button ref={clearRef} type="button" size="sm" variant="ghost" onClick={() => setClearOpen(true)} disabled={busy}>
              Remove all
            </Button>
          )}
        </form>
      )}
      <Dialog
        open={clearOpen}
        onClose={() => (busy ? undefined : setClearOpen(false))}
        idPrefix="wa-test-clear"
        title="Remove all test numbers?"
        description="Those numbers get no more Lexy invites while her switches are off."
        returnFocusRef={clearRef}
        busy={busy}
      >
        <div className={cx('flex flex-wrap justify-end gap-2')}>
          <Button variant="ghost" onClick={() => setClearOpen(false)} disabled={busy}>
            Cancel
          </Button>
          <Button variant="danger" onClick={() => void clear()} loading={busy}>
            Remove all
          </Button>
        </div>
      </Dialog>
    </div>
  );
}
