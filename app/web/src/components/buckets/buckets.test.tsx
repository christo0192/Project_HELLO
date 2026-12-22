/**
 * Candidate buckets, web side: the bell, the chat, the Share panel, the Candidates strip / checkboxes
 * / bar, and "the feature is not on this API". Every person is invented; the API is a hand-held mock.
 */

import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NotificationBell } from './NotificationBell';
import { BucketChat } from './BucketChat';
import { SharePanel } from './SharePanel';
import { BucketsMenu } from './BucketsMenu';
import { SelectionBar } from './SelectionBar';
import {
  bucketErrorWords,
  notificationLine,
  notificationTarget,
  refreshBuckets,
  resetBucketsForTests,
  useBucketNotifications,
  useBucketsState,
} from '../../lib/buckets';
import { useEffect } from 'react';
import { useBucketSelection } from '../../lib/bucket-selection';
import type { Bucket, BucketMessage, BucketNotificationItem } from '../../lib/buckets-types';

const m = vi.hoisted(() => ({
  listBuckets: vi.fn(),
  createBucket: vi.fn(),
  editBucketMembers: vi.fn(),
  getBucketThread: vi.fn(),
  postBucketMessage: vi.fn(),
  shareBucket: vi.fn(),
  unshareBucket: vi.fn(),
  getBucketNotifications: vi.fn(),
  markBucketNotificationsSeen: vi.fn(),
}));

vi.mock('../../api', () => ({ api: m }));
vi.mock('../../lib/auth', () => ({
  useAuthUserId: () => 'user-a',
  useAuthMe: () => null,
  useIsSharedViewer: () => false,
}));

const BUCKET = 'b0c4e700-0000-4000-8000-000000000100';
const CAND = 'c0000000-0000-4000-8000-000000000001';

const bucket = (over: Partial<Bucket> = {}): Bucket => ({
  id: BUCKET,
  name: 'Strong on APIs',
  colour: 'terracotta',
  kind: 'picked',
  owner_name: 'Priya Nair',
  mine: true,
  size: 3,
  marked: 1,
  messages: 2,
  last_message_at: null,
  shared_with: 1,
  is_new: false,
  shared_at: null,
  ...over,
});

const item = (over: Partial<BucketNotificationItem> = {}): BucketNotificationItem => ({
  key: 'message:1',
  kind: 'message',
  bucket_id: BUCKET,
  bucket_name: 'Strong on APIs',
  candidate_id: CAND,
  candidate_name: 'Meera Iyer',
  actor_name: 'Rahul Verma',
  count: 1,
  unread: true,
  created_at: '2026-03-03T14:05:00.000Z',
  ...over,
});

const message = (over: Partial<BucketMessage> = {}): BucketMessage => ({
  id: 'm1',
  author_name: 'Rahul Verma',
  mine: false,
  mark: 'yes',
  body: 'Clear answers on API design.',
  created_at: '2026-03-03T14:05:00.000Z',
  ...over,
});

const notFound = () => Object.assign(new Error('not_found'), { status: 404, code: 'not_found' });

beforeEach(() => {
  Object.values(m).forEach((fn) => fn.mockReset());
  resetBucketsForTests();
});
afterEach(() => vi.useRealTimers());

/** A bell wired to the real hook, so reads, marking and the 60 s timer are the real ones. */
function BellHarness({ variant = 'icon' }: { variant?: 'icon' | 'row' }) {
  const bell = useBucketNotifications('user-a');
  const here = useLocation();
  return (
    <>
      <NotificationBell bell={bell} variant={variant} />
      <p data-testid="here">{`${here.pathname}${here.search}`}</p>
    </>
  );
}

const renderBell = (variant: 'icon' | 'row' = 'icon') =>
  render(
    <MemoryRouter>
      <BellHarness variant={variant} />
    </MemoryRouter>,
  );

