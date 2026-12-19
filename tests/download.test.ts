// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadConfig } from '../server/config.mjs';
import { MAX_DOWNLOAD_BYTES, safeFileName, saveDownload } from '../server/downloads.mjs';
import { createGmailClient } from '../server/gmail/client.mjs';
import { createMail } from '../server/mail.mjs';
import { toolDefinitions } from '../server/mcp.mjs';
import { createSecretStore } from '../server/secrets.mjs';

const ME = 'me@example.com';
const MSG = 'msg1';
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
/** Bytes whose base64 has + and / in it, so base64url (- and _) decoding is really tested. */
const PDF = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.from([0xfb, 0xff, 0xbf, 0x3e, 0x3f, 0x00, 0xfe])]);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xfb, 0xef]);

type Att = { filename: string; mimeType: string; data: Buffer; size?: number };
/** Fake Gmail REST: one message with these attachments. Attachment ids change on every message read, as Gmail's can. */
function fakeGmail(atts: Att[]) {
  let reads = 0;
  const calls: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    const p = url.pathname.replace('/gmail/v1/users/me', '');
    calls.push(p);
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
    if (p === `/messages/${MSG}`) {
      reads += 1;
      const parts = [
        { mimeType: 'text/plain', body: { data: Buffer.from('see attached').toString('base64url'), size: 12 } },
        ...atts.map((a, i) => ({ filename: a.filename, mimeType: a.mimeType, body: { attachmentId: `ANGjdJ${'x'.repeat(40)}r${reads}i${i}`, size: a.size ?? a.data.length } })),
      ];
      return json(200, { id: MSG, threadId: 't1', labelIds: ['INBOX'], payload: { mimeType: 'multipart/mixed', headers: [{ name: 'Subject', value: 'Take-home' }], parts } });
    }
    const m = new RegExp(`^/messages/${MSG}/attachments/ANGjdJx+r\\d+i(\\d+)$`).exec(p);
    if (m && atts[Number(m[1])]) {
      const a = atts[Number(m[1])]!;
      return json(200, { size: a.data.length, data: a.data.toString('base64url') });
    }
    if (p.includes('/attachments/')) return json(400, { error: { message: 'Invalid attachment token' } });
    return json(404, { error: { message: 'Not Found' } });
  }) as unknown as typeof fetch;
  const gmail = createGmailClient({ oauth: { accessToken: async () => 'token' }, fetch: fetchImpl });
  return { gmail, calls };
}

let dir = '';
let secrets: ReturnType<typeof createSecretStore>;
const principal = { keyId: 'k1', name: 'agent', scopes: ['mail:read'], accounts: ['*'] };

function setup(atts: Att[], sub: string) {
  const { gmail, calls } = fakeGmail(atts);
  const downloadsDir = path.join(dir, sub);
  const mail = createMail({ secrets, gmail, attachmentsDir: undefined, downloadsDir });
  return { mail, gmail, calls, downloadsDir };
}

beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'jobhunt-download-'));
  secrets = createSecretStore(path.join(dir, 'secrets.sqlite'));
  secrets.accounts.save({ email: ME, refreshToken: 'rt' });
});

