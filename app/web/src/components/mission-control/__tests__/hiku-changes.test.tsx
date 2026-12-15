import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { changesCsv, csvCell, type HikuChangeRow } from '../HikuChangesSection';
import { EmailDraftCard } from '../../hiku/cards/EmailDraftCard';
import { parseCard } from '../../../lib/hiku/cards';
import { parseEmailDraftCard } from '../../../lib/hiku/email-draft';

const AT = String.fromCharCode(64);
const row: HikuChangeRow = {
  id: 'log-1', createdAt: '2026-12-16T05:30:00.000Z', completedAt: '2026-12-16T05:30:02.000Z', source: 'confirm',
  action: 'ashby.pause_mapping', actorEmail: `dana${AT}example.com`, actorRole: 'admin', targetKind: 'mapping',
  targetName: 'Data Analyst', before: 'Live', after: 'Paused', detail: null, outcome: 'done', outcomeCode: null,
};

describe('Hiku changes CSV', () => {
  it('names the action, the account and the outcome in plain words', () => {
    const csv = changesCsv([row]);
    expect(csv.split('\r\n')).toHaveLength(2);
    expect(csv).toContain('"Job paused"');
    expect(csv).toContain(`"dana${AT}example.com"`);
    expect(csv).toContain('"Done"');
  });
  it('never lets a spreadsheet run a cell', () => {
    expect(csvCell('=HYPERLINK("x")')).toBe(`"'=HYPERLINK(""x"")"`);
    expect(csvCell('+1')).toBe(`"'+1"`);
    expect(csvCell(null)).toBe('""');
  });
});

describe('E-mail draft card', () => {
  const raw = {
    type: 'email_draft', candidate_name: 'Asha Test', subject: 'Next steps', body: 'Hi Asha,\nThanks for your time.',
    profile_url: 'https://app.ashbyhq.com/candidates/abc', last_line: "Hiku can't send this. Copy it, then send it from Ashby.",
  };
  it('draws the draft, Copy, Open in Ashby and the fixed last line', () => {
    const card = parseEmailDraftCard(raw);
    expect(card).not.toBeNull();
    render(<EmailDraftCard card={card!} />);
    expect(screen.getByRole('button', { name: 'Copy' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Open in Ashby' }).getAttribute('href')).toBe('https://app.ashbyhq.com/candidates/abc');
    expect(screen.getByText("Hiku can't send this. Copy it, then send it from Ashby.")).toBeTruthy();
  });
  it('parseCard draws it as an e-mail draft card in the chat', () => {
    expect(parseCard(raw)).toMatchObject({ kind: 'email_draft', card: { subject: 'Next steps' } });
  });
  it('drops a link to any other host', () => {
    expect(parseEmailDraftCard({ ...raw, profile_url: 'https://evil.example/x' })?.profile_url).toBeNull();
    expect(parseEmailDraftCard({ ...raw, profile_url: 'javascript:alert(1)' })?.profile_url).toBeNull();
    expect(parseEmailDraftCard({ ...raw, type: 'report' })).toBeNull();
  });
});
