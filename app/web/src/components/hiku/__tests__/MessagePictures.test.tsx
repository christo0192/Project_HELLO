/**
 * The pictures of a stored message (M047): thumbnails from the card, fetched with the page's own sign-in as data
 * URLs, each opening larger in a dialog; a picture that cannot be loaded says so in a plain sentence.
 */
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { HIKU_PICTURE_TEXT } from '../../../lib/hiku/copy';
import { primePictureUrl, resetPictureUrlsForTests } from '../../../lib/hiku/picture-urls';
import { MessagePictures } from '../MessagePictures';

const api = vi.hoisted(() => ({ hikuPicture: vi.fn() }));
vi.mock('../../../api', () => ({ api }));

const CONV = '11111111-2222-4333-8444-555555555555';
const A = 'aaaaaaaa-2222-4333-8444-555555555555';
const B = 'bbbbbbbb-2222-4333-8444-555555555555';
const card = { type: 'pictures', pictures: [{ id: A, mime: 'image/png', width: 640, height: 280, bytes: 1000 }, { id: B, mime: 'image/png', width: 760, height: 240, bytes: 1000 }] };

beforeEach(() => {
  api.hikuPicture.mockReset();
  resetPictureUrlsForTests();
});

describe('MessagePictures', () => {
  it('shows nothing for a message without pictures', () => {
    const { container } = render(<MessagePictures conversationId={CONV} card={null} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('fetches each picture with the page\'s sign-in, shows thumbnails, and opens one larger in a dialog', async () => {
    api.hikuPicture.mockImplementation(async () => ({ blob: new Blob(['pixels'], { type: 'image/png' }), filename: 'picture' }));
    render(<MessagePictures conversationId={CONV} card={card} />);
    expect(screen.getByRole('list', { name: HIKU_PICTURE_TEXT.sentGroupName })).toBeInTheDocument();
    const first = await screen.findByRole('button', { name: 'Open picture 1 of 2' });
    await waitFor(() => expect(first).not.toBeDisabled());
    expect(api.hikuPicture).toHaveBeenCalledWith(CONV, A);
    expect(api.hikuPicture).toHaveBeenCalledWith(CONV, B);
    expect(first.querySelector('img')?.getAttribute('src')).toMatch(/^data:image\/png;base64,/);
    await userEvent.click(first);
    const dialog = await screen.findByRole('dialog', { name: 'Picture 1 of 2' });
    expect(dialog.querySelector('img')).toHaveAttribute('alt', 'Picture 1 of 2');
    await userEvent.click(screen.getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(first).toHaveFocus());
  });

  it('a picture the person just added needs no download', async () => {
    primePictureUrl(CONV, A, 'data:image/png;base64,AAAA');
    primePictureUrl(CONV, B, 'data:image/png;base64,BBBB');
    render(<MessagePictures conversationId={CONV} card={card} />);
    expect(await screen.findByRole('button', { name: 'Open picture 2 of 2' })).not.toBeDisabled();
    expect(api.hikuPicture).not.toHaveBeenCalled();
  });

  it('one that cannot be loaded says so, without a file name or an address', async () => {
    api.hikuPicture.mockRejectedValue(new Error('404'));
    render(<MessagePictures conversationId={CONV} card={card} />);
    expect(await screen.findAllByText(HIKU_PICTURE_TEXT.notLoaded)).toHaveLength(2);
  });
});
