/**
 * One application's TA reasons (API 0206 `calibration_detail`): the bot and TA line, the archive
 * reason, the stage reached and the path, each TA feedback card, our own bot cards as dates, and the
 * candidate's notes. Shared by the Calibration page's drawer and the candidate page's section.
 *
 * TEXT ONLY (CHALLENGE M15): every TA answer and note is staff free text, rendered as React text nodes
 * (`whitespace-pre-wrap` keeps its lines). Never `dangerouslySetInnerHTML`, never markdown: a typed
 * `<img onerror>` shows as the characters it is.
 */
import { StatusBadge, type StatusTone } from '../design';
import { formatDate, formatDateTime } from '../../lib/datetime';
import {
  AGREEMENT_LABELS,
  TA_LABELS,
  botLabel,
  readNote,
  type Agreement,
  type CalibrationAnswer,
  type CalibrationCard,
  type CalibrationDetail,
  type CalibrationNote,
} from '../../lib/calibration';

const AGREEMENT_TONES: Readonly<Record<Agreement, StatusTone>> = {
  agree: 'success',
  disagree: 'danger',
  borderline: 'warning',
  withdrawn: 'closed',
  pending: 'neutral',
};

const MILESTONE_WORDS: Readonly<Record<string, string>> = {
  christy: 'Christy', r1: 'R1', r2: 'R2', r3: 'R3', r4: 'R4', r5: 'R5', reference: 'Reference', offer: 'Offer', hired: 'Hired',
};

export function AgreementBadge({ agreement }: { agreement: Agreement }) {
  return <StatusBadge tone={AGREEMENT_TONES[agreement]}>{AGREEMENT_LABELS[agreement]}</StatusBadge>;
}

function answerValue(a: CalibrationAnswer): string | null {
  const parts: string[] = [];
  if (a.score !== undefined) parts.push(`Score ${a.score}`);
  if (a.label !== undefined) parts.push(a.label);
  if (a.labels !== undefined) parts.push(a.labels.join(', '));
  if (a.bool !== undefined) parts.push(a.bool ? 'Yes' : 'No');
  if (a.number !== undefined) parts.push(String(a.number));
  if (a.text !== undefined) parts.push(a.text);
  return parts.length > 0 ? parts.join(' · ') : null;
}

/** One TA card; its title is one level below the section title it sits under. */
export function TaCard({ card, headingLevel = 4 }: { card: CalibrationCard; headingLevel?: 4 | 5 }) {
  const H = headingLevel === 4 ? 'h4' : 'h5';
  return (
    <article className="rounded-md border border-line p-3" aria-label={`Feedback card${card.form_title ? `: ${card.form_title}` : ''}`}>
      <header className="flex flex-wrap items-baseline justify-between gap-2">
        <H className="text-body font-medium text-ink">{card.form_title ?? 'Feedback form'}</H>
        {card.overall_label && <StatusBadge tone="ink">{card.overall_label}</StatusBadge>}
      </header>
      <p className="mt-1 text-meta text-ink-secondary">
        {[card.author_name ?? 'TA', card.submitted_at ? formatDateTime(card.submitted_at) : null, card.stage_title ? `in ${card.stage_title}` : null]
          .filter(Boolean).join(' · ')}
      </p>
      {card.answers.length > 0 && (
        <dl className="mt-2 space-y-2">
          {card.answers.map((a, i) => {
            const value = answerValue(a);
            return (
              <div key={`${i}-${a.title ?? ''}`}>
                <dt className="text-label text-ink-tertiary">{a.title ?? 'Untitled question'}</dt>
                <dd className="whitespace-pre-wrap break-words text-body text-ink">
                  {value ?? <span className="text-ink-tertiary">Not kept ({a.type ?? 'field'})</span>}
                  {a.truncated && <span className="text-ink-tertiary"> (cut short)</span>}
                </dd>
              </div>
            );
          })}
        </dl>
      )}
      {card.truncated && <p className="mt-2 text-meta text-ink-tertiary">Some answers were too long to keep in full.</p>}
    </article>
  );
}

export function TaNote({ note }: { note: CalibrationNote }) {
  return (
    <li className="rounded-md border border-line p-3">
      <p className="flex flex-wrap items-center gap-2 text-meta text-ink-secondary">
        <span>{note.author_kind === 'system' ? 'Ashby' : (note.author_name ?? 'TA')}</span>
        {note.noted_at && <span>· {formatDateTime(note.noted_at)}</span>}
        {note.is_private && <StatusBadge tone="warning" dot={false}>Private in Ashby</StatusBadge>}
      </p>
      {note.text !== null ? (
        <p className="mt-1 whitespace-pre-wrap break-words text-body text-ink">
          {note.text}
          {note.truncated && <span className="text-ink-tertiary"> (cut short)</span>}
        </p>
      ) : (
        <p className="mt-1 text-body text-ink-tertiary">Text not kept.</p>
      )}
    </li>
  );
}