afterAll(() => {
  secrets.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('gmail getAttachment', () => {
  it('decodes base64url data to the exact bytes', async () => {
    const { gmail } = fakeGmail([{ filename: 'a.pdf', mimeType: 'application/pdf', data: PDF }]);
    expect(PDF.toString('base64')).toMatch(/[+/]/); // the encoded form needs - and _ in base64url
    const msg = await gmail.getMessage(ME, MSG);
    const got = await gmail.getAttachment(ME, MSG, msg.attachments[0].attachmentId);
    expect(Buffer.compare(got.data, PDF)).toBe(0);
    expect(got.size).toBe(PDF.length);
  });

  it('errors instead of saving an empty file when Gmail sends no data', async () => {
    const noData = (async () => new Response(JSON.stringify({ size: 10 }), { status: 200 })) as unknown as typeof fetch;
    const gmail = createGmailClient({ oauth: { accessToken: async () => 'token' }, fetch: noData });
    await expect(gmail.getAttachment(ME, MSG, 'id')).rejects.toMatchObject({ status: 502 });
  });
});

describe('safeFileName / saveDownload', () => {
  it('keeps every file inside the folder whatever the name', () => {
    const out = path.join(dir, 'traversal');
    const evil = ['../../etc/passwd', '..\\..\\win.ini', '/abs/path.pdf', '.bashrc', '..', '...', '', 'a/../../b.pdf', 'inv\u202Efdp.exe', 'x\u0000y.pdf', 'C:\\x.pdf'];
    for (const name of evil) {
      const saved = saveDownload(out, name, Buffer.from('x'));
      expect(path.dirname(saved.path)).toBe(out);
      expect(saved.filename).not.toMatch(/[/\\]|\.\.|^\.|[\u0000-\u001f\u202e]/);
    }
    expect(readdirSync(out)).toHaveLength(evil.length);
    expect(safeFileName('../../etc/passwd')).toBe('_._etc_passwd');
    expect(safeFileName('.bashrc')).toBe('bashrc');
    expect(safeFileName('')).toBe('attachment');
    expect(safeFileName('Take-home v2.pdf')).toBe('Take-home v2.pdf');
  });

  it('never overwrites: a taken name gets -1, -2, and the first file is untouched', () => {
    const out = path.join(dir, 'collide');
    const a = saveDownload(out, 'task.pdf', Buffer.from('first'));
    const b = saveDownload(out, 'task.pdf', Buffer.from('second'));
    const c = saveDownload(out, 'task.pdf', Buffer.from('third'));
    expect([a.filename, b.filename, c.filename]).toEqual(['task.pdf', 'task-1.pdf', 'task-2.pdf']);
    expect(readFileSync(a.path, 'utf8')).toBe('first');
    expect(readFileSync(c.path, 'utf8')).toBe('third');
    expect(statSync(a.path).mode & 0o777).toBe(0o600);
  });

  it('does not follow a symlink that has the wanted name', () => {
    const out = path.join(dir, 'symlink');
    saveDownload(out, 'seed', Buffer.from('x'));
    const target = path.join(dir, 'outside.txt');
    writeFileSync(target, 'keep me');
    symlinkSync(target, path.join(out, 'report.pdf'));
    const saved = saveDownload(out, 'report.pdf', Buffer.from('new'));
    expect(saved.filename).toBe('report-1.pdf');
    expect(readFileSync(target, 'utf8')).toBe('keep me');
  });

  it('shortens long names by UTF-8 bytes without splitting a character', () => {
    for (const name of ['履歴書'.repeat(40) + '.pdf', '😀'.repeat(179) + '.pdf', 'a'.repeat(400) + '.pdf']) {
      const saved = saveDownload(path.join(dir, 'long'), name, Buffer.from('x'));
      expect(Buffer.byteLength(saved.filename)).toBeLessThanOrEqual(200);
      expect(saved.filename.endsWith('.pdf')).toBe(true);
      expect(saved.filename).not.toContain('\uFFFD');
      expect(Buffer.from(saved.filename).toString('utf8')).toBe(saved.filename); // no lone surrogate
    }
  });

  it('refuses more than 25 MB', () => {
    expect(() => saveDownload(path.join(dir, 'big'), 'big.bin', Buffer.alloc(MAX_DOWNLOAD_BYTES + 1))).toThrow(/larger than 25 MB/);
    expect(existsSync(path.join(dir, 'big', 'big.bin'))).toBe(false);
  });
});

describe('mail.downloadAttachment', () => {
  const two = [
    { filename: 'omnibound-take-home.pdf', mimeType: 'application/pdf', data: PDF },
    { filename: 'diagram.png', mimeType: 'image/png', data: PNG },
  ];

  it('saves the file picked by name and returns path, size and sha256, never the content', async () => {
    const { mail, downloadsDir } = setup(two, 'byname');
    const r = await mail.downloadAttachment(principal, 'mcp', { messageId: MSG, filename: 'omnibound-take-home.pdf' });
    expect(r).toEqual({ path: path.join(downloadsDir, 'omnibound-take-home.pdf'), filename: 'omnibound-take-home.pdf', mimeType: 'application/pdf', size: PDF.length, sha256: sha(PDF) });
    expect(Buffer.compare(readFileSync(r.path), PDF)).toBe(0);
    expect(JSON.stringify(r)).not.toContain(PDF.toString('base64'));
  });

  it('several files in one mail: each is its own call, by name or by attachmentId', async () => {
    const { mail, gmail } = setup(two, 'several');
    const png = await mail.downloadAttachment(principal, 'mcp', { messageId: MSG, filename: 'DIAGRAM.PNG' }); // case-insensitive fallback
    expect(png.filename).toBe('diagram.png');
    const ids = (await gmail.getMessage(ME, MSG)).attachments.map((a: { attachmentId: string }) => a.attachmentId);
    // That id came from an earlier read; the next read hands out new ids, so it is matched by size.
    const pdf = await mail.downloadAttachment(principal, 'mcp', { messageId: MSG, attachmentId: ids[0] });
    expect(pdf).toMatchObject({ filename: 'omnibound-take-home.pdf', sha256: sha(PDF) });
  });

  it('errors clearly on an unknown filename or attachmentId, and on a name used twice', async () => {
    const { mail } = setup(two, 'unknown');
    await expect(mail.downloadAttachment(principal, 'mcp', { messageId: MSG, filename: 'nope.pdf' })).rejects.toMatchObject({ status: 404, message: expect.stringMatching(/no attachment named "nope.pdf".*"diagram.png"/) });
    await expect(mail.downloadAttachment(principal, 'mcp', { messageId: MSG, attachmentId: 'bogus-id' })).rejects.toMatchObject({ status: 404, message: expect.stringMatching(/attachmentId not found.*pass filename/) });
    await expect(mail.downloadAttachment(principal, 'mcp', { messageId: MSG })).rejects.toMatchObject({ status: 400 });
    const dup = setup([two[0]!, { ...two[0]!, data: Buffer.from('other') }], 'dup');
    await expect(dup.mail.downloadAttachment(principal, 'mcp', { messageId: MSG, filename: 'omnibound-take-home.pdf' })).rejects.toMatchObject({ status: 409 });
  });

  it('refuses an oversized attachment before fetching it', async () => {
    const { mail, calls, downloadsDir } = setup([{ filename: 'huge.zip', mimeType: 'application/zip', data: Buffer.from('x'), size: 30 * 1024 * 1024 }], 'huge');
    await expect(mail.downloadAttachment(principal, 'mcp', { messageId: MSG, filename: 'huge.zip' })).rejects.toMatchObject({ status: 413 });
    expect(calls.some((c) => c.includes('/attachments/'))).toBe(false);
    expect(existsSync(downloadsDir)).toBe(false);
  });

  it('never overwrites an earlier download of the same file', async () => {
    const { mail } = setup(two, 'twice');
    const a = await mail.downloadAttachment(principal, 'mcp', { messageId: MSG, filename: 'diagram.png' });
    const b = await mail.downloadAttachment(principal, 'mcp', { messageId: MSG, filename: 'diagram.png' });
    expect([a.filename, b.filename]).toEqual(['diagram.png', 'diagram-1.png']);
  });

  it('logs message id, name, size and sha256 in the audit log, never the content', async () => {
    const { mail } = setup(two, 'audit');
    await mail.downloadAttachment(principal, 'mcp', { messageId: MSG, filename: 'omnibound-take-home.pdf' });
    const row = secrets.audit.list({ action: 'attachment_download', limit: 1 })[0];
    expect(row).toMatchObject({ ok: true, target: MSG, account: ME, detail: { messageId: MSG, filename: 'omnibound-take-home.pdf', saved: 'omnibound-take-home.pdf', size: PDF.length, sha256: sha(PDF) } });
    expect(JSON.stringify(row)).not.toContain(PDF.toString('base64url'));
  });

  it('is an MCP tool for keys with mail:read', () => {
    const { mail } = setup(two, 'mcp');
    expect(toolDefinitions(mail, principal).map((t) => t.name)).toContain('download_attachment');
    expect(toolDefinitions(mail, { ...principal, scopes: ['discord:send'] }).map((t) => t.name)).not.toContain('download_attachment');
  });
});

describe('downloads folder', () => {
  it('is ~/Downloads/job-hunt-attachments on the laptop, the persisted data volume on a server, or JOBHUNT_DOWNLOADS_DIR', () => {
    expect(loadConfig({ JOBHUNT_SECRETS_DIR: dir }).downloadsDir).toMatch(/[/\\]Downloads[/\\]job-hunt-attachments$/);
    const box = loadConfig({ JOBHUNT_SECRETS_DIR: dir, HOST: '0.0.0.0' });
    expect(box.downloadsDir).toBe(path.join(box.dataDir, 'downloads'));
    expect(loadConfig({ JOBHUNT_SECRETS_DIR: dir, HOST: '0.0.0.0', JOBHUNT_DOWNLOADS_DIR: '/tmp/dl' }).downloadsDir).toBe(path.resolve('/tmp/dl'));
  });
});
