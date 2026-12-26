/**
 * The resume reader and the virus scanner open files that strangers upload, so
 * neither may be handed this server's secrets. Every case here starts a REAL
 * child process that reports the names of its own settings.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const report = vi.hoisted(() => ({ file: '', calls: 0 }));

// clamscan is not on a developer's machine. The scanner's own options are kept
// exactly as given; only the program is replaced, by a node that writes down the
// names it was started with and then exits as `clamscan` does for a clean file.
vi.mock('node:child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:child_process')>();
  return {
    ...real,
    execFile: (_command: string, _args: string[], options: object, done: (error: unknown) => void) => {
      report.calls += 1;
      return real.execFile(process.execPath, [
        '-e', 'require("node:fs").writeFileSync(process.argv[1], JSON.stringify(Object.keys(process.env)))', report.file,
      ], options, (error) => done(error));
    },
  };
});

const { parseResume } = await import('../lib/resume-parser.js');
const { ClamAvScanner, probeClamAvCapability } = await import('../lib/malware-scanner.js');
const { UNTRUSTED_FILE_ENV_NAMES } = await import('../lib/untrusted-file-env.js');

/** What Windows needs to start any process; Node adds these itself there. */
const WINDOWS_NAMES = ['HOMEDRIVE', 'HOMEPATH', 'LOGONSERVER', 'SYSTEMDRIVE', 'SYSTEMROOT', 'TEMP', 'USERDOMAIN', 'USERNAME', 'USERPROFILE', 'WINDIR'];
/** Added by the operating system or the shell's loader, never by us. */
const SYSTEM_NAMES = process.platform === 'win32' ? WINDOWS_NAMES : ['__CF_USER_TEXT_ENCODING'];
const ALLOWED = new Set<string>([...UNTRUSTED_FILE_ENV_NAMES, ...SYSTEM_NAMES]);

function expectOnlyAllowed(names: string[]): void {
  expect(names.map((n) => n.toUpperCase()).filter((n) => !ALLOWED.has(n))).toEqual([]);
  expect(names.map((n) => n.toUpperCase())).toContain('PATH');
  expect(names).toContain('NODE_ENV');
}

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'untrusted-env-'));
  report.file = join(dir, 'names.json');
  report.calls = 0;
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'synthetic-service-key');
  vi.stubEnv('SYNTHETIC_PROVIDER_KEY', 'synthetic-provider-key');
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe('a child that opens an uploaded file does not get the server settings', () => {
  it('the resume reader', async () => {
    const child = join(dir, 'names-child.mjs');
    writeFileSync(child, 'process.stdin.resume(); process.stdin.on("end", () => { const text = JSON.stringify(Object.keys(process.env));'
      + ' process.stdout.write(JSON.stringify({ ok: true, text, totalLength: text.length })); });');
    const { text } = await parseResume(Buffer.from('synthetic'), 'text/plain', { childScript: child });
    const names = JSON.parse(text) as string[];
    expectOnlyAllowed(names);
    expect(names).toContain('NODE_OPTIONS'); // the memory limit still reaches it
  });

  it('the virus scanner, for an upload', async () => {
    const fresh = async () => ({ fresh: true }) as never;
    const result = await new ClamAvScanner('clamscan', 20_000, fresh, undefined, dir).scan(Buffer.from('synthetic'));
    expect(result.status).toBe('clean');
    expect(report.calls).toBe(1);
    expectOnlyAllowed(JSON.parse(readFileSync(report.file, 'utf8')) as string[]);
  });

  it('the virus scanner, for its own readiness proof', async () => {
    await probeClamAvCapability({ command: 'clamscan', timeoutMs: 20_000, dbDir: dir });
    expect(report.calls).toBe(1);
    expectOnlyAllowed(JSON.parse(readFileSync(report.file, 'utf8')) as string[]);
  });
});

describe('the real resume reader still works with only those settings', () => {
  // The reader's own script, with the real PDF and Word libraries behind it.
  const childScript = fileURLToPath(new URL('../lib/resume-parser-child.mjs', import.meta.url));

  it('reads a PDF', async () => {
    const { text } = await parseResume(Buffer.from(minimalPdf(), 'latin1'), 'application/pdf', { childScript });
    expect(text).toContain('SYNTHETIC');
  });

  it('reads a Word file', async () => {
    // mammoth's own zip library: this package does not depend on one itself.
    const require = createRequire(createRequire(import.meta.url).resolve('mammoth'));
    const JSZip = require('jszip') as new () => { file(name: string, body: string): void; generateAsync(o: { type: 'nodebuffer' }): Promise<Buffer> };
    const zip = new JSZip();
    zip.file('[Content_Types].xml', '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>');
    zip.file('_rels/.rels', '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>');
    zip.file('word/document.xml', '<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>SYNTHETIC</w:t></w:r></w:p></w:body></w:document>');
    const { text } = await parseResume(await zip.generateAsync({ type: 'nodebuffer' }),
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document', { childScript });
    expect(text).toContain('SYNTHETIC');
  });
});

function minimalPdf(): string {
  const stream = 'BT /F1 12 Tf 20 100 Td (SYNTHETIC) Tj ET';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  // Padded: Node keeps small buffers in a shared pool, and the PDF library cannot read from one.
  let out = `%PDF-1.4\n%${' '.repeat(60_000)}\n`;
  const offsets = objects.map((body, i) => { const at = out.length; out += `${i + 1} 0 obj\n${body}\nendobj\n`; return at; });
  const xref = out.length;
  out += `xref\n0 6\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  return `${out}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
}