describe('the bell', () => {
  it('is named with the unread count, and says "New" in words on an unread line', async () => {
    m.getBucketNotifications.mockResolvedValue({ unread: 2, items: [item(), item({ key: 'shared:1', kind: 'shared', unread: false, candidate_id: null, candidate_name: null })] });
    renderBell();
    const bell = await screen.findByRole('button', { name: 'Notifications, 2 unread' });
    await userEvent.click(bell);
    const panel = screen.getByRole('dialog', { name: 'Notifications' });
    expect(within(panel).getByText('Rahul Verma commented on Meera Iyer in Strong on APIs')).toBeInTheDocument();
    expect(within(panel).getByText('New')).toBeInTheDocument();
    expect(within(panel).getByText('Rahul Verma shared the bucket Strong on APIs with you')).toBeInTheDocument();
  });

  it('shows one line per candidate with a count', () => {
    expect(notificationLine(item({ count: 3 }))).toBe('3 new comments on Meera Iyer in Strong on APIs');
    expect(notificationTarget(item())).toBe(`/buckets/${BUCKET}?candidate=${CAND}`);
    expect(notificationTarget(item({ kind: 'shared', candidate_id: null }))).toBe(`/buckets/${BUCKET}`);
  });

  it('opens by keyboard, closes with Escape and gives focus back to the bell', async () => {
    m.getBucketNotifications.mockResolvedValue({ unread: 1, items: [item()] });
    renderBell();
    const bell = await screen.findByRole('button', { name: 'Notifications, 1 unread' });
    bell.focus();
    await userEvent.keyboard('{Enter}');
    expect(screen.getByRole('dialog', { name: 'Notifications' })).toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: 'Notifications' })).not.toBeInTheDocument();
    expect(bell).toHaveFocus();
  });

  it('as a side-panel row: the word, the count at the right (nothing at 0), Escape closes and focus returns', async () => {
    m.getBucketNotifications.mockResolvedValueOnce({ unread: 3, items: [item()] }).mockResolvedValue({ unread: 0, items: [item({ unread: false })] });
    m.markBucketNotificationsSeen.mockResolvedValue({ unread: 0 });
    renderBell('row');
    const row = await screen.findByRole('button', { name: 'Notifications, 3 unread' });
    expect(row).toHaveTextContent('Notifications');
    expect(row.querySelector('[data-bell-count]')).toHaveTextContent('3');
    row.focus();
    await userEvent.keyboard('{Enter}');
    expect(screen.getByRole('dialog', { name: 'Notifications' })).toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: 'Notifications' })).not.toBeInTheDocument();
    expect(row).toHaveFocus();
    await userEvent.click(row);
    await userEvent.click(screen.getByRole('button', { name: 'Mark all as read' }));
    const quiet = await screen.findByRole('button', { name: 'Notifications' });
    expect(quiet.querySelector('[data-bell-count]')).toBeNull();
  });

  it('"Mark all as read" asks the API and reads again', async () => {
    m.getBucketNotifications.mockResolvedValueOnce({ unread: 1, items: [item()] }).mockResolvedValue({ unread: 0, items: [item({ unread: false })] });
    m.markBucketNotificationsSeen.mockResolvedValue({ unread: 0 });
    renderBell();
    await userEvent.click(await screen.findByRole('button', { name: 'Notifications, 1 unread' }));
    await userEvent.click(screen.getByRole('button', { name: 'Mark all as read' }));
    expect(m.markBucketNotificationsSeen).toHaveBeenCalledWith({ all: true });
    expect(await screen.findByRole('button', { name: 'Notifications' })).toBeInTheDocument();
  });

  it('a line marks its candidate seen and opens that candidate in the bucket', async () => {
    m.getBucketNotifications.mockResolvedValue({ unread: 1, items: [item()] });
    m.markBucketNotificationsSeen.mockResolvedValue({ unread: 0 });
    renderBell();
    await userEvent.click(await screen.findByRole('button', { name: 'Notifications, 1 unread' }));
    await userEvent.click(screen.getByRole('link', { name: /commented on Meera Iyer/ }));
    expect(m.markBucketNotificationsSeen).toHaveBeenCalledWith({ bucket_id: BUCKET, candidate_id: CAND });
    await waitFor(() => expect(screen.getByTestId('here')).toHaveTextContent(`/buckets/${BUCKET}?candidate=${CAND}`));
  });

  it('a share line opens the bucket and does not mark its comments read', async () => {
    m.getBucketNotifications.mockResolvedValue({ unread: 1, items: [item({ key: 'shared:1', kind: 'shared', candidate_id: null, candidate_name: null })] });
    renderBell();
    await userEvent.click(await screen.findByRole('button', { name: 'Notifications, 1 unread' }));
    await userEvent.click(screen.getByRole('link', { name: /shared the bucket/ }));
    expect(screen.getByTestId('here')).toHaveTextContent(`/buckets/${BUCKET}`);
    expect(m.markBucketNotificationsSeen).not.toHaveBeenCalled();
  });

  it('stays through a failed network read', async () => {
    m.getBucketNotifications.mockResolvedValueOnce({ unread: 1, items: [item()] }).mockRejectedValue(Object.assign(new Error('network'), { status: 0 }));
    renderBell();
    await screen.findByRole('button', { name: 'Notifications, 1 unread' });
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    await waitFor(() => expect(m.getBucketNotifications).toHaveBeenCalledTimes(2));
    expect(screen.getByRole('button', { name: 'Notifications, 1 unread' })).toBeInTheDocument();
  });

  it('draws no bell when this API has no notifications (404)', async () => {
    m.getBucketNotifications.mockRejectedValue(notFound());
    renderBell();
    await waitFor(() => expect(m.getBucketNotifications).toHaveBeenCalled());
    expect(screen.queryByRole('button', { name: /Notifications/ })).not.toBeInTheDocument();
  });

  it('reads again every 60 s while the page is visible, and not while it is hidden', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    m.getBucketNotifications.mockResolvedValue({ unread: 0, items: [] });
    renderBell();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(m.getBucketNotifications).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(m.getBucketNotifications).toHaveBeenCalledTimes(2);
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000);
    });
    expect(m.getBucketNotifications).toHaveBeenCalledTimes(2);
    visibility.mockRestore();
  });
});

