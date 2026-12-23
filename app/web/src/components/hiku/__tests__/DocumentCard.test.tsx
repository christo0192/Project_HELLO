/**
 * The document card (`document`): title, summary, page kind and version, four real buttons, the large dialog with the
 * page in a script-less sandbox, the three downloads, and the plain words when something cannot be done. The API, the
 * print window and the picture export are replaced; what is held is what this page does with a document.
 */
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../../lib/api-client';

const hoisted = vi.hoisted(() => ({
  hikuDocument: vi.fn(),
  printDocument: vi.fn(),
  documentToPng: vi.fn(),
  saveFile: vi.fn(),
}));

vi.mock('../../../api', () => ({ api: { hikuDocument: hoisted.hikuDocument } }));
vi.mock('../../../lib/hiku/document', async () => {
  const actual = await vi.importActual<typeof import('../../../lib/hiku/document')>('../../../lib/hiku/document');
  return { ...actual, printDocument: hoisted.printDocument, documentToPng: hoisted.documentToPng, saveFile: hoisted.saveFile };
});

import { PngTooLongError, PngUnsupportedError } from '../../../lib/hiku/document';
import { HIKU_DOCUMENT_COPY } from '../../../lib/hiku/document-copy';
import { DocumentCardView } from '../cards/DocumentCard';

const ID = '00000000-0000-4000-8000-000000000001';
const CARD = { type: 'document', v: 1, document_id: ID, version: 2, title: 'Funnel one-pager', summary: 'Today\'s funnel with a chart', page: 'a4-portrait' };
const HTML = '<!doctype html><html lang="en"><head><meta http-equiv="Content-Security-Policy" content="default-src \'none\'"></head><body><h1>Funnel</h1></body></html>';
const ANSWER = { document: { id: ID, version: 2, latest_version: 2, title: 'Funnel one-pager', summary: 'S', page: 'a4-portrait', width_px: 794, height_px: 1123, created_at: 'x', html: HTML } };

function renderCard(card: unknown = CARD) {
  return render(<DocumentCardView card={card} body="Funnel one-pager" />);
}

beforeEach(() => {
  hoisted.hikuDocument.mockReset().mockResolvedValue(ANSWER);
  hoisted.printDocument.mockReset().mockResolvedValue(undefined);
  hoisted.documentToPng.mockReset().mockResolvedValue(new Blob(['png'], { type: 'image/png' }));
  hoisted.saveFile.mockReset();
  window.localStorage.clear();
});

afterEach(() => {
  window.localStorage.clear();
});

