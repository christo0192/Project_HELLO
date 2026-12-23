/**
 * The composer's pictures (M047): added by the picker, by paste and by drop; up to 4; removable thumbnails with
 * accessible names; pictures only is a message; a picture still being made ready holds the send; refusals are plain
 * sentences; focus never falls to the page.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { HIKU_PICTURE_TEXT } from '../../../lib/hiku/copy';
import { usePictureDrafts } from '../../../lib/hiku/picture-drafts';
import type { PictureCodec } from '../../../lib/hiku/pictures';
import { Composer } from '../Composer';

const fastCodec: PictureCodec = {
  decode: async () => ({ width: 800, height: 600, source: {} }),
  encode: async (_s, _w, _h, type) => new Blob(['pixels'], { type }),
};
const neverCodec: PictureCodec = {
  decode: () => new Promise(() => undefined),
  encode: async () => null,
};

function Harness({ onSend, codec = fastCodec }: { onSend: (text: string, count: number) => void; codec?: PictureCodec }) {
  const [value, setValue] = useState('');
  const drafts = usePictureDrafts(codec);
  return (
    <Composer
      value={value}
      onChange={setValue}
      onSend={(t) => {
        onSend(t, drafts.ready().length);
        setValue('');
        drafts.clear();
      }}
      placeholder="Reply to Hiku..."
      kind={null}
      pictures={{ items: drafts.items, onAdd: drafts.add, onRemove: drafts.remove, error: drafts.error, announcement: drafts.announcement }}
    />
  );
}

const png = (name = 'screenshot.png') => new File(['x'], name, { type: 'image/png' });
const input = () => document.querySelector<HTMLInputElement>('input[data-hiku-picture-input]') as HTMLInputElement;

describe('Composer pictures', () => {
  it('the picker adds pictures as thumbnails named by position, with a Remove each, and announces it', async () => {
    render(<Harness onSend={vi.fn()} />);
    await userEvent.upload(input(), [png('a.png'), png('b.png')], { applyAccept: false });
    const list = await screen.findByRole('list', { name: HIKU_PICTURE_TEXT.groupName });
    await waitFor(() => expect(screen.getAllByRole('img')).toHaveLength(2));
    expect(screen.getByRole('img', { name: 'Picture 1 of 2' })).toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'Picture 2 of 2' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Remove picture 1 of 2' })).toBeInTheDocument();
    expect(list.querySelectorAll('li')).toHaveLength(2);
    // The file's own name is not shown anywhere.
    expect(document.body.textContent).not.toContain('a.png');
    expect(document.querySelector('[data-hiku-picture-status]')?.textContent).toMatch(/^Picture \d of 2 added\.$/);
  });

  it('paste: a picture on the clipboard is added and nothing is typed; a clipboard with text pastes the text only (spreadsheet cells arrive with a picture of them)', async () => {
    render(<Harness onSend={vi.fn()} />);
    const box = screen.getByRole('textbox', { name: 'Message to Hiku' });
    const imageOnly = { files: [png()], getData: () => '', types: ['Files'] };
    const notPrevented = fireEvent.paste(box, { clipboardData: imageOnly });
    expect(notPrevented).toBe(false); // preventDefault was called: no text is typed
    expect(await screen.findByRole('img', { name: 'Picture 1 of 1' })).toBeInTheDocument();
    const withText = { files: [png('b.png')], getData: (t: string) => (t === 'text/plain' ? 'some cells' : ''), types: ['Files', 'text/plain'] };
    expect(fireEvent.paste(box, { clipboardData: withText })).toBe(true);
    // No second picture: the text paste stands alone.
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.getAllByRole('img')).toHaveLength(1);
  });

  it('drop: files dropped on the box are added; a drop without files is left alone', async () => {
    render(<Harness onSend={vi.fn()} />);
    const box = screen.getByRole('textbox').parentElement as HTMLElement;
    fireEvent.dragOver(box, { dataTransfer: { types: ['Files'] } });
    expect(screen.getByText(HIKU_PICTURE_TEXT.dropHere)).toBeInTheDocument();
    fireEvent.drop(box, { dataTransfer: { types: ['Files'], files: [png()] } });
    expect(await screen.findByRole('img', { name: 'Picture 1 of 1' })).toBeInTheDocument();
    expect(screen.queryByText(HIKU_PICTURE_TEXT.dropHere)).toBeNull();
    expect(fireEvent.drop(box, { dataTransfer: { types: ['text/plain'], files: [] } })).toBe(true);
  });

  it('at most four; a fifth and a wrong type are refused with the plain sentences', async () => {
    render(<Harness onSend={vi.fn()} />);
    await userEvent.upload(input(), [png(), png(), png(), png(), png()], { applyAccept: false });
    await waitFor(() => expect(screen.getAllByRole('img')).toHaveLength(4));
    expect(screen.getByRole('alert')).toHaveTextContent(HIKU_PICTURE_TEXT.tooMany);
    expect(screen.getByRole('button', { name: /Add a picture/ })).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(screen.getByRole('button', { name: 'Remove picture 4 of 4' }));
    await userEvent.upload(input(), new File(['x'], 'note.gif', { type: 'image/gif' }), { applyAccept: false });
    expect(await screen.findByRole('alert')).toHaveTextContent(HIKU_PICTURE_TEXT.unsupported);
    expect(screen.getAllByRole('img')).toHaveLength(3);
  });

  it('a message may be pictures only: Send works with no text, and the pictures go with it', async () => {
    const onSend = vi.fn();
    render(<Harness onSend={onSend} />);
    const send = screen.getByRole('button', { name: 'Send' });
    expect(send).toHaveAttribute('aria-disabled', 'true');
    await userEvent.upload(input(), png(), { applyAccept: false });
    await screen.findByRole('img', { name: 'Picture 1 of 1' });
    expect(send).not.toHaveAttribute('aria-disabled');
    await userEvent.click(send);
    expect(onSend).toHaveBeenCalledWith('', 1);
    await waitFor(() => expect(screen.queryByRole('img')).toBeNull());
  });

  it('Enter in an empty box sends a pictures-only message too', async () => {
    const onSend = vi.fn();
    render(<Harness onSend={onSend} />);
    await userEvent.upload(input(), png(), { applyAccept: false });
    await screen.findByRole('img');
    await userEvent.type(screen.getByRole('textbox'), '{Enter}');
    expect(onSend).toHaveBeenCalledWith('', 1);
  });

  it('a picture still being made ready holds the send and says so', async () => {
    const onSend = vi.fn();
    render(<Harness onSend={onSend} codec={neverCodec} />);
    await userEvent.type(screen.getByRole('textbox'), 'what is this?');
    await userEvent.upload(input(), png(), { applyAccept: false });
    expect(await screen.findByText(HIKU_PICTURE_TEXT.preparing)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(onSend).not.toHaveBeenCalled();
  });

  it('Remove takes the picture away and keeps focus on the page: the next Remove, else the box', async () => {
    render(<Harness onSend={vi.fn()} />);
    await userEvent.upload(input(), [png(), png()], { applyAccept: false });
    await waitFor(() => expect(screen.getAllByRole('img')).toHaveLength(2));
    await userEvent.click(screen.getByRole('button', { name: 'Remove picture 1 of 2' }));
    await waitFor(() => expect(screen.getAllByRole('img')).toHaveLength(1));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Remove picture 1 of 1' })).toHaveFocus());
    await userEvent.click(screen.getByRole('button', { name: 'Remove picture 1 of 1' }));
    await waitFor(() => expect(screen.getByRole('textbox')).toHaveFocus());
    expect(document.querySelector('[data-hiku-picture-status]')?.textContent).toBe(HIKU_PICTURE_TEXT.removed);
  });

  it('without the pictures prop the composer is exactly the text composer', () => {
    render(<Composer value="" onChange={() => undefined} onSend={() => undefined} placeholder="x" kind={null} />);
    expect(screen.queryByRole('button', { name: /Add a picture/ })).toBeNull();
    expect(document.querySelector('input[data-hiku-picture-input]')).toBeNull();
  });
});
