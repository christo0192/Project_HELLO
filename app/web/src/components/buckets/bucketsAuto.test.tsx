/**
 * Buckets that fill themselves (release 3, 0228), the shared parts: the list's switch, the chat of someone who
 * no longer matches, the candidate page's bucket block and its "Add to bucket". Every person is invented.
 */
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  listBuckets: vi.fn(),
  getBucketThread: vi.fn(),
  postBucketMessage: vi.fn(),
  getBucketsForCandidate: vi.fn(),
  editBucketMembers: vi.fn(),
  createBucket: vi.fn(),
  getBucket: vi.fn(),
}));
vi.mock('../../api', () => ({ api: m }));
vi.mock('../../lib/auth', () => ({
  useAuthUserId: () => 'user-a',
  useAuthMe: () => null,
  useIsSharedViewer: () => false,
}));

import { BucketChat } from './BucketChat';
import { BucketFeedback } from './BucketFeedback';
import { AddToBucketOne } from './AddToBucketMenu';
import { NotificationBell } from './NotificationBell';
import { refreshBuckets, resetBucketsForTests, useBuckets } from '../../lib/buckets';
import type { BellState } from '../../lib/buckets';

const AUTO = 'b0c4e700-0000-4000-8000-000000000300';
const PICKED = 'b0c4e700-0000-4000-8000-000000000100';
const CAND = 'c0000000-0000-4000-8000-000000000001';
const card = (over: Record<string, unknown> = {}) => ({
  id: PICKED, name: 'Strong on APIs', colour: 'terracotta', kind: 'picked', owner_name: 'Priya Nair', mine: true, size: 3,
  marked: 0, messages: 0, last_message_at: null, shared_with: 0, is_new: false, shared_at: null, ...over,
});
const autoCard = (over: Record<string, unknown> = {}) => card({ id: AUTO, name: 'Fresh advance', kind: 'auto', size: null, ...over });
const message = { id: 'm1', author_name: 'Rahul Verma', mine: false, mark: 'yes', body: 'Clear answers on API design.', created_at: '2026-12-21T10:00:00.000Z' };
const apiError = (status: number, code: string) => Object.assign(new Error(code), { status, code });

beforeEach(() => {
  Object.values(m).forEach((fn) => fn.mockReset());
  resetBucketsForTests();
  m.listBuckets.mockResolvedValue({ auto: true, buckets: [card(), autoCard()] });
});

function Switch() {
  const { state, auto, buckets } = useBuckets();
  return <p data-testid="switch">{`${state}:${String(auto)}:${buckets.map((b) => `${b.name}=${b.size === null ? 'none' : b.size}`).join(',')}`}</p>;
}

describe('the switch', () => {
  it('is on only when the list says auto', async () => {
    render(<Switch />);
    await waitFor(() => expect(screen.getByTestId('switch')).toHaveTextContent('ready:true:Strong on APIs=3,Fresh advance=none'));
  });

  it('is off on an older API (no auto), and stays as held through a failed read', async () => {
    m.listBuckets.mockResolvedValueOnce({ buckets: [card()] });
    render(<Switch />);
    await waitFor(() => expect(screen.getByTestId('switch')).toHaveTextContent('ready:false:Strong on APIs=3'));
    m.listBuckets.mockResolvedValueOnce({ auto: true, buckets: [card()] });
    await refreshBuckets('user-a');
    await waitFor(() => expect(screen.getByTestId('switch')).toHaveTextContent('ready:true'));
    m.listBuckets.mockRejectedValueOnce(apiError(500, 'service_unavailable'));
    await refreshBuckets('user-a');
    expect(screen.getByTestId('switch')).toHaveTextContent('ready:true');
  });
});

