/**
 * Ask Hiku pasted pictures (M047) on the page, against a mocked API: a pasted picture is made ready in the browser,
 * uploaded into the chat when the message is sent, and the message then names it (`picture_ids`); a pictures-only
 * message works from the home view too (the chat is made first); a refused upload keeps the text and the pictures and
 * shows the reason; a failed send is retried with the same pictures under the same client id.
 */
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AskHikuPage } from './AskHikuPage';
import { ApiError } from '../lib/api-client';
import { createAppQueryClient } from '../lib/query/client';
import { HIKU_PICTURE_TEXT, HIKU_PICTURES_ONLY_BODY } from '../lib/hiku/copy';
import { primePictureUrl } from '../lib/hiku/picture-urls';
import { resetPictureUrlsForTests } from '../lib/hiku/picture-urls';
import type { HikuConversationDetailResponse, HikuConversationSummary, HikuHealthResponse, HikuProgressResponse } from '../lib/hiku/types';

const api = vi.hoisted(() => ({
  hikuListConversations: vi.fn(),
  hikuCreateConversation: vi.fn(),
  hikuGetConversation: vi.fn(),
  hikuSendMessage: vi.fn(),
  hikuEvents: vi.fn(),
  hikuProgress: vi.fn(),
  hikuHealth: vi.fn(),
  hikuUploadAttachment: vi.fn(),
  hikuUploadPicture: vi.fn(),
  hikuDeletePicture: vi.fn(),
  hikuPicture: vi.fn(),
  hikuDigest: vi.fn(),
  hikuDigestOptIn: vi.fn(),
  getCandidate: vi.fn(),
}));
vi.mock('../api', () => ({ api }));
vi.mock('../lib/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/auth')>()),
  useAuth: () => ({ role: 'admin', me: { userId: 'u1', email: 'a@example.com', role: 'admin', active: true, hiku: true } }),
  useAuthMe: () => ({ userId: 'u1', email: 'a@example.com', role: 'admin', active: true, hiku: true }),
  useAuthUserId: () => 'u1',
  useIsSharedViewer: () => false,
}));

const CID = '11111111-2222-4333-8444-555555555555';
const PID = 'aaaaaaaa-2222-4333-8444-555555555555';
const T0 = '2026-12-14T06:30:00.000Z';
const summary = (over: Partial<HikuConversationSummary> = {}): HikuConversationSummary => ({
  id: CID, title: 'Pictures chat', kind: 'other', status: 'active', created_at: T0, last_message_at: new Date().toISOString(), ...over,
});
const detail = (): HikuConversationDetailResponse => ({ conversation: summary(), messages: [], has_more: false, last_seq: 0, turn: null, pending_action: null });
const progress: HikuProgressResponse = { progress: { role_and_jd: 'not_started', questions: 'not_started', scorecard: 'not_started', test_call: 'not_started', go_live: 'unknown' }, actions: [] };
const healthy: HikuHealthResponse = {
  enabled: true, brain_configured: true, login_state: 'ok', halted: false, model: 'claude-opus-5-5', effort: 'requested: medium',
  allowance: { utilization: 0.2, resets_at: null, using_overage: false, stop_at: 0.95 },
  today: { steps_used: 3, steps_limit: 100, usd_used: 0.1, usd_limit: 5 },
  capabilities_on: [],
  pictures_available: true,
};
const stored = { id: PID, mime: 'image/png', width: 800, height: 600, bytes: 1000 };