describe('the chat', () => {
  const renderChat = () => render(<BucketChat bucketId={BUCKET} candidateId={CAND} candidateName="Meera Iyer" />);

  it('shows the clear name, the time, the mark in words, and the comment as plain text', async () => {
    m.getBucketThread.mockResolvedValue({
      messages: [message({ body: '<img src=x onerror=alert(1)> plain' }), message({ id: 'm2', author_name: 'Priya Nair', mine: true, mark: 'maybe', body: null })],
      can_post: true,
    });
    const { container } = renderChat();
    const list = await screen.findByRole('log', { name: 'Conversation about Meera Iyer' });
    expect(within(list).getByText('Rahul Verma')).toBeInTheDocument();
    expect(within(list).getByText('Yes')).toBeInTheDocument();
    expect(within(list).getByText('Maybe')).toBeInTheDocument();
    expect(within(list).getByText('(you)')).toBeInTheDocument();
    expect(within(list).getAllByText(/3 Mar, \d\d:\d\d/).length).toBe(2);
    expect(within(list).getByText('<img src=x onerror=alert(1)> plain')).toBeInTheDocument();
    expect(container.querySelector('img')).toBeNull();
  });

  it('a failed post keeps what was typed and says so', async () => {
    m.getBucketThread.mockResolvedValue({ messages: [], can_post: true });
    m.postBucketMessage.mockRejectedValue(Object.assign(new Error('boom'), { status: 500, code: null }));
    renderChat();
    const box = await screen.findByLabelText('Comment (optional)');
    await userEvent.type(box, 'Strong on design');
    await userEvent.click(screen.getByRole('button', { name: 'Yes' }));
    await userEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Your message was not sent. What you typed is still here.');
    expect(screen.getByLabelText('Comment (optional)')).toHaveValue('Strong on design');
    expect(screen.getByRole('button', { name: 'Yes' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('an unsent comment waits for its own candidate and never shows on another', async () => {
    m.getBucketThread.mockResolvedValue({ messages: [], can_post: true });
    const chat = (id: string) => <BucketChat key={id} bucketId={BUCKET} candidateId={id} candidateName="Meera Iyer" />;
    const { rerender } = render(chat(CAND));
    await userEvent.type(await screen.findByLabelText('Comment (optional)'), 'Half a thought');
    rerender(chat('c0000000-0000-4000-8000-000000000002'));
    expect(await screen.findByLabelText('Comment (optional)')).toHaveValue('');
    rerender(chat(CAND));
    expect(await screen.findByLabelText('Comment (optional)')).toHaveValue('Half a thought');
  });

  it('a compact composer is one line until it is focused, then shows Yes / No / Maybe with a pressed state', async () => {
    m.getBucketThread.mockResolvedValue({ messages: [], can_post: true });
    render(
      <MemoryRouter>
        <BucketChat bucketId="b1" candidateId="c1" candidateName="Meera Iyer" compact />
      </MemoryRouter>,
    );
    const box = await screen.findByRole('textbox', { name: 'Add your view' });
    expect(screen.queryByRole('button', { name: 'Yes' })).toBeNull();
    expect(screen.queryByText(/No marks or comments yet/)).toBeNull();
    await userEvent.click(box);
    const yes = screen.getByRole('button', { name: 'Yes' });
    expect(yes).toHaveAttribute('aria-pressed', 'false');
    await userEvent.click(yes);
    expect(yes).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('textbox', { name: 'Comment (optional)' })).toBeInTheDocument();
  });

  it('two quick presses send one message', async () => {
    m.getBucketThread.mockResolvedValue({ messages: [], can_post: true });
    let release: (v: unknown) => void = () => {};
    m.postBucketMessage.mockReturnValue(new Promise((r) => (release = r)));
    renderChat();
    await userEvent.type(await screen.findByLabelText('Comment (optional)'), 'One');
    const send = screen.getByRole('button', { name: 'Send' });
    fireEvent.click(send);
    fireEvent.click(send);
    expect(m.postBucketMessage).toHaveBeenCalledTimes(1);
    await act(async () => release({ message: message({ id: 'm9', mine: true, body: 'One', mark: null }) }));
  });

  it('a person who may only read gets no composer', async () => {
    m.getBucketThread.mockResolvedValue({ messages: [message()], can_post: false });
    renderChat();
    expect(await screen.findByText('You can read this conversation but not add to it.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Send' })).not.toBeInTheDocument();
  });
});

describe('the Share panel', () => {
  const renderPanel = () => render(<SharePanel bucketId={BUCKET} shares={[{ id: 's1', email: 'rahul.verma@example.com', shared_at: '2026-03-03T10:00:00.000Z', opened: false }, { id: 's2', email: 'sana.khan@example.com', shared_at: '2026-03-03T10:00:00.000Z', opened: true }]} onChanged={vi.fn()} />);

  it('says Opened or Not opened yet for each person, and shows the first-sign-in line', () => {
    renderPanel();
    expect(screen.getByText('Not opened yet')).toBeInTheDocument();
    expect(screen.getByText('Opened')).toBeInTheDocument();
    expect(screen.getByText('If this person has not signed in yet, they will see it the first time they do.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Remove rahul.verma@example.com' })).toBeInTheDocument();
  });

  it.each([
    ['invalid_email', 422, /not a company email/i],
    ['cannot_share_with_self', 422, /yourself|you/i],
    ['already_shared', 409, /already/i],
  ])('says %s in plain words', async (code, status, words) => {
    m.shareBucket.mockRejectedValue(Object.assign(new Error(code), { status, code }));
    renderPanel();
    await userEvent.type(screen.getByLabelText('Colleague’s company email'), 'x@y.com');
    await userEvent.click(screen.getByRole('button', { name: 'Share' }));
    expect(await screen.findByText(words)).toBeInTheDocument();
    expect(bucketErrorWords({ code }, 'x')).not.toBe('x');
  });
});

describe('the Candidates Buckets menu, checkboxes and bar', () => {
  function Bar() {
    const selection = useBucketSelection();
    return (
      <>
        <button type="button" onClick={() => selection.toggle('c1', 'Meera Iyer')}>pick one</button>
        <button type="button" onClick={() => selection.toggle('c2', 'Diego Ferreira')}>pick two</button>
        <SelectionBar selection={selection} />
      </>
    );
  }
  const renderAll = () =>
    render(
      <MemoryRouter>
        <BucketsMenu />
        <Bar />
      </MemoryRouter>,
    );

  it('is a dropdown: my buckets and the ones shared with me, "from" the owner, with the count, a New tag and a mark on the closed button', async () => {
    m.listBuckets.mockResolvedValue({ buckets: [bucket(), bucket({ id: 'b2', name: 'Panel picks', mine: false, owner_name: 'Rahul Verma', is_new: true })] });
    renderAll();
    const button = await screen.findByRole('button', { name: 'Buckets, 2, new shared bucket' });
    expect(button.querySelector('[data-buckets-new]')).toHaveTextContent('New');
    expect(screen.queryByRole('link', { name: /Strong on APIs/ })).not.toBeInTheDocument();
    await userEvent.click(button);
    const list = screen.getByRole('list', { name: 'Buckets' });
    expect(within(list).getByRole('link', { name: /Strong on APIs/ })).toHaveAttribute('href', `/buckets/${BUCKET}`);
    expect(within(list).getByText('from Rahul Verma')).toBeInTheDocument();
    expect(within(list).getByText('New')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '+ New bucket' })).toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('list', { name: 'Buckets' })).not.toBeInTheDocument();
    expect(button).toHaveFocus();
  });

  it('with no buckets it still opens, with + New bucket and one line saying what a bucket is', async () => {
    m.listBuckets.mockResolvedValue({ buckets: [] });
    renderAll();
    await userEvent.click(await screen.findByRole('button', { name: 'Buckets, 0' }));
    expect(screen.getByText(/A bucket is a short list of candidates/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '+ New bucket' })).toBeInTheDocument();
  });

  it('shows the bar only with a selection, with Add to bucket and Clear; Clear empties it', async () => {
    m.listBuckets.mockResolvedValue({ buckets: [bucket()] });
    renderAll();
    await screen.findByRole('button', { name: /^Buckets, 1/ });
    expect(screen.queryByRole('region', { name: 'Selected candidates' })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'pick one' }));
    await userEvent.click(screen.getByRole('button', { name: 'pick two' }));
    const bar = screen.getByRole('region', { name: 'Selected candidates' });
    expect(within(bar).getByText('2 selected')).toBeInTheDocument();
    expect(within(bar).getByRole('button', { name: 'Add to bucket' })).toBeInTheDocument();
    await userEvent.click(within(bar).getByRole('button', { name: 'Clear' }));
    expect(screen.queryByRole('region', { name: 'Selected candidates' })).not.toBeInTheDocument();
  });

  it('a read asked for by the render an answer causes goes out (it does not get the finished read back)', async () => {
    m.listBuckets.mockResolvedValue({ buckets: [] });
    let asked = false;
    function ReadAgainOnce() {
      const state = useBucketsState();
      useEffect(() => {
        if (state === 'ready' && !asked) {
          asked = true;
          void refreshBuckets('user-a');
        }
      }, [state]);
      return null;
    }
    render(<ReadAgainOnce />);
    await act(() => refreshBuckets('user-a'));
    await waitFor(() => expect(m.listBuckets).toHaveBeenCalledTimes(2));
  });

  it('draws nothing of the feature on an older API (404)', async () => {
    m.listBuckets.mockRejectedValue(notFound());
    renderAll();
    await waitFor(() => expect(m.listBuckets).toHaveBeenCalled());
    await userEvent.click(screen.getByRole('button', { name: 'pick one' }));
    expect(screen.queryByRole('button', { name: /^Buckets, / })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add to bucket' })).not.toBeInTheDocument();
  });
});