describe('the chat of a bucket that fills itself', () => {
  it('someone who no longer matches: the sentence above the messages, which stay readable, and no composer', async () => {
    m.getBucketThread.mockResolvedValue({ messages: [message], can_post: false, matches: false });
    render(<BucketChat bucketId={AUTO} candidateId={CAND} candidateName="Meera Iyer" />);
    const line = await screen.findByText('Meera Iyer no longer matches this bucket’s filters.');
    const log = screen.getByRole('log', { name: 'Conversation about Meera Iyer' });
    expect(line.compareDocumentPosition(log) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(log).getByText('Clear answers on API design.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Send' })).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByText('You can read this conversation but not add to it.')).toBeNull();
  });

  it('someone who matches can post as before', async () => {
    m.getBucketThread.mockResolvedValue({ messages: [message], can_post: true, matches: true });
    render(<BucketChat bucketId={AUTO} candidateId={CAND} candidateName="Meera Iyer" />);
    expect(await screen.findByRole('button', { name: 'Send' })).toBeInTheDocument();
    expect(screen.queryByText(/no longer matches/)).toBeNull();
  });

  it('a post answered 409 not_matching says the sentence, takes the composer away and reads the thread again', async () => {
    const user = userEvent.setup();
    m.getBucketThread.mockResolvedValueOnce({ messages: [], can_post: true, matches: true });
    m.getBucketThread.mockResolvedValue({ messages: [message], can_post: false, matches: false });
    m.postBucketMessage.mockRejectedValue(apiError(409, 'not_matching'));
    render(<BucketChat bucketId={AUTO} candidateId={CAND} candidateName="Meera Iyer" />);
    await user.click(await screen.findByRole('button', { name: 'Yes' }));
    await user.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByText('Meera Iyer no longer matches this bucket’s filters.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Send' })).toBeNull();
    await waitFor(() => expect(m.getBucketThread).toHaveBeenCalledTimes(2));
    expect(await screen.findByText('Clear answers on API design.')).toBeInTheDocument();
  });

  it('a 404 (no match and no messages) says the person is not in this bucket', async () => {
    m.getBucketThread.mockRejectedValue(apiError(404, 'not_found'));
    m.getBucket.mockResolvedValue({ bucket: autoCard(), rows: [], shares: [] });
    const gone = vi.fn();
    render(<BucketChat bucketId={AUTO} candidateId={CAND} candidateName="Meera Iyer" onBucketGone={gone} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('This person is not in this bucket.');
    expect(gone).not.toHaveBeenCalled();
  });

  it.each([
    ['deleted', 404, 'not_found'],
    ['no longer shared', 403, 'forbidden'],
  ])('a 404 when the bucket itself went (%s) says the bucket could not be found, and tells the page', async (_what, status, code) => {
    m.getBucketThread.mockRejectedValue(apiError(404, 'not_found'));
    m.getBucket.mockRejectedValue(apiError(status, code));
    const gone = vi.fn();
    render(<BucketChat bucketId={PICKED} candidateId={CAND} candidateName="Meera Iyer" onBucketGone={gone} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('This bucket could not be found. It may have been deleted, or it is no longer shared with you.');
    expect(screen.queryByText('This person is not in this bucket.')).toBeNull();
    expect(gone).toHaveBeenCalledTimes(1);
  });

  it('a post answered 409 not_matching keeps what was typed on screen, readable and not sendable (review 674 N2)', async () => {
    const user = userEvent.setup();
    m.getBucketThread.mockResolvedValueOnce({ messages: [], can_post: true, matches: true });
    m.getBucketThread.mockResolvedValue({ messages: [], can_post: false, matches: false });
    m.postBucketMessage.mockRejectedValue(apiError(409, 'not_matching'));
    render(<BucketChat bucketId={AUTO} candidateId={CAND} candidateName="Meera Iyer" />);
    await user.type(await screen.findByRole('textbox', { name: /Comment/ }), 'A long careful note about this person');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByText('Meera Iyer no longer matches this bucket’s filters.')).toBeInTheDocument();
    const kept = screen.getByRole('textbox', { name: 'Your message was not sent. What you typed is below, so you can copy it.' }) as HTMLTextAreaElement;
    expect(kept.value).toBe('A long careful note about this person');
    expect(kept).toHaveAttribute('readonly');
    expect(screen.queryByRole('button', { name: 'Send' })).toBeNull();
  });
});

