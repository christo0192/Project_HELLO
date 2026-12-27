/**
 * Invented PDF and Word files for the tests of "Sources", built byte by byte: no real document is committed.
 */

export interface PdfText { x: number; y: number; text: string; size?: number; bold?: boolean }

function pdfOf(objects: Array<string | Buffer>): Buffer {
  const parts: Buffer[] = [Buffer.from('%PDF-1.4\n', 'latin1')];
  const offsets: number[] = [];
  let at = parts[0]!.length;
  const add = (b: Buffer): void => { parts.push(b); at += b.length; };
  objects.forEach((o, i) => {
    offsets.push(at);
    add(Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`, 'latin1'), typeof o === 'string' ? Buffer.from(o, 'latin1') : o, Buffer.from('\nendobj\n', 'latin1')]));
  });
  const xref = at;
  const rows = offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('');
  add(Buffer.from(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${rows}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`, 'latin1'));
  return Buffer.concat(parts);
}

/** A PDF of text placed on pages (Helvetica, or Helvetica-Bold). */
export function makePdf(pages: ReadonlyArray<readonly PdfText[]>): Buffer {
  const kids = pages.map((_, i) => `${5 + i * 2} 0 R`).join(' ');
  const objects: string[] = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>',
  ];
  pages.forEach((items, i) => {
    const stream = items.map((t) => `BT /F${t.bold ? 2 : 1} ${t.size ?? 11} Tf ${t.x} ${t.y} Td (${t.text.replace(/[\\()]/g, '\\$&')}) Tj ET`).join('\n');
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents ${6 + i * 2} 0 R /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> >>`,
      `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    );
  });
  return pdfOf(objects);
}

/** A "scanned" page: one grey picture and no text. */
export function makePicturePdf(): Buffer {
  const picture = Buffer.alloc(64, 0x80);
  const draw = 'q 500 0 0 700 40 70 cm /Im1 Do Q';
  return pdfOf([
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /XObject << /Im1 5 0 R >> >> >>',
    `<< /Length ${draw.length} >>\nstream\n${draw}\nendstream`,
    Buffer.concat([
      Buffer.from('<< /Type /XObject /Subtype /Image /Width 8 /Height 8 /ColorSpace /DeviceGray /BitsPerComponent 8 /Length 64 >>\nstream\n', 'latin1'),
      picture, Buffer.from('\nendstream', 'latin1'),
    ]),
  ]);
}

/** A benefits table without a currency sign: label and amount are two cells. */
export const benefitsPdf = (): Buffer => makePdf([[
  { x: 50, y: 780, text: 'Employee benefits', size: 20, bold: true },
  { x: 50, y: 740, text: 'Group health insurance', size: 14, bold: true },
  { x: 50, y: 715, text: 'Coverage' }, { x: 300, y: 715, text: 'Employee, spouse, children and parents' },
  { x: 50, y: 697, text: 'Sum insured' }, { x: 300, y: 697, text: '5,00,000' },
  { x: 50, y: 679, text: 'Room rent limit' }, { x: 300, y: 679, text: '7500' },
  { x: 50, y: 640, text: 'Wellbeing', size: 14, bold: true },
  { x: 50, y: 615, text: 'Counselling sessions are free for every employee and for the family.' },
]]);

/** A handbook of three pages for one job, with a shift line, a printed header and page numbers. */
export const handbookPdf = (): Buffer => makePdf([1, 2, 3].map((page) => [
  { x: 50, y: 815, text: 'Sales handbook, internal copy', size: 8 },
  ...(page === 1 ? [
    { x: 50, y: 780, text: 'Working hours', size: 15, bold: true },
    { x: 50, y: 755, text: 'The shift is 1 PM to 10 PM, five days a week, and the weekly offs are the' },
    { x: 50, y: 741, text: 'Saturday and the Sunday of every week.' },
  ] : page === 2 ? [
    { x: 50, y: 780, text: 'Training', size: 15, bold: true },
    { x: 50, y: 755, text: 'New joiners train for 2 weeks with the team before the first customer call.' },
    { x: 50, y: 720, text: 'Relocation', size: 15, bold: true },
    { x: 50, y: 695, text: 'Relocation support is given to every new joiner who moves to the city for' },
    { x: 50, y: 681, text: 'the role, up to 50,000 rupees, for band 4 and above only.' },
  ] : [
    { x: 50, y: 780, text: 'Leaving', size: 15, bold: true },
    { x: 50, y: 755, text: 'The notice period is 30 days for every sales role.' },
  ]),
  { x: 290, y: 30, text: `Page ${page} of 3`, size: 8 },
]));

