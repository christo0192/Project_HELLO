/**
 * Ask Hiku documents: every sentence the document card and its dialog write themselves. What is IN a document
 * (its title, summary and page) comes from the server and from Hiku; these are the page's own words around it.
 * Kept in a file of their own beside copy.ts so the chat's main copy file stays as it is.
 */
import type { DocumentPage } from './document';

export const HIKU_DOCUMENT_COPY = Object.freeze({
  open: 'Open',
  close: 'Close',
  downloadPdf: 'Download PDF',
  downloadPng: 'Download PNG',
  downloadHtml: 'Download HTML',
  /** Shown beside the buttons until the first PDF has been asked for. */
  pdfHint: 'To save a PDF, choose "Save as PDF" as the destination in the print window.',
  loading: 'Loading the document…',
  loadFailed: 'The document could not be loaded. Try again.',
  unavailable: 'This document is not available to you any more.',
  pdfFailed: 'The print window could not be opened. Download the HTML file instead and print it from your browser.',
  pngBusy: 'Making the picture…',
  pngTooLong: 'This document is too long for one picture; download the PDF instead.',
  pngUnavailable: 'This browser cannot make a PNG of this document. Download the PDF or the HTML file instead.',
  /** The accessible name of the preview frame: the page is Hiku's writing, and says so. */
  previewFrame: (title: string) => `Page written by Hiku: ${title}`,
  /** The scrollable box around the frame (the one place the keyboard stops): how to move in it. */
  previewRegion: 'Preview of the document. Use the arrow keys, Page Up and Page Down to scroll it.',
  printFrame: (title: string) => `Print view of ${title}`,
  version: (n: number) => `Version ${n}`,
  /** What the dialog says about how it is shown. */
  shownSafely: 'This page was written by Hiku from your data. It is shown without scripts and cannot load anything from the internet.',
  /** The group of buttons, for a screen reader. */
  actions: 'Open or download this document',
  docKind: Object.freeze({
    'a4-portrait': 'A4 portrait',
    'a4-landscape': 'A4 landscape',
    'letter-portrait': 'Letter portrait',
    'letter-landscape': 'Letter landscape',
    image: 'Picture',
  } satisfies Record<DocumentPage, string>),
} as const);