describe('the candidate page', () => {
  it('a bucket that fills itself holding messages for this person reads "Fills itself" and opens its chat', async () => {
    const user = userEvent.setup();
    m.getBucketsForCandidate.mockResolvedValue({
      mine: [{ id: PICKED, name: 'Strong on APIs', colour: 'terracotta', in: true }],
      visible: [
        { id: PICKED, name: 'Strong on APIs', colour: 'terracotta', owner_name: 'Priya Nair', mine: true, messages: 0 },
        { id: AUTO, name: 'Fresh advance', colour: 'blue', owner_name: 'Priya Nair', mine: true, messages: 1 },
      ],
    });
    m.getBucketThread.mockResolvedValue({ messages: [message], can_post: false, matches: false });
    render(
      <MemoryRouter>
        <BucketFeedback candidateId={CAND} candidateName="Meera Iyer" />
      </MemoryRouter>,
    );
    const group = await screen.findByRole('group', { name: 'Show the chat for bucket' });
    const option = await within(group).findByRole('button', { name: /Fresh advance/ });
    expect(option).toHaveTextContent('Fills itself');
    expect(within(group).getByRole('button', { name: /Strong on APIs/ })).not.toHaveTextContent('Fills itself');
    await user.click(option);
    await waitFor(() => expect(m.getBucketThread).toHaveBeenLastCalledWith(AUTO, CAND));
    expect(await screen.findByText('Meera Iyer no longer matches this bucket’s filters.')).toBeInTheDocument();
  });

  it('"Add to bucket" never offers a bucket that fills itself, even if an answer lists one', async () => {
    const user = userEvent.setup();
    m.getBucketsForCandidate.mockResolvedValue({
      mine: [
        { id: PICKED, name: 'Strong on APIs', colour: 'terracotta', in: false },
        { id: AUTO, name: 'Fresh advance', colour: 'blue', in: false },
      ],
      visible: [],
    });
    render(
      <MemoryRouter>
        <AddToBucketOne candidateId={CAND} />
      </MemoryRouter>,
    );
    await user.click(await screen.findByRole('button', { name: 'Add to bucket' }));
    expect(await screen.findByRole('menuitemcheckbox', { name: 'Strong on APIs' })).toBeInTheDocument();
    expect(screen.queryByRole('menuitemcheckbox', { name: 'Fresh advance' })).toBeNull();
  });

  it('an add refused 422 auto_bucket is said in words and the lists are read again', async () => {
    const user = userEvent.setup();
    m.getBucketsForCandidate.mockResolvedValue({ mine: [{ id: PICKED, name: 'Strong on APIs', colour: 'terracotta', in: false }], visible: [] });
    m.editBucketMembers.mockRejectedValue(apiError(422, 'auto_bucket'));
    render(
      <MemoryRouter>
        <AddToBucketOne candidateId={CAND} />
      </MemoryRouter>,
    );
    await user.click(await screen.findByRole('button', { name: 'Add to bucket' }));
    const item = await screen.findByRole('menuitemcheckbox', { name: 'Strong on APIs' });
    const reads = m.listBuckets.mock.calls.length;
    const forCandidate = m.getBucketsForCandidate.mock.calls.length;
    await user.click(item);
    expect(await screen.findByRole('alert')).toHaveTextContent('This bucket fills itself from filters, so people cannot be added or removed by hand.');
    await waitFor(() => expect(m.listBuckets.mock.calls.length).toBeGreaterThan(reads));
    expect(m.getBucketsForCandidate.mock.calls.length).toBeGreaterThan(forCandidate);
  });
});

describe('the bell', () => {
  function Where() {
    const here = useLocation();
    return <p data-testid="where">{`${here.pathname}${here.search}|${JSON.stringify(here.state)}`}</p>;
  }

  it('hands over the person\'s name, so the chat of someone no longer listed can name them', async () => {
    const user = userEvent.setup();
    const bell: BellState = {
      state: 'ready',
      unread: 1,
      items: [{
        key: 'message:1', kind: 'message', bucket_id: AUTO, bucket_name: 'Fresh advance', candidate_id: CAND, candidate_name: 'Meera Iyer',
        actor_name: 'Rahul Verma', count: 1, unread: true, created_at: '2026-12-21T10:00:00.000Z',
      }],
      refresh: vi.fn(async () => {}),
      markSeen: vi.fn(async () => {}),
      markAll: vi.fn(async () => {}),
    };
    render(
      <MemoryRouter initialEntries={['/candidates']}>
        <NotificationBell bell={bell} />
        <Routes>
          <Route path="*" element={<Where />} />
        </Routes>
      </MemoryRouter>,
    );
    await user.click(screen.getByRole('button', { name: 'Notifications, 1 unread' }));
    await user.click(screen.getByRole('link', { name: /Meera Iyer/ }));
    expect(screen.getByTestId('where')).toHaveTextContent(`/buckets/${AUTO}?candidate=${CAND}|{"candidateName":"Meera Iyer"}`);
  });
});