export interface CalibrationDetailViewProps {
  detail: CalibrationDetail;
  /** Show at most this many cards and notes (the candidate section); undefined shows all. */
  limit?: number;
  /** Heading level of the section titles. */
  headingLevel?: 3 | 4;
}

export function CalibrationDetailView({ detail, limit, headingLevel = 3 }: CalibrationDetailViewProps) {
  const H = headingLevel === 3 ? 'h3' : 'h4';
  const cards = limit === undefined ? detail.cards : detail.cards.slice(0, limit);
  const notes = limit === undefined ? detail.notes : detail.notes.slice(0, limit);
  const note = readNote(detail.read);
  const reached = detail.stage_reached;
  return (
    <div className="space-y-5">
      <dl className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div>
          <dt className="text-label text-ink-tertiary">Bot verdict</dt>
          <dd className="text-body text-ink">{botLabel(detail.bot)}</dd>
        </div>
        <div>
          <dt className="text-label text-ink-tertiary">TA decision</dt>
          <dd className="flex flex-wrap items-center gap-2 text-body text-ink">
            {detail.agreement === 'withdrawn' ? 'Withdrawn by the candidate' : TA_LABELS[detail.ta]}
            <AgreementBadge agreement={detail.agreement} />
          </dd>
        </div>
        <div>
          <dt className="text-label text-ink-tertiary">Archive reason</dt>
          <dd className="text-body text-ink">
            {detail.archive_reason_text ?? (detail.ashby_status === 'Archived' ? 'No reason given' : 'Not archived')}
            {detail.archived_at && <span className="text-ink-secondary"> · {formatDate(detail.archived_at)}</span>}
          </dd>
        </div>
        <div>
          <dt className="text-label text-ink-tertiary">Stage reached</dt>
          <dd className="text-body text-ink">
            {reached?.title ?? 'Not known'}
            {detail.furthest_milestone && MILESTONE_WORDS[detail.furthest_milestone]
              ? <span className="text-ink-secondary"> · furthest {MILESTONE_WORDS[detail.furthest_milestone]}</span> : null}
          </dd>
        </div>
      </dl>
      {note && <p className="text-meta text-ink-secondary">{note}</p>}

      {detail.stages.length > 0 && limit === undefined && (
        <section aria-label="Stage path">
          <H className="text-label font-medium text-ink-secondary">Stage path</H>
          <ol className="mt-1 flex flex-wrap gap-x-2 gap-y-1 text-meta text-ink">
            {detail.stages.map((s, i) => (
              <li key={`${i}-${s.entered_at ?? ''}`}>
                {i > 0 && <span aria-hidden="true" className="text-ink-tertiary">→ </span>}
                {s.title ?? 'Stage'}
                {s.entered_at && <span className="text-ink-tertiary"> ({formatDate(s.entered_at)})</span>}
              </li>
            ))}
          </ol>
        </section>
      )}

      <section aria-label="TA feedback">
        <H className="text-label font-medium text-ink-secondary">TA feedback ({detail.cards.length})</H>
        {cards.length === 0 ? (
          <p className="mt-1 text-body text-ink-tertiary">{detail.read.feedback_complete ? 'No TA feedback form in Ashby.' : 'Not readable yet.'}</p>
        ) : (
          <div className="mt-2 space-y-3">{cards.map((c, i) => <TaCard key={`${i}-${c.submitted_at ?? ''}`} card={c} headingLevel={headingLevel === 3 ? 4 : 5} />)}</div>
        )}
      </section>

      <section aria-label="Notes">
        <H className="text-label font-medium text-ink-secondary">Notes ({detail.notes.length})</H>
        {notes.length === 0 ? (
          <p className="mt-1 text-body text-ink-tertiary">{detail.read.notes_complete ? 'No notes in Ashby.' : 'Not readable yet.'}</p>
        ) : (
          <ul className="mt-2 space-y-2">{notes.map((n, i) => <TaNote key={`${i}-${n.noted_at ?? ''}`} note={n} />)}</ul>
        )}
      </section>

      {detail.bot_cards.length > 0 && limit === undefined && (
        <p className="text-meta text-ink-tertiary">
          Our bot’s own cards on this application: {detail.bot_cards.map((b) => (b.submitted_at ? formatDate(b.submitted_at) : 'date unknown')).join(', ')}.
        </p>
      )}
    </div>
  );
}