function renderPage(path: string) {
  const client = createAppQueryClient();
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/ask-hiku" element={<AskHikuPage />} />
          <Route path="/ask-hiku/:conversationId" element={<AskHikuPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const png = () => new File(['x'], 'screenshot.png', { type: 'image/png' });
const input = () => document.querySelector<HTMLInputElement>('input[data-hiku-picture-input]') as HTMLInputElement;

beforeEach(() => {
  for (const fn of Object.values(api)) fn.mockReset();
  resetPictureUrlsForTests();
  api.hikuListConversations.mockResolvedValue({ conversations: [summary()] });
  api.hikuGetConversation.mockResolvedValue(detail());
  api.hikuProgress.mockResolvedValue(progress);
  api.hikuHealth.mockResolvedValue(healthy);
  api.hikuEvents.mockResolvedValue({ events: [], idle: true });
  api.hikuDeletePicture.mockResolvedValue(undefined);
  // A thumbnail that is not already held in the tab asks for its bytes: answer, so nothing rejects after the test has ended.
  api.hikuPicture.mockResolvedValue({ blob: new Blob(['pixels'], { type: 'image/png' }) });
  // jsdom has no image decoding: a picture decodes at 800 x 600 and is written out as a few bytes.
  vi.stubGlobal('createImageBitmap', vi.fn(async () => ({ width: 800, height: 600, close: () => undefined })));
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: () => undefined, fillRect: () => undefined, fillStyle: '' } as unknown as CanvasRenderingContext2D);
  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((cb: BlobCallback, type?: string) => cb(new Blob(['pixels'], { type: type ?? 'image/png' })));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('AskHikuPage: pasted pictures', () => {
  it('in a chat: the picture is uploaded into the chat, then the message names it; the thumbnail shows at once', async () => {
    api.hikuUploadPicture.mockResolvedValue({ picture: stored });
    const storedMessage = { id: 'm1', seq: 1, author: 'user' as const, kind: 'text' as const, body: 'what is in this?', card: { type: 'pictures' as const, pictures: [stored] }, turn_id: null, created_at: T0 };
    api.hikuSendMessage.mockImplementation(async () => {
      // From now on the chat's own read answers with the stored message, as the server does.
      api.hikuGetConversation.mockResolvedValue({ ...detail(), messages: [storedMessage], last_seq: 1 });
      return { status: 'queued', duplicate: false, turn_id: 't2', message: { id: 'm1', seq: 1, body: 'what is in this?', card: storedMessage.card } };
    });
    renderPage(`/ask-hiku/${CID}`);
    await screen.findByRole('heading', { level: 1, name: 'Pictures chat' });
    await userEvent.upload(input(), png(), { applyAccept: false });
    await screen.findByRole('img', { name: 'Picture 1 of 1' });
    await userEvent.type(screen.getByRole('textbox', { name: 'Message to Hiku' }), 'what is in this?{Enter}');
    await waitFor(() => expect(api.hikuSendMessage).toHaveBeenCalledTimes(1));
    expect(api.hikuUploadPicture).toHaveBeenCalledTimes(1);
    const [conversationId, uploaded] = api.hikuUploadPicture.mock.calls[0] as [string, File];
    expect(conversationId).toBe(CID);
    // The file sent is the one made ready in the browser, not the original (no original name, no original bytes).
    expect(uploaded.name).toBe('picture.png');
    const [, body] = api.hikuSendMessage.mock.calls[0];
    expect(body).toMatchObject({ text: 'what is in this?', picture_ids: [PID] });
    expect(body.client_message_id).toMatch(/^[0-9a-f-]{36}$/);
    // The message shows with its picture, from the thumbnail already seen: no download.
    expect(await screen.findByRole('button', { name: 'Open picture 1 of 1' })).toBeInTheDocument();
    expect(api.hikuPicture).not.toHaveBeenCalled();
    // The composer is empty again.
    expect(screen.queryByRole('list', { name: HIKU_PICTURE_TEXT.groupName })).toBeNull();
  });

  it('a pictures-only message from the home view: the chat is made, the picture uploaded into it, no text sent', async () => {
    api.hikuCreateConversation.mockResolvedValue({ conversation: summary() });
    // The chat's own read answers with the stored message once it is opened (as the server does).
    api.hikuGetConversation.mockResolvedValue({
      ...detail(),
      messages: [{ id: 'm1', seq: 1, author: 'user', kind: 'text', body: HIKU_PICTURES_ONLY_BODY, card: { type: 'pictures', pictures: [stored] }, turn_id: null, created_at: T0 }],
      last_seq: 1,
    });
    api.hikuUploadPicture.mockResolvedValue({ picture: stored });
    api.hikuSendMessage.mockResolvedValue({ status: 'queued', duplicate: false, turn_id: 't9', message: { id: 'm1', seq: 1, body: HIKU_PICTURES_ONLY_BODY, card: { type: 'pictures', pictures: [stored] } } });
    renderPage('/ask-hiku');
    // The composer offers pictures once the health read has said they are switched on.
    await waitFor(() => expect(document.querySelector('input[data-hiku-picture-input]')).not.toBeNull());
    await userEvent.upload(input(), png(), { applyAccept: false });
    await screen.findByRole('img', { name: 'Picture 1 of 1' });
    await userEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(api.hikuSendMessage).toHaveBeenCalledTimes(1));
    expect(api.hikuCreateConversation).toHaveBeenCalled();
    expect(api.hikuUploadPicture.mock.calls[0][0]).toBe(CID);
    const [, body] = api.hikuSendMessage.mock.calls[0];
    expect(body.picture_ids).toEqual([PID]);
    expect('text' in body).toBe(false);
    expect(await screen.findByRole('heading', { level: 1, name: 'Pictures chat' })).toBeInTheDocument();
    // A pictures-only message has no bubble of words; its picture is there.
    expect(screen.queryByText(HIKU_PICTURES_ONLY_BODY)).toBeNull();
    expect(await screen.findByRole('button', { name: 'Open picture 1 of 1' })).toBeInTheDocument();
  });

  it('a refused upload sends nothing, keeps the text and the picture, and says why', async () => {
    api.hikuUploadPicture.mockRejectedValue(new ApiError('x', 413, 'picture_too_large'));
    renderPage(`/ask-hiku/${CID}`);
    await screen.findByRole('heading', { level: 1, name: 'Pictures chat' });
    await userEvent.upload(input(), png(), { applyAccept: false });
    await screen.findByRole('img', { name: 'Picture 1 of 1' });
    await userEvent.type(screen.getByRole('textbox', { name: 'Message to Hiku' }), 'look at this{Enter}');
    expect(await screen.findByRole('alert')).toHaveTextContent(HIKU_PICTURE_TEXT.tooLarge);
    expect(api.hikuSendMessage).not.toHaveBeenCalled();
    expect(screen.getByRole('textbox', { name: 'Message to Hiku' })).toHaveValue('look at this');
    expect(screen.getByRole('img', { name: 'Picture 1 of 1' })).toBeInTheDocument();
  });

  it('a send that fails is retried with the same pictures under the same client id, without uploading them again', async () => {
    api.hikuUploadPicture.mockResolvedValue({ picture: stored });
    api.hikuSendMessage
      .mockRejectedValueOnce(new ApiError('Could not reach the server.', 0))
      .mockResolvedValueOnce({ status: 'queued', duplicate: false, turn_id: 't2', message: { id: 'm1', seq: 1 } });
    renderPage(`/ask-hiku/${CID}`);
    await screen.findByRole('heading', { level: 1, name: 'Pictures chat' });
    await userEvent.upload(input(), png(), { applyAccept: false });
    await screen.findByRole('img', { name: 'Picture 1 of 1' });
    await userEvent.type(screen.getByRole('textbox', { name: 'Message to Hiku' }), 'what is this?{Enter}');
    expect(await screen.findByText(/Not sent\./)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(api.hikuSendMessage).toHaveBeenCalledTimes(2));
    expect(api.hikuSendMessage.mock.calls[1][1]).toMatchObject({ text: 'what is this?', picture_ids: [PID], client_message_id: api.hikuSendMessage.mock.calls[0][1].client_message_id });
    expect(api.hikuUploadPicture).toHaveBeenCalledTimes(1);
  });

  it('S7: without pictures_available in the health read the composer offers no pictures at all', async () => {
    api.hikuHealth.mockResolvedValue({ ...healthy, pictures_available: false });
    renderPage(`/ask-hiku/${CID}`);
    await screen.findByRole('heading', { level: 1, name: 'Pictures chat' });
    await screen.findByRole('textbox', { name: 'Message to Hiku' });
    await waitFor(() => expect(api.hikuHealth).toHaveBeenCalled());
    expect(document.querySelector('input[data-hiku-picture-input]')).toBeNull();
    expect(screen.queryByRole('button', { name: /Add a picture/ })).toBeNull();
  });

  it('S3: removing a picture that was already uploaded takes it back from the server; one never uploaded asks nothing', async () => {
    // Two pictures: the first uploads, the second is refused, so the first stays in the composer with its upload remembered.
    api.hikuUploadPicture.mockResolvedValueOnce({ picture: stored }).mockRejectedValueOnce(new ApiError('x', 413, 'picture_too_large'));
    renderPage(`/ask-hiku/${CID}`);
    await screen.findByRole('heading', { level: 1, name: 'Pictures chat' });
    await userEvent.upload(input(), [png(), png()], { applyAccept: false });
    await waitFor(() => expect(screen.getAllByRole('img')).toHaveLength(2));
    await userEvent.type(screen.getByRole('textbox', { name: 'Message to Hiku' }), 'both{Enter}');
    expect(await screen.findByRole('alert')).toHaveTextContent(HIKU_PICTURE_TEXT.tooLarge);
    expect(api.hikuSendMessage).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Remove picture 2 of 2' }));
    expect(api.hikuDeletePicture).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Remove picture 1 of 1' }));
    expect(api.hikuDeletePicture).toHaveBeenCalledWith(CID, PID);
  });

  it('S3: a send the server refuses for its pictures leaves no "Not sent" and no Retry; the text and the pictures stay in the composer with the server\'s sentence', async () => {
    api.hikuUploadPicture.mockResolvedValue({ picture: stored });
    api.hikuSendMessage.mockRejectedValue(new ApiError(HIKU_PICTURE_TEXT.notFound, 422, 'picture_not_found'));
    renderPage(`/ask-hiku/${CID}`);
    await screen.findByRole('heading', { level: 1, name: 'Pictures chat' });
    await userEvent.upload(input(), png(), { applyAccept: false });
    await screen.findByRole('img', { name: 'Picture 1 of 1' });
    await userEvent.type(screen.getByRole('textbox', { name: 'Message to Hiku' }), 'what is this?{Enter}');
    await waitFor(() => expect(api.hikuSendMessage).toHaveBeenCalledTimes(1));
    expect(await screen.findByRole('alert')).toHaveTextContent(HIKU_PICTURE_TEXT.notFound);
    expect(screen.queryByText(/Not sent\./)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
    expect(screen.getByRole('textbox', { name: 'Message to Hiku' })).toHaveValue('what is this?');
    expect(screen.getByRole('img', { name: 'Picture 1 of 1' })).toBeInTheDocument();
  });

  it('S3/smaller: pictures too big together are refused before anything is uploaded', async () => {
    renderPage(`/ask-hiku/${CID}`);
    await screen.findByRole('heading', { level: 1, name: 'Pictures chat' });
    const huge = (name: string) => new File(['x'], name, { type: 'image/png' });
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((cb: BlobCallback, type?: string) => {
      // 3.05 MiB each (under the 3.5 MiB cap): five of them are over the 12 MiB a message may carry together.
      cb(new Blob([new Uint8Array(3.05 * 1024 * 1024)], { type: type ?? 'image/png' }));
    });
    await userEvent.upload(input(), [huge('a.png'), huge('b.png'), huge('c.png'), huge('d.png'), huge('e.png')], { applyAccept: false });
    await waitFor(() => expect(screen.getAllByRole('img')).toHaveLength(4), { timeout: 15_000 });
    await userEvent.type(screen.getByRole('textbox', { name: 'Message to Hiku' }), 'all of them{Enter}');
    expect(await screen.findByRole('alert')).toHaveTextContent(HIKU_PICTURE_TEXT.tooMuch);
    expect(api.hikuUploadPicture).not.toHaveBeenCalled();
    expect(api.hikuSendMessage).not.toHaveBeenCalled();
  });

  it('S3: Retry of a message that carried pictures uploads fresh copies and sends them; a picture that is gone sends nothing and says so', async () => {
    const message = { id: 'm1', seq: 1, author: 'user' as const, kind: 'text' as const, body: 'what is this?', card: { type: 'pictures' as const, pictures: [stored] }, turn_id: 't1', created_at: T0 };
    const errorReply = { id: 'm2', seq: 2, author: 'hiku' as const, kind: 'error' as const, body: 'Something went wrong on my side. Nothing was changed.', card: null, turn_id: 't1', created_at: T0 };
    api.hikuGetConversation.mockResolvedValue({ ...detail(), messages: [message, errorReply], last_seq: 2, turn: { id: 't1', state: 'failed' } });
    const dataUrl = `data:image/png;base64,${Buffer.from('pixels').toString('base64')}`;
    primePictureUrl(CID, PID, dataUrl);
    api.hikuUploadPicture.mockResolvedValue({ picture: { ...stored, id: 'bbbbbbbb-2222-4333-8444-555555555555' } });
    api.hikuSendMessage.mockResolvedValue({ status: 'queued', duplicate: false, turn_id: 't3', message: { id: 'm3', seq: 3 } });
    renderPage(`/ask-hiku/${CID}`);
    await userEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(api.hikuSendMessage).toHaveBeenCalledTimes(1));
    expect(api.hikuUploadPicture).toHaveBeenCalledTimes(1);
    expect(api.hikuSendMessage.mock.calls[0][1]).toMatchObject({ text: 'what is this?', picture_ids: ['bbbbbbbb-2222-4333-8444-555555555555'] });
    expect(api.hikuSendMessage.mock.calls[0][1].client_message_id).not.toBe(undefined);
  });
});
