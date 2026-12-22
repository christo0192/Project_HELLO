/**
 * M054: a TA's message in the chat list is told apart from the bots' by words ("Sent by Priya (team)"),
 * and one that was not delivered says why. The bots' and the candidate's lines are unchanged.
 */
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { parseWhatsappThreads } from '../../lib/whatsapp';
import { WhatsappMessageList, type ShownMessage } from './WhatsappMessages';

const M = (over: Partial<ShownMessage>): ShownMessage => ({
  id: 'x',
  at: '2026-12-21T04:00:00Z',
  from: 'christy',
  kind: 'text',
  text: 'Hi',
  status: 'delivered',
  ...over,
});

describe('WhatsappMessageList: staff messages', () => {
  it('names the TA, or the team; bots and the candidate as before', () => {
    render(
      <WhatsappMessageList
        label="Chat"
        messages={[
          M({ id: '1', from: 'christy', text: 'Hello from Christy', at: '2026-12-21T04:00:00Z' }),
          M({ id: '2', from: 'candidate', text: 'what is the salary?', status: null, at: '2026-12-21T04:01:00Z' }),
          M({ id: '3', from: 'staff', by: 'Priya', text: 'It is in the job post.\n\n- Priya, Interview Kickstart hiring team', status: 'read', at: '2026-12-21T04:02:00Z' }),
          M({ id: '4', from: 'staff', by: null, text: 'Thanks!\n\n- Interview Kickstart hiring team', status: 'sent', at: '2026-12-21T04:03:00Z' }),
        ]}
      />,
    );
    expect(screen.getByText('Christy')).toBeInTheDocument();
    expect(screen.getByText('Candidate')).toBeInTheDocument();
    expect(screen.getByText('Sent by Priya (team)')).toBeInTheDocument();
    expect(screen.getByText('Sent by the team')).toBeInTheDocument();
    expect(screen.getByText('Read')).toBeInTheDocument();
    expect(screen.queryByText('Hiring team')).toBeNull();
  });

  it('a failed TA message: "Not delivered" with the plain reason, never the code', () => {
    render(
      <WhatsappMessageList
        label="Chat"
        messages={[M({ from: 'staff', by: 'Priya', status: 'failed', failure_code: 'meta_131047', text: 'Are you free?' })]}
      />,
    );
    expect(screen.getByText('Not delivered: The 24-hour window had closed.')).toBeInTheDocument();
    expect(document.body.textContent).not.toContain('meta_131047');
  });

  it('a failed bot message keeps the old line', () => {
    render(<WhatsappMessageList label="Chat" messages={[M({ from: 'lexy', status: 'failed' })]} />);
    expect(screen.getByText('Not delivered')).toBeInTheDocument();
  });

  it('a name that is not a first name is never shown', () => {
    render(<WhatsappMessageList label="Chat" messages={[M({ from: 'staff', by: 'priya@example.com', status: 'sent' })]} />);
    expect(screen.getByText('Sent by the team')).toBeInTheDocument();
    expect(document.body.textContent).not.toContain('example.com');
  });
});

describe('the candidate page read keeps by and failure_code for staff rows only', () => {
  it('parses them closed', () => {
    const [t] = parseWhatsappThreads({
      threads: [
        {
          id: 't1',
          job_title: 'Job',
          lane: 'warm',
          state: 'yes',
          needs_team: false,
          messages: [
            { id: 'a', at: '2026-12-21T04:00:00Z', from: 'staff', kind: 'text', text: 'x', status: 'failed', by: 'Priya', failure_code: 'expired' },
            { id: 'b', at: '2026-12-21T04:01:00Z', from: 'staff', kind: 'text', text: 'y', status: 'sent', by: '<b>', failure_code: 'Bad Code!' },
            { id: 'c', at: '2026-12-21T04:02:00Z', from: 'christy', kind: 'text', text: 'z', status: 'sent', by: 'Priya' },
          ],
        },
      ],
    });
    expect(t.messages[0]).toMatchObject({ by: 'Priya', failure_code: 'expired' });
    expect(t.messages[1]).toMatchObject({ by: null, failure_code: null });
    expect(t.messages[2]).not.toHaveProperty('by');
  });
});