// ---------------------------------------------------------------------------------------------
// Word
// ---------------------------------------------------------------------------------------------

function crc32(b: Buffer): number {
  let c = 0xffffffff;
  for (const byte of b) {
    c ^= byte;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  return (c ^ 0xffffffff) >>> 0;
}

/** A ZIP whose files are stored as they are. */
function zip(files: ReadonlyArray<readonly [name: string, data: Buffer]>): Buffer {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let at = 0;
  for (const [name, data] of files) {
    const n = Buffer.from(name);
    const head = Buffer.alloc(26);
    head.writeUInt16LE(20, 0);
    head.writeUInt32LE(crc32(data), 10);
    head.writeUInt32LE(data.length, 14);
    head.writeUInt32LE(data.length, 18);
    head.writeUInt16LE(n.length, 22);
    const entry = Buffer.concat([Buffer.from('PK\u0003\u0004', 'latin1'), head, n, data]);
    const offset = Buffer.alloc(14);
    offset.writeUInt32LE(at, 10);
    central.push(Buffer.concat([Buffer.from('PK\u0001\u0002', 'latin1'), Buffer.from([20, 0]), head, offset, n]));
    local.push(entry);
    at += entry.length;
  }
  const dir = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.write('PK\u0005\u0006', 0, 'latin1');
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(at, 16);
  return Buffer.concat([...local, dir, end]);
}

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"';
const run = (text: string, bold = false): string => `<w:r>${bold ? '<w:rPr><w:b/></w:rPr>' : ''}<w:t xml:space="preserve">${text}</w:t></w:r>`;
export const wordHeading = (level: number, text: string): string => `<w:p><w:pPr><w:pStyle w:val="Heading${level}"/></w:pPr>${run(text)}</w:p>`;
export const wordPara = (text: string, bold = false): string => `<w:p>${run(text, bold)}</w:p>`;
export const wordTable = (rows: readonly (readonly string[])[]): string => `<w:tbl>${rows.map((r) => `<w:tr>${r.map((c) => `<w:tc>${wordPara(c)}</w:tc>`).join('')}</w:tr>`).join('')}</w:tbl>`;
export const WORD_PICTURE = '<w:p><w:r><w:drawing><wp:inline><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:blipFill><a:blip r:embed="rIdPic"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>';

/** A .docx with a picture part (used only by WORD_PICTURE). */
export function makeWord(body: string): Buffer {
  const xml = (s: string): Buffer => Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>${s}`, 'utf-8');
  const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const styles = [1, 2, 3].map((n) => `<w:style w:type="paragraph" w:styleId="Heading${n}"><w:name w:val="heading ${n}"/></w:style>`).join('');
  return zip([
    ['[Content_Types].xml', xml('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>')],
    ['_rels/.rels', xml(`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${rel}/officeDocument" Target="word/document.xml"/></Relationships>`)],
    ['word/_rels/document.xml.rels', xml(`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${rel}/styles" Target="styles.xml"/><Relationship Id="rIdPic" Type="${rel}/image" Target="media/p.png"/></Relationships>`)],
    ['word/styles.xml', xml(`<w:styles ${W}>${styles}</w:styles>`)],
    ['word/media/p.png', Buffer.from('PICTUREBYTES')],
    ['word/document.xml', xml(`<w:document ${W}><w:body>${body}</w:body></w:document>`)],
  ]);
}

export const policyWord = (): Buffer => makeWord([
  wordHeading(1, 'Leave policy'),
  wordPara('Every employee gets 24 paid leaves a year.'),
  WORD_PICTURE,
  wordHeading(2, 'Parental leave'),
  wordTable([['Maternity', '26 weeks'], ['Paternity', '2 weeks']]),
  wordPara('Public holidays', true),
  wordPara('कंपनी कर्नाटक के कैलेंडर को मानती है।'),
].join(''));