describe('the card', () => {
  it('shows the title, the summary, the page kind and the version, and four real buttons', () => {
    renderCard();
    const region = screen.getByRole('region', { name: 'Funnel one-pager' });
    expect(within(region).getByText('Today\'s funnel with a chart')).toBeTruthy();
    expect(within(region).getByText('A4 portrait · Version 2')).toBeTruthy();
    for (const name of ['Open', 'Download PDF', 'Download PNG', 'Download HTML']) expect(within(region).getByRole('button', { name })).toBeTruthy();
    expect(screen.getByRole('group', { name: HIKU_DOCUMENT_COPY.actions })).toBeTruthy();
    // Nothing is fetched until a button needs the page.
    expect(hoisted.hikuDocument).not.toHaveBeenCalled();
    // The source never appears on the page itself.
    expect(document.querySelector('iframe')).toBeNull();
  });

  it('is the neutral notice for a card it cannot read, and never throws', () => {
    renderCard({ ...CARD, page: 'a5' });
    expect(screen.getByText('Funnel one-pager')).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('says the kind of a picture and carries its own size', () => {
    renderCard({ ...CARD, page: 'image', width_px: 900, height_px: 500 });
    expect(screen.getByText('Picture · Version 2')).toBeTruthy();
  });
});

describe('Open', () => {
  it('opens a labelled dialog with the page in a frame that has an empty sandbox and the page as srcdoc, and returns focus on Escape', async () => {
    renderCard();
    const open = screen.getByRole('button', { name: 'Open' });
    await userEvent.click(open);
    const dialog = await screen.findByRole('dialog', { name: 'Funnel one-pager' });
    expect(hoisted.hikuDocument).toHaveBeenCalledWith(ID, 2);
    const frame = await within(dialog).findByTitle('Page written by Hiku: Funnel one-pager');
    expect(frame.tagName).toBe('IFRAME');
    expect(frame.getAttribute('sandbox')).toBe('');
    expect(frame.hasAttribute('sandbox')).toBe(true);
    // The keyboard stops on the scrollable box, never inside the frame (Escape would not reach the dialog from there).
    expect(frame.getAttribute('tabindex')).toBe('-1');
    expect(frame.getAttribute('referrerpolicy')).toBe('no-referrer');
    const box = within(dialog).getByRole('region', { name: HIKU_DOCUMENT_COPY.previewRegion });
    expect(box.getAttribute('tabindex')).toBe('0');
    // The page's name is said once (the frame's title); the scroll box has its own, different name.
    expect(within(dialog).queryAllByLabelText('Page written by Hiku: Funnel one-pager')).toHaveLength(0);
    expect(within(dialog).queryAllByTitle('Page written by Hiku: Funnel one-pager')).toHaveLength(1);
    expect((frame as HTMLIFrameElement).srcdoc).toBe(HTML);
    expect(within(dialog).getByText(HIKU_DOCUMENT_COPY.shownSafely)).toBeTruthy();
    // The same four actions are in the dialog.
    for (const name of ['Download PDF', 'Download PNG', 'Download HTML', 'Close']) expect(within(dialog).getByRole('button', { name })).toBeTruthy();
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(document.activeElement).toBe(open);
  });

  it('never gives any frame a script, form, popup or navigation permission', async () => {
    renderCard();
    await userEvent.click(screen.getByRole('button', { name: 'Open' }));
    await screen.findByTitle('Page written by Hiku: Funnel one-pager');
    for (const frame of Array.from(document.querySelectorAll('iframe'))) {
      const sandbox = frame.getAttribute('sandbox');
      expect(sandbox).not.toBeNull();
      for (const t of ['allow-scripts', 'allow-forms', 'allow-popups', 'allow-top-navigation']) expect(sandbox).not.toContain(t);
    }
    // The page's own text is in no element of this page, only inside the frame's srcdoc attribute.
    expect(document.body.querySelector('h1')).toBeNull();
  });

  it('says in plain words when the document cannot be loaded or is not this person\'s any more', async () => {
    hoisted.hikuDocument.mockRejectedValueOnce(new ApiError('not_found', 404));
    renderCard();
    await userEvent.click(screen.getByRole('button', { name: 'Open' }));
    expect((await screen.findAllByText(HIKU_DOCUMENT_COPY.unavailable)).length).toBeGreaterThan(0);
    await userEvent.keyboard('{Escape}');
    hoisted.hikuDocument.mockRejectedValueOnce(new Error('network'));
    await userEvent.click(screen.getByRole('button', { name: 'Open' }));
    expect((await screen.findAllByText(HIKU_DOCUMENT_COPY.loadFailed)).length).toBeGreaterThan(0);
  });

  it('refuses an answer that is not a document', async () => {
    hoisted.hikuDocument.mockResolvedValueOnce({ document: { id: 'x' } });
    renderCard();
    await userEvent.click(screen.getByRole('button', { name: 'Open' }));
    expect((await screen.findAllByText(HIKU_DOCUMENT_COPY.loadFailed)).length).toBeGreaterThan(0);
    expect(document.querySelector('iframe')).toBeNull();
  });
});

describe('the downloads', () => {
  it('PDF opens the print window on the page; the "Save as PDF" sentence is said once per browser, not once per card', async () => {
    render(<><DocumentCardView card={CARD} body="a" /><DocumentCardView card={{ ...CARD, document_id: '00000000-0000-4000-8000-000000000002', title: 'Second' }} body="b" /></>);
    // Cards say nothing before a PDF is asked for.
    expect(screen.queryByText(HIKU_DOCUMENT_COPY.pdfHint)).toBeNull();
    await userEvent.click(screen.getAllByRole('button', { name: 'Download PDF' })[0]);
    await waitFor(() => expect(hoisted.printDocument).toHaveBeenCalledWith(HTML, 'Print view of Funnel one-pager'));
    // The card that asked says it; the other card does not.
    await waitFor(() => expect(screen.getAllByText(HIKU_DOCUMENT_COPY.pdfHint)).toHaveLength(1));
    expect(window.localStorage.getItem('hiku.document.pdfHintSeen')).toBe('1');
    await userEvent.click(screen.getAllByRole('button', { name: 'Download PDF' })[1]);
    await waitFor(() => expect(hoisted.printDocument).toHaveBeenCalledTimes(2));
    expect(screen.getAllByText(HIKU_DOCUMENT_COPY.pdfHint)).toHaveLength(1);
  });

  it('the dialog says it before the first PDF, and not once it has been seen', async () => {
    renderCard();
    await userEvent.click(screen.getByRole('button', { name: 'Open' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(HIKU_DOCUMENT_COPY.pdfHint)).toBeTruthy();
    await userEvent.keyboard('{Escape}');
    window.localStorage.setItem('hiku.document.pdfHintSeen', '1');
    await userEvent.click(screen.getByRole('button', { name: 'Open' }));
    const again = await screen.findByRole('dialog');
    expect(within(again).queryByText(HIKU_DOCUMENT_COPY.pdfHint)).toBeNull();
  });

  it('says so when the print window cannot be opened', async () => {
    hoisted.printDocument.mockRejectedValueOnce(new Error('no'));
    renderCard();
    await userEvent.click(screen.getByRole('button', { name: 'Download PDF' }));
    expect(await screen.findByText(HIKU_DOCUMENT_COPY.pdfFailed)).toBeTruthy();
  });

  it('HTML saves the assembled page, the policy inside it, under a plain file name', async () => {
    renderCard();
    await userEvent.click(screen.getByRole('button', { name: 'Download HTML' }));
    await waitFor(() => expect(hoisted.saveFile).toHaveBeenCalledTimes(1));
    const [blob, name] = hoisted.saveFile.mock.calls[0] as [Blob, string];
    expect(name).toBe('funnel-one-pager-v2.html');
    // Saved, never opened as a page on this app's address.
    expect(blob.type).toBe('application/octet-stream');
    // jsdom's Blob has no text(): read it as a browser's FileReader does.
    const text = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(reader.error);
      reader.readAsText(blob);
    });
    expect(text).toBe(HTML);
    expect(text).toContain('Content-Security-Policy');
  });

  it('PNG saves the picture; and when the browser cannot make it the button turns off with the reason beside it', async () => {
    renderCard();
    await userEvent.click(screen.getByRole('button', { name: 'Download PNG' }));
    await waitFor(() => expect(hoisted.saveFile).toHaveBeenCalledTimes(1));
    expect(hoisted.saveFile.mock.calls[0][1]).toBe('funnel-one-pager-v2.png');
    hoisted.documentToPng.mockRejectedValueOnce(new PngUnsupportedError());
    await userEvent.click(screen.getByRole('button', { name: 'Download PNG' }));
    const reason = await screen.findByText(HIKU_DOCUMENT_COPY.pngUnavailable);
    const button = screen.getByRole('button', { name: 'Download PNG' }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(button.getAttribute('aria-describedby')).toContain(reason.id);
    expect(hoisted.saveFile).toHaveBeenCalledTimes(1);
  });

  it('says a page is too long for one picture (not that the browser cannot), and leaves the button on', async () => {
    hoisted.documentToPng.mockRejectedValueOnce(new PngTooLongError());
    renderCard();
    await userEvent.click(screen.getByRole('button', { name: 'Download PNG' }));
    expect(await screen.findByText(HIKU_DOCUMENT_COPY.pngTooLong)).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Download PNG' }) as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByText(HIKU_DOCUMENT_COPY.pngUnavailable)).toBeNull();
  });

  it('opening the dialog starts clean: an old message from an earlier action is gone', async () => {
    hoisted.hikuDocument.mockRejectedValueOnce(new Error('network'));
    renderCard();
    await userEvent.click(screen.getByRole('button', { name: 'Download HTML' }));
    expect(await screen.findByText(HIKU_DOCUMENT_COPY.loadFailed)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Open' }));
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByTitle('Page written by Hiku: Funnel one-pager');
    expect(screen.queryByText(HIKU_DOCUMENT_COPY.loadFailed)).toBeNull();
  });

  it('ignores a second press in the same moment (a ref, not the render, says it is busy)', async () => {
    let release: () => void = () => undefined;
    hoisted.printDocument.mockImplementation(() => new Promise<void>((r) => { release = r; }));
    renderCard();
    const pdf = screen.getByRole('button', { name: 'Download PDF' });
    await act(async () => {
      pdf.click();
      pdf.click();
    });
    expect(hoisted.printDocument).toHaveBeenCalledTimes(1);
    await act(async () => { release(); });
  });

  it('keeps focus on a busy button (aria-disabled, never disabled) and ignores a second press', async () => {
    let release: () => void = () => undefined;
    hoisted.printDocument.mockImplementation(() => new Promise<void>((r) => { release = r; }));
    renderCard();
    const pdf = screen.getByRole('button', { name: 'Download PDF' });
    await userEvent.click(pdf);
    await waitFor(() => expect(pdf.getAttribute('aria-busy')).toBe('true'));
    expect(pdf.getAttribute('aria-disabled')).toBe('true');
    expect((pdf as HTMLButtonElement).disabled).toBe(false);
    await userEvent.click(pdf);
    expect(hoisted.printDocument).toHaveBeenCalledTimes(1);
    await act(async () => { release(); });
    await waitFor(() => expect(pdf.getAttribute('aria-busy')).toBeNull());
  });

  it('fetches the page once for several downloads', async () => {
    renderCard();
    await userEvent.click(screen.getByRole('button', { name: 'Download HTML' }));
    await waitFor(() => expect(hoisted.saveFile).toHaveBeenCalledTimes(1));
    await userEvent.click(screen.getByRole('button', { name: 'Download PNG' }));
    await waitFor(() => expect(hoisted.saveFile).toHaveBeenCalledTimes(2));
    expect(hoisted.hikuDocument).toHaveBeenCalledTimes(1);
  });
});
