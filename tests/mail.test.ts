// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHmac, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createAlerts } from '../server/alerts.mjs';
import { createApp } from '../server/app.mjs';
import { createAuth } from '../server/auth.mjs';
import { createBackups } from '../server/backup.mjs';
import { deploymentProblems, loadConfig } from '../server/config.mjs';
import { createSealer } from '../server/crypto.mjs';
import { createGmailClient } from '../server/gmail/client.mjs';
import { createOAuth } from '../server/gmail/oauth.mjs';
import { checkRecipients, createMail, matchesRule } from '../server/mail.mjs';
import { createMcpHandler } from '../server/mcp.mjs';
import { createRoutes } from '../server/routes.mjs';
import { createSampleStore } from '../server/samples.mjs';
import { createSecretStore } from '../server/secrets.mjs';
import { createStore } from '../server/store.mjs';
import { createTelegram } from '../server/telegram.mjs';
import { createWatcher } from '../server/watch.mjs';
import { ApiRepository, checkServer } from '../src/shared/storage/ApiRepository';
import { NESTED_REPLY_FROM, NESTED_REPLY_HTML, NESTED_REPLY_TEXT } from './fixtures/gmail-nested-reply';
import { createFakeGoogle, rawHeader } from './fixtures/fake-google';

const ALICE = 'alice@example.com';
const BOB = 'bob@example.org';

let dir = '';
let base = '';
let app: ReturnType<typeof createApp>;
let store: ReturnType<typeof createStore>;
let secrets: ReturnType<typeof createSecretStore>;
let auth: ReturnType<typeof createAuth>;
let watcher: ReturnType<typeof createWatcher>;
let alerts: ReturnType<typeof createAlerts>;
let mailForWatcher: ReturnType<typeof createMail>;
const BOT_TOKEN = '987654321:AAFakeDashboardTokenOnly_abcdefghijklmn';
const telegramSent: string[] = [];
/** Minimal fake Bot API for the dashboard routes; alerts.test.ts covers Telegram itself. */
const telegramFetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
  const [, bot, method] = new URL(String(input)).pathname.split('/');
  const ok = (result: unknown) => new Response(JSON.stringify({ ok: true, result }), { status: 200 });
  if (bot !== `bot${BOT_TOKEN}`) return new Response(JSON.stringify({ ok: false, description: 'Unauthorized' }), { status: 401 });
  if (method === 'getMe') return ok({ username: 'dash_bot' });
  if (method === 'sendMessage') return (telegramSent.push(JSON.parse(String(init.body)).text), ok({}));
  return ok([]);
}) as unknown as typeof fetch;
let google: ReturnType<typeof createFakeGoogle>;
let adminKey = '';
let cookie = '';

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(port));
    });
  });
}

type CallOpts = { key?: string; body?: unknown; origin?: string; cookie?: string; headers?: Record<string, string> };
async function call(method: string, p: string, o: CallOpts = {}) {
  const headers: Record<string, string> = { ...o.headers };
  if (o.key) headers.authorization = `Bearer ${o.key}`;
  if (o.origin) headers.origin = o.origin;
  if (o.cookie) headers.cookie = o.cookie;
  if (o.body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(base + p, { method, headers, body: o.body === undefined ? undefined : JSON.stringify(o.body), redirect: 'manual' });
  const text = await res.text();
  let body: any = text;
  try {
    body = text ? JSON.parse(text) : undefined;
  } catch {}
  return { status: res.status, body, headers: res.headers };
}

/** Connect a Gmail account the way the dashboard does: start -> Google -> callback. */
async function connect(email: string) {
  const start = await call('GET', `/auth/google/start?login_hint=${encodeURIComponent(email)}`, { cookie });
  expect(start.status).toBe(302);
  const consent = new URL(start.headers.get('location')!);
  expect(consent.hostname).toBe('accounts.google.com');
  expect(consent.searchParams.get('login_hint')).toBe(email);
  expect(consent.searchParams.get('code_challenge_method')).toBe('S256');
  const cb = await call('GET', `/auth/google/callback?code=code-${encodeURIComponent(email)}&state=${consent.searchParams.get('state')}`);
  expect(cb.status).toBe(302);
  return cb.headers.get('location')!;
}

const key = (fields: Parameters<typeof auth.createKey>[0]) => auth.createKey(fields).key;

beforeAll(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'jobhunt-mail-'));
  const attachDir = path.join(dir, 'attach');
  mkdirSync(attachDir);
  writeFileSync(path.join(attachDir, 'resume.pdf'), '%PDF-1.4 fake');
  writeFileSync(path.join(dir, 'outside.txt'), 'secret');
  const port = await freePort();
  const config = loadConfig({ PORT: String(port), JOBHUNT_SECRETS_DIR: dir, JOBHUNT_DB: path.join(dir, 'job.sqlite'), JOBHUNT_ATTACHMENTS_DIR: attachDir, GOOGLE_CLIENT_ID: 'cid', GOOGLE_CLIENT_SECRET: 'csecret' });
  google = createFakeGoogle();
  store = createStore(config.dbPath);
  secrets = createSecretStore(config.secretsDbPath);
  const oauth = createOAuth({ client: config.google, redirectUri: config.googleRedirectUri, secrets, sealer: createSealer(randomBytes(32)), fetch: google.fetch });
  const gmail = createGmailClient({ oauth, fetch: google.fetch });
  const mail = createMail({ secrets, gmail, attachmentsDir: config.attachmentsDir });
  mailForWatcher = mail;
  const sealer = createSealer(randomBytes(32));
  const telegram = createTelegram({ secrets, sealer, fetch: telegramFetch });
  alerts = createAlerts({ secrets, telegram });
  watcher = createWatcher({ secrets, gmail, fetch: google.fetch, onRun: (r) => alerts.watchRun(r) });
  const backups = createBackups({ sources: [{ name: 'jobhunt', path: config.dbPath }, { name: 'secrets', path: config.secretsDbPath }], dir: config.backupDir, key: randomBytes(32), secrets, onRun: (r) => alerts.backupRun(r) });
  auth = createAuth({ secrets, config });
  const routes = createRoutes({ config, secrets, auth, oauth, gmail, mail, watcher, mcp: createMcpHandler({ mail }), telegram, alerts, backups });
  app = createApp(store, { samples: createSampleStore(path.join(dir, 'samples')), security: { auth, routes } });
  await new Promise<void>((resolve) => app.listen(port, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${port}`;

  adminKey = key({ name: 'admin', scopes: ['admin'], accounts: ['*'] });
  const login = await call('POST', '/api/admin/login', { body: { key: adminKey } });
  expect(login.status).toBe(200);
  cookie = login.headers.get('set-cookie')!.split(';')[0]!;
});

afterAll(async () => {
  app.closeAllConnections?.();
  await new Promise<void>((resolve) => app.close(() => resolve()));
  store.close();
  secrets.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('request guard', () => {
  it('refuses other web pages but allows the extension and plain clients', async () => {
    expect((await call('GET', '/health', { origin: 'https://evil.example' })).status).toBe(403);
    const ext = await call('GET', '/health', { origin: 'chrome-extension://abcdef' });
    expect(ext.status).toBe(200);
    expect(ext.headers.get('access-control-allow-origin')).toBe('chrome-extension://abcdef');
  });

  it('needs a jobs key for job data, read and write separately', async () => {
    const reader = key({ name: 'jobs-reader', scopes: ['jobs:read'] });
    const writer = key({ name: 'extension', scopes: ['jobs:read', 'jobs:write'] });
    const mailOnly = key({ name: 'mail-only', scopes: ['mail:read'] });
    const post = { id: 'p1', text: 'hiring' };

    const none = await call('GET', '/api/posts');
    expect(none.status).toBe(401);
    expect(none.body.error).toMatch(/npm run keys -- create extension --scopes jobs:read,jobs:write/);
    expect((await call('GET', '/api/posts', { key: 'jh_nope' })).status).toBe(401);
    expect((await call('GET', '/api/posts', { key: mailOnly })).status).toBe(403);
    expect((await call('GET', '/api/posts', { key: reader })).status).toBe(200);
    expect((await call('PUT', '/api/posts/p1', { key: reader, body: post })).body.error).toMatch(/jobs:write/);
    expect((await call('PUT', '/api/posts/p1', { key: writer, body: post })).status).toBe(200);
    expect((await call('GET', '/api/posts/p1', { key: adminKey })).body).toEqual(post); // admin has every scope
    expect((await call('GET', '/api/posts', { cookie })).status).toBe(200); // dashboard session, same origin
    expect((await call('DELETE', '/api/posts/p1', { key: writer })).status).toBe(204);
    // An unknown collection still says so before asking for a key (stale-server message in the extension).
    expect((await call('GET', '/api/nope')).status).toBe(404);
  });

  it('/health stays open but shows data only to a jobs key', async () => {
    const open = await call('GET', '/health');
    expect(open.status).toBe(200);
    expect(open.body).toMatchObject({ ok: true, keyRequired: true, key: 'missing' });
    expect(open.body.db).toBeUndefined();
    expect(open.body.counts).toBeUndefined();
    expect((await call('GET', '/health', { key: 'jh_nope' })).body.key).toBe('unknown');
    expect((await call('GET', '/health', { key: key({ name: 'm2', scopes: ['mail:read'] }) })).body.key).toBe('no-jobs-scope');
    expect((await call('GET', '/health', { key: key({ name: 'r2', scopes: ['jobs:read'] }) })).body.key).toBe('read-only');
    const full = await call('GET', '/health', { key: key({ name: 'w2', scopes: ['jobs:read', 'jobs:write'] }) });
    expect(full.body).toMatchObject({ ok: true, key: 'ok', counts: expect.any(Object), db: expect.any(String) });
  });

  it('the extension client sends the key and explains a missing or weak one', async () => {
    const writer = key({ name: 'ext2', scopes: ['jobs:read', 'jobs:write'] });
    const reader = key({ name: 'ext-ro', scopes: ['jobs:read'] });
    await expect(checkServer(base)).rejects.toThrow(/needs an API key.*Settings > Storage/);
    await expect(checkServer(base, 'jh_nope')).rejects.toThrow(/missing or unknown/);
    await expect(checkServer(base, reader)).rejects.toThrow(/read-only/);
    await expect(checkServer(base, key({ name: 'ext-mail', scopes: ['mail:read'] }))).rejects.toThrow(/no jobs:read/);
    expect((await checkServer(base, writer)).key).toBe('ok');

    await expect(new ApiRepository(base, 'posts').list()).rejects.toThrow(/needs an API key/);
    await expect(new ApiRepository(base, 'posts', async () => reader).put({ id: 'x' })).rejects.toThrow(/cannot do this.*jobs:write/);
    const repo = new ApiRepository<{ id: string; n: number }>(base, 'posts', async () => writer);
    await repo.put({ id: 'ext-1', n: 1 });
    expect(await repo.get('ext-1')).toEqual({ id: 'ext-1', n: 1 });
    await repo.remove('ext-1');
  });

  it('page samples need jobs:read to read and jobs:write to save', async () => {
    const writer = key({ name: 'sample-writer', scopes: ['jobs:read', 'jobs:write'] });
    const mailOnly = key({ name: 'sample-mail', scopes: ['mail:read'] });
    const saved = await call('POST', '/samples', { key: writer, body: { meta: { url: 'https://www.linkedin.com/feed/' }, html: '<p>mine</p>' } });
    expect(saved.status).toBe(201);
    expect((await call('POST', '/samples', { body: { meta: {}, html: '<p>x</p>' } })).status).toBe(401);

    // No key: JSON routes say 401, a browser tab gets a page that links to the dashboard login.
    expect((await call('GET', '/samples.json')).status).toBe(401);
    expect((await call('GET', `/samples/${saved.body.id}.json`)).status).toBe(401);
    const page = await call('GET', `/samples/${saved.body.id}.html`);
    expect(page.status).toBe(401);
    expect(page.body).toMatch(/href="\/app"/);
    expect(page.body).not.toMatch(/mine/);
    const index = await call('GET', '/samples');
    expect(index.status).toBe(401);
    expect(index.body).not.toMatch(/linkedin/);
    expect((await call('GET', '/samples', { key: mailOnly })).status).toBe(403);

    // A jobs key or the dashboard login reads them; never cached by a proxy.
    const ok = await call('GET', `/samples/${saved.body.id}.html`, { cookie });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatch(/mine/);
    expect(ok.headers.get('cache-control')).toBe('private, no-store');
    expect((await call('GET', '/samples.json', { key: writer })).body).toHaveLength(1);
    expect((await call('DELETE', `/samples/${saved.body.id}`, { key: writer })).status).toBe(204);
  });

  it('bad JSON in job data is a 400, not a 500', async () => {
    const writer = key({ name: 'bad-json', scopes: ['jobs:read', 'jobs:write'] });
    const res = await fetch(`${base}/api/posts/bulk`, { method: 'POST', headers: { authorization: `Bearer ${writer}`, 'content-type': 'application/json' }, body: '{nope' });
    expect(res.status).toBe(400);
  });

  it('needs a key for mail and admin for the dashboard API', async () => {
    expect((await call('GET', '/api/mail/accounts')).status).toBe(401);
    expect((await call('GET', '/api/mail/accounts', { key: 'jh_nope' })).status).toBe(401);
    const reader = key({ name: 'reader', scopes: ['mail:read'] });
    expect((await call('GET', '/api/admin/overview', { key: reader })).status).toBe(403);
    expect((await call('GET', '/api/admin/overview', { cookie })).status).toBe(200);
    expect((await call('POST', '/api/admin/login', { body: { key: reader } })).status).toBe(403);
  });

  it('serves the dashboard with a CSP', async () => {
    const res = await call('GET', '/app');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-security-policy')).toContain("default-src 'self'");
  });
});

describe('connecting several Gmail accounts', () => {
  it('connects two accounts, lists them without tokens', async () => {
    expect(await connect(ALICE)).toContain('/app?connected=alice%40example.com');
    expect(await connect(BOB)).toContain('connected=bob%40example.org');
    const overview = await call('GET', '/api/admin/overview', { cookie });
    expect(overview.body.accounts.map((a: any) => a.email).sort()).toEqual([ALICE, BOB]);
    expect(JSON.stringify(overview.body)).not.toContain('rt-');
    expect(secrets.accounts.get(ALICE)!.refreshToken).toMatch(/^v1\./); // sealed at rest
  });

  it('rejects a replayed or unknown sign-in state', async () => {
    const cb = await call('GET', '/auth/google/callback?code=code-eve@example.com&state=forged');
    expect(cb.headers.get('location')).toContain('/app?error=');
    expect(secrets.accounts.get('eve@example.com')).toBeFalsy();
  });

  it('marks an account needs_reauth when Google revokes it, and reconnect fixes it', async () => {
    google.revokedRefresh.add(`rt-${BOB}`);
    const check = await call('POST', `/api/admin/accounts/${encodeURIComponent(BOB)}/check`, { cookie });
    expect(check.body.ok).toBe(false);
    expect(secrets.accounts.get(BOB)!.status).toBe('needs_reauth');
    const reader = key({ name: 'bob-reader', scopes: ['mail:read'] });
    expect((await call('GET', `/api/mail/messages?account=${BOB}`, { key: reader })).status).toBe(409);

    google.revokedRefresh.delete(`rt-${BOB}`);
    await connect(BOB); // Reconnect button = same flow with login_hint
    expect(secrets.accounts.get(BOB)!.status).toBe('connected');
    expect((await call('POST', `/api/admin/accounts/${encodeURIComponent(BOB)}/check`, { cookie })).body.ok).toBe(true);
  });

  it('disconnect revokes at Google and forgets the account', async () => {
    await connect('carol@example.com');
    const r = await call('POST', `/api/admin/accounts/${encodeURIComponent('carol@example.com')}/disconnect`, { cookie });
    expect(r.body).toEqual({ revoked: true });
    expect(google.revokeCalls).toContain('rt-carol@example.com');
    expect(secrets.accounts.get('carol@example.com')).toBeFalsy();
  });
});

describe('reading and writing mail', () => {
  it('searches and reads only the accounts a key may use', async () => {
    google.deliver(ALICE, { from: 'Recruiter <hr@acme.example>', subject: 'Interview invite', body: 'Can you talk Tuesday?' });
    const aliceOnly = key({ name: 'alice-bot', scopes: ['mail:read'], accounts: [ALICE] });
    const list = await call('GET', `/api/mail/messages?account=${ALICE}&q=interview`, { key: aliceOnly });
    expect(list.status).toBe(200);
    expect(list.body.messages[0].subject).toBe('Interview invite');
    const msg = await call('GET', `/api/mail/messages/${list.body.messages[0].id}?account=${ALICE}`, { key: aliceOnly });
    expect(msg.body.text).toBe('Can you talk Tuesday?');
    expect((await call('GET', `/api/mail/messages?account=${BOB}`, { key: aliceOnly })).status).toBe(403);
    // only one usable account -> account may be omitted
    expect((await call('GET', '/api/mail/messages?q=interview', { key: aliceOnly })).status).toBe(200);
    expect((await call('GET', '/api/mail/accounts', { key: aliceOnly })).body.map((a: any) => a.email)).toEqual([ALICE]);
  });

  it('replies in the thread: draft by default, send with mail:send', async () => {
    const id = google.deliver(ALICE, { from: 'Recruiter <hr@acme.example>', subject: 'Next steps', cc: 'team@acme.example' });
    const drafter = key({ name: 'drafter', scopes: ['mail:read', 'mail:draft'] });
    const draft = await call('POST', `/api/mail/messages/${id}/reply`, { key: drafter, body: { account: ALICE, text: 'Thanks!', replyAll: true } });
    expect(draft.status).toBe(200);
    expect(draft.body.sent).toBe(false);
    const raw = google.mailbox(ALICE).drafts.get(draft.body.draftId)!.raw;
    expect(rawHeader(raw, 'To')).toBe('"Recruiter" <hr@acme.example>');
    expect(rawHeader(raw, 'Cc')).toBe('team@acme.example');
    expect(rawHeader(raw, 'Subject')).toBe('Re: Next steps');
    expect(rawHeader(raw, 'In-Reply-To')).toBe(`<${id}@mail.example.com>`);

    expect((await call('POST', `/api/mail/messages/${id}/reply`, { key: drafter, body: { account: ALICE, text: 'x', send: true } })).status).toBe(403);
    const sender = key({ name: 'sender', scopes: ['mail:read', 'mail:send', 'mail:draft'] });
    const sent = await call('POST', `/api/mail/messages/${id}/reply`, { key: sender, body: { account: ALICE, text: 'Sent now', send: true } });
    expect(sent.body.sent).toBe(true);
    expect(google.mailbox(ALICE).sent.at(-1)!.threadId).toBe(`t${id}`);
    // labelled AI/sender
    expect(google.mailbox(ALICE).labels.some((l) => l.name === 'AI/sender')).toBe(true);
  });

  it('quotes the HTML of the mail it answers (drafts and sends), and only once', async () => {
    const html = (raw: string) => {
      const m = /Content-Type: text\/html; charset="UTF-8"\r\nContent-Transfer-Encoding: base64\r\n\r\n([A-Za-z0-9+/=\r\n]+)/.exec(Buffer.from(raw, 'base64url').toString('utf8'));
      return Buffer.from(m![1]!.replace(/\r\n/g, ''), 'base64').toString('utf8');
    };
    const id = google.deliver(ALICE, { from: NESTED_REPLY_FROM, subject: 'Re: Job Hunt MCP reply test', body: NESTED_REPLY_TEXT, html: NESTED_REPLY_HTML, threadId: 'tnested' });
    const k = key({ name: 'quoter', scopes: ['mail:read', 'mail:send', 'mail:draft'] });

    const draft = await call('POST', `/api/mail/messages/${id}/reply`, { key: k, body: { account: ALICE, text: 'Draft answer' } });
    const draftRaw = google.mailbox(ALICE).drafts.get(draft.body.draftId)!;
    const sent = await call('POST', `/api/mail/messages/${id}/reply`, { key: k, body: { account: ALICE, text: 'Sent answer', send: true } });
    expect(sent.body).toMatchObject({ sent: true, threadId: 'tnested', to: [NESTED_REPLY_FROM] });
    const sentRaw = google.mailbox(ALICE).sent.at(-1)!;
    for (const [raw, mine] of [[draftRaw, 'Draft answer'], [sentRaw, 'Sent answer']] as const) {
      expect(raw.threadId).toBe('tnested');
      expect(rawHeader(raw.raw, 'In-Reply-To')).toBe(`<${id}@mail.example.com>`);
      expect(rawHeader(raw.raw, 'References')).toBe(`<${id}@mail.example.com>`);
      const h = html(raw.raw);
      expect(h.startsWith(`<div dir="ltr"><div>${mine}</div></div><br><div class="gmail_quote gmail_quote_container">`)).toBe(true);
      expect(h.match(/<blockquote /g)).toHaveLength(4);
      expect(h.match(/<\/blockquote>/g)).toHaveLength(4);
      expect(h.match(/gmail_quote_container/g)).toHaveLength(2); // ours + the parent's own, not a second copy of ours
      expect(h).not.toMatch(/<div>&gt;/);
      expect(h).toContain('Asha Rao &lt;<a href="mailto:asha@example.org">asha@example.org</a>&gt; wrote:<br>');
    }

    const bare = await call('POST', `/api/mail/messages/${id}/reply`, { key: k, body: { account: ALICE, text: 'No quote — exact', quote: false, exact: true } });
    expect(html(google.mailbox(ALICE).drafts.get(bare.body.draftId)!.raw)).toBe('<div dir="ltr"><div>No quote — exact</div></div>');

    // An agent reading the mail still gets text only, never the raw HTML.
    const read = await call('GET', `/api/mail/messages/${id}?account=${ALICE}`, { key: k });
    expect(read.body.text).toContain('New reply');
    expect(read.body.html).toBeUndefined();
  });

  it('sends From "Name <address>" with the name from the account\'s own Gmail-sent mail, and names our bare-address mail in the quote', async () => {
    const k = key({ name: 'named', scopes: ['mail:read', 'mail:send', 'mail:draft'] });
    // A mail the user sent from Gmail itself carries the profile name.
    google.deliver(BOB, { from: `Bob Example <${BOB}>`, to: 'bob@acme.example', subject: 'Earlier', labelIds: ['SENT'] });
    // An older mail of ours that went out as a bare address.
    const ours = google.deliver(BOB, { from: BOB, to: 'Bob <bob@acme.example>', subject: 'Hello', body: 'First mail', labelIds: ['SENT'], threadId: 'tnamed' });
    const sent = await call('POST', '/api/mail/send', { key: k, body: { account: BOB, to: 'bob@acme.example', subject: 'Hi', text: 'Hello Bob' } });
    expect(sent.status).toBe(200);
    expect(rawHeader(google.mailbox(BOB).sent.at(-1)!.raw, 'From')).toBe(`"Bob Example" <${BOB}>`);

    const reply = await call('POST', `/api/mail/messages/${ours}/reply`, { key: k, body: { account: BOB, text: 'Following up', send: true } });
    expect(reply.body.to).toEqual(['Bob <bob@acme.example>']);
    const raw = Buffer.from(google.mailbox(BOB).sent.at(-1)!.raw, 'base64url').toString('utf8');
    expect(rawHeader(google.mailbox(BOB).sent.at(-1)!.raw, 'From')).toBe(`"Bob Example" <${BOB}>`);
    const text = Buffer.from(/Content-Type: text\/plain; charset="UTF-8"\r\nContent-Transfer-Encoding: base64\r\n\r\n([A-Za-z0-9+/=\r\n]+)/.exec(raw)![1]!.replace(/\r\n/g, ''), 'base64').toString('utf8');
    expect(text).toMatch(/ Bob Example <bob@example\.org> wrote:\n> First mail/);
  });

  it('enforces the daily cap, recipient rules and the pause switch', async () => {
    const capped = key({ name: 'capped', scopes: ['mail:send'], sendDailyCap: 1, recipientRules: { allow: ['@acme.example'], block: [] } });
    const mail = { account: ALICE, to: 'hr@acme.example', subject: 'Hi', text: 'Hello' };
    expect((await call('POST', '/api/mail/send', { key: capped, body: mail })).status).toBe(200);
    expect((await call('POST', '/api/mail/send', { key: capped, body: mail })).status).toBe(429);
    const ruled = key({ name: 'ruled', scopes: ['mail:send'], recipientRules: { allow: ['@acme.example'], block: [] } });
    expect((await call('POST', '/api/mail/send', { key: ruled, body: { ...mail, to: 'someone@other.example' } })).status).toBe(403);
    await call('PATCH', '/api/admin/settings', { cookie, body: { sendPaused: true } });
    expect((await call('POST', '/api/mail/send', { key: ruled, body: mail })).status).toBe(403);
    await call('PATCH', '/api/admin/settings', { cookie, body: { sendPaused: false } });
    const audit = secrets.audit.list({ action: 'send' });
    expect(audit.some((r: any) => r.ok === false && r.key_name === 'capped')).toBe(true);
  });

  it('attaches files only from the attachments folder', async () => {
    const drafter = key({ name: 'attacher', scopes: ['mail:draft'] });
    const ok = await call('POST', '/api/mail/drafts', { key: drafter, body: { account: ALICE, to: 'hr@acme.example', subject: 'CV', text: 'attached', attachments: ['resume.pdf'] } });
    expect(ok.status).toBe(201);
    expect(Buffer.from(google.mailbox(ALICE).drafts.get(ok.body.draftId)!.raw, 'base64url').toString()).toContain('filename="resume.pdf"');
    const escape = await call('POST', '/api/mail/drafts', { key: drafter, body: { account: ALICE, to: 'hr@acme.example', subject: 'x', attachments: ['../outside.txt'] } });
    expect(escape.status).toBe(403);
  });

  it('stores an uploaded resume once per name + content, with details, and attaches it by id', async () => {
    const drafter = key({ name: 'uploader', scopes: ['mail:draft', 'mail:read'] });
    const reader = key({ name: 'upload-reader', scopes: ['mail:read'] });
    const pdf = Buffer.from('%PDF-1.7\n1 0 obj << /Type /Page >> endobj\n/Title (Brijesh Resume)\nunique resume content for upload test\n%%EOF');
    const upload = (k: string, name: string, data: Buffer, details?: object) => {
      const qs = new URLSearchParams({ name, ...(details ? { details: JSON.stringify(details) } : {}) });
      return fetch(`${base}/api/mail/attachments?${qs}`, { method: 'POST', headers: { authorization: `Bearer ${k}` }, body: new Uint8Array(data) }).then(async (r) => ({ status: r.status, body: await r.json() }));
    };

    const first = await upload(drafter, 'Brijesh Resume.pdf', pdf, { label: 'MERN', skills: ['react', 'node.js'], source: '01_Active_Resumes/x.pdf' });
    expect(first.status).toBe(201);
    expect(first.body).toMatchObject({ name: 'Brijesh Resume.pdf', size: pdf.length, existed: false, pages: 1, title: 'Brijesh Resume', uploadedBy: 'uploader', contentType: 'application/pdf' });
    expect(first.body.details).toEqual({ label: 'MERN', skills: ['react', 'node.js'], source: '01_Active_Resumes/x.pdf' });
    expect(first.body.id).toMatch(/^att_[0-9a-f]{16}$/);
    expect(first.body.sha256).toMatch(/^[0-9a-f]{64}$/);

    // Same name + bytes: no new file, same id; new details are merged in.
    const again = await upload(drafter, 'Brijesh Resume.pdf', pdf, { note: 'best for startups' });
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ id: first.body.id, existed: true });
    expect(again.body.details).toMatchObject({ label: 'MERN', note: 'best for startups' });
    // Same bytes, another name: another attachment (the name is what the recruiter sees).
    const renamed = await upload(drafter, 'renamed.pdf', pdf);
    expect(renamed.status).toBe(201);
    expect(renamed.body.id).not.toBe(first.body.id);
    expect(renamed.body.sha256).toBe(first.body.sha256);

    expect((await upload(reader, 'x.pdf', pdf)).status).toBe(403); // upload needs mail:draft
    expect((await upload(drafter, 'x.exe', pdf)).status).toBe(400);
    expect((await upload(drafter, 'fake.pdf', Buffer.from('not a pdf'))).status).toBe(400);
    expect((await upload(drafter, 'x.pdf', pdf, { skills: 'x'.repeat(70) })).status).toBe(400);
    expect((await upload(drafter, '../../escape.pdf', Buffer.from('%PDF-1.4 other'))).body.name).toBe('escape.pdf');

    const list = await call('GET', '/api/mail/attachments', { key: reader });
    expect(list.body.find((a: any) => a.id === first.body.id)).toMatchObject({ details: { label: 'MERN' }, usage: { timesSent: 0 } });

    const draft = await call('POST', '/api/mail/drafts', { key: drafter, body: { account: ALICE, to: 'hr@acme.example', subject: 'CV', text: 'attached', attachments: [first.body.id] } });
    expect(draft.status).toBe(201);
    const raw = Buffer.from(google.mailbox(ALICE).drafts.get(draft.body.draftId)!.raw, 'base64url').toString();
    expect(raw).toContain('filename="Brijesh Resume.pdf"');
    expect(raw).toContain(pdf.toString('base64').slice(0, 40));

    const missing = await call('POST', '/api/mail/drafts', { key: drafter, body: { account: ALICE, to: 'hr@acme.example', subject: 'x', attachments: ['att_0000000000000000'] } });
    expect(missing.status).toBe(404);
    expect(missing.body.error).toMatch(/upload it first/);

    // Sending it is logged with the file, and the list shows it was used.
    const sender = key({ name: 'resume-sender', scopes: ['mail:read', 'mail:send', 'mail:draft'] });
    const sent = await call('POST', '/api/mail/send', { key: sender, body: { account: ALICE, to: 'jobs@resume.example', subject: 'Backend role', text: 'CV attached', attachments: [first.body.id], log: { event: 'application', company: 'Resume Co', role: 'Backend' } } });
    expect(sent.status).toBe(200);
    const used = (await call('GET', '/api/mail/attachments', { key: reader })).body.find((a: any) => a.id === first.body.id);
    expect(used.usage).toMatchObject({ timesSent: 1, lastCompany: 'Resume Co', lastTo: 'jobs@resume.example' });
    // A key limited to another account does not see where Alice sent it.
    const bobReader = key({ name: 'upload-bob', scopes: ['mail:read'], accounts: [BOB] });
    expect((await call('GET', '/api/mail/attachments', { key: bobReader })).body.find((a: any) => a.id === first.body.id).usage).toEqual({ timesSent: 0 });
  });

  it('keeps one job-search log: sends are logged automatically, replies inherit the company, manual rows and imports', async () => {
    const sender = key({ name: 'log-sender', scopes: ['mail:read', 'mail:send', 'mail:draft'] });
    const reader = key({ name: 'log-reader', scopes: ['mail:read'] });
    const bobOnly = key({ name: 'log-bob', scopes: ['mail:read'], accounts: [BOB] });

    // A send with log details in the same call.
    const sent = await call('POST', '/api/mail/send', { key: sender, body: { account: ALICE, to: 'Priya <priya@logco.example>', subject: 'Frontend role', text: 'Hi', log: { event: 'application', company: 'LogCo', role: 'Frontend', leadId: 'L-7' } } });
    expect(sent.status).toBe(200);
    let rows = (await call('GET', '/api/mail/log?company=logco', { key: reader })).body;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ event: 'application', company: 'LogCo', role: 'Frontend', account: ALICE, recipients: ['priya@logco.example'], subject: 'Frontend role', messageId: sent.body.messageId, threadId: sent.body.threadId, origin: 'server', keyName: 'log-sender', extra: { leadId: 'L-7' } });

    // A send without details is logged too (event "mail"); a bad log object is a 400 before sending.
    const before = google.mailbox(ALICE).sent.length;
    expect((await call('POST', '/api/mail/send', { key: sender, body: { account: ALICE, to: 'x@logco.example', subject: 's', text: 't', log: 'nope' } })).status).toBe(400);
    expect(google.mailbox(ALICE).sent.length).toBe(before);
    await call('POST', '/api/mail/send', { key: sender, body: { account: ALICE, to: 'plain@other.example', subject: 'Plain', text: 'Hi' } });
    const plain = (await call('GET', '/api/mail/log?to=plain@other', { key: reader })).body[0];
    expect(plain.event).toBe('mail');
    expect(plain.company).toBeUndefined();

    // Their answer, then our reply: the reply is logged as "reply" with LogCo from the thread.
    const answer = google.deliver(ALICE, { from: 'Priya <priya@logco.example>', subject: 'Re: Frontend role', threadId: sent.body.threadId });
    const reply = await call('POST', `/api/mail/messages/${answer}/reply`, { key: sender, body: { account: ALICE, text: 'Thanks', send: true } });
    expect(reply.body.sent).toBe(true);
    rows = (await call('GET', `/api/mail/log?threadId=${sent.body.threadId}`, { key: reader })).body;
    expect(rows.map((r: any) => r.event)).toContain('reply');
    expect(rows.find((r: any) => r.event === 'reply')).toMatchObject({ company: 'LogCo', role: 'Frontend' });

    // The watcher logs mail that arrives in a logged thread as recruiter_reply.
    await mailForWatcher.logIncoming(ALICE, [{ id: answer, threadId: sent.body.threadId, labelIds: ['INBOX'] }, { id: 'zzz', threadId: 'not-logged', labelIds: ['INBOX'] }]);
    rows = (await call('GET', `/api/mail/log?event=recruiter_reply`, { key: reader })).body;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ company: 'LogCo', recipients: ['priya@logco.example'], messageId: answer });

    // By hand: needs mail:draft and an event.
    expect((await call('POST', '/api/mail/log', { key: reader, body: { event: 'call' } })).status).toBe(403);
    expect((await call('POST', '/api/mail/log', { key: sender, body: { company: 'X' } })).status).toBe(400);
    const manual = await call('POST', '/api/mail/log', { key: sender, body: { event: 'Interview', company: 'LogCo', at: '2026-12-20T10:00:00+05:30', note: 'round 1' } });
    expect(manual.status).toBe(201);
    expect((await call('GET', '/api/mail/log?event=interview', { key: reader })).body[0]).toMatchObject({ company: 'LogCo', at: '2026-12-20T04:30:00.000Z', origin: 'manual', extra: { note: 'round 1' } });

    // Import: rows from the resume library's JSONL; a second run adds nothing.
    const old = [
      { company: 'Kloudrac', event: 'application', status: 'gmail_sent_verified', sent_ist: '2026-10-16T19:23:52.000+05:30', account: ALICE, to: 'hgoel@kloudrac.example', cc: 'k@kloudrac.example', subject: 'Application', message_id: 'old1', thread_id: 'oldt1', attachments: [{ name: 'Kloudrac.pdf', bytes: 46903 }], follow_up: 'completed' },
      { company: 'NoIds', event: 'recruiter_inquiry', note: 'called' },
    ];
    expect((await call('POST', '/api/mail/log/import', { key: sender, body: { rows: old } })).body).toMatchObject({ added: 2, skipped: 0, problems: [] });
    expect((await call('POST', '/api/mail/log/import', { key: sender, body: { rows: old } })).body).toMatchObject({ added: 0, skipped: 2 });
    const k = (await call('GET', '/api/mail/log?q=kloudrac', { key: reader })).body[0];
    expect(k).toMatchObject({ at: '2026-10-16T13:53:52.000Z', recipients: ['hgoel@kloudrac.example', 'k@kloudrac.example'], attachments: [{ name: 'Kloudrac.pdf', size: 46903 }], origin: 'import', extra: { follow_up: 'completed' } });
    expect((await call('GET', '/api/mail/log?q=noids', { key: reader })).body[0].extra).toMatchObject({ time_unknown: true, note: 'called' });

    // A key limited to Bob sees no Alice rows (only rows without an account).
    expect((await call('GET', '/api/mail/log?company=logco', { key: bobOnly })).body.filter((r: any) => r.account === ALICE)).toHaveLength(0);
  });

  it('organizes: mark read and archive', async () => {
    const org = key({ name: 'organizer', scopes: ['mail:organize'] });
    const r = await call('POST', '/api/mail/modify', { key: org, body: { account: ALICE, ids: ['m100'], markRead: true, archive: true, addLabels: ['Job/Applied'] } });
    expect(r.status).toBe(200);
    expect(r.body.removed.sort()).toEqual(['INBOX', 'UNREAD']);
    expect(google.mailbox(ALICE).labels.map((l) => l.name)).toContain('Job/Applied');
  });

  it('rule matching', () => {
    expect(matchesRule('a@jobs.acme.example', '@acme.example')).toBe(true);
    expect(matchesRule('a@notacme.example', 'acme.example')).toBe(false);
    expect(matchesRule('a@x.example', 'a@x.example')).toBe(true);
    expect(() => checkRecipients(['bad@x.example'], { allow: [], block: ['x.example'] })).toThrow(/blocked/);
  });
});

describe('new-mail notifications', () => {
  it('reports matching new mail once, signs the webhook, streams to readers', async () => {
    const created = await call('POST', '/api/admin/watches', { cookie, body: { name: 'Interviews', query: 'interview', accounts: [ALICE], webhookUrl: 'https://hooks.test/jobs' } });
    expect(created.status).toBe(201);
    const secret = created.body.webhookSecret;
    expect(secret).toBeTruthy();
    expect((await call('GET', '/api/admin/watches', { cookie })).body[0].webhookSecret).toBeUndefined();

    // Catch up: "Interview invite" arrived after Alice connected, so it is new mail and matches too.
    expect((await watcher.checkAll()).events).toBe(1);
    google.deliver(ALICE, { from: 'Talent <talent@acme.example>', subject: 'Interview scheduled' });
    google.deliver(ALICE, { from: 'News <news@shop.example>', subject: 'Big sale' });
    google.deliver(BOB, { from: 'Talent <talent@acme.example>', subject: 'Interview for Bob' });
    const run = await watcher.checkAll();
    expect(run.events).toBe(1);
    expect((await watcher.checkAll()).events).toBe(0); // no duplicates

    const hook = google.webhooks.at(-1)!;
    expect(hook.headers['x-jobhunt-signature']).toBe(`sha256=${createHmac('sha256', secret).update(hook.body).digest('hex')}`);
    const payload = JSON.parse(hook.body);
    expect(payload.event.subject).toBe('Interview scheduled');
    expect(payload.text).toContain('Interview scheduled');

    const reader = key({ name: 'event-reader', scopes: ['mail:read'], accounts: [ALICE] });
    const events = await call('GET', '/api/mail/events?after=0', { key: reader });
    expect(events.body.map((e: any) => e.subject)).toEqual(['Interview invite', 'Interview scheduled']);
    expect(events.body[0].delivery).toBe('ok');
    const bobOnly = key({ name: 'bob-events', scopes: ['mail:read'], accounts: [BOB] });
    expect((await call('GET', '/api/mail/events?after=0', { key: bobOnly })).body).toEqual([]);
  });

  it('streams events as Server-Sent Events', async () => {
    const reader = key({ name: 'streamer', scopes: ['mail:read'] });
    const ctrl = new AbortController();
    const res = await fetch(`${base}/api/mail/events/stream?after=0`, { headers: { authorization: `Bearer ${reader}` }, signal: ctrl.signal });
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const reader2 = res.body!.getReader();
    const { value } = await reader2.read();
    expect(new TextDecoder().decode(value)).toContain('Interview scheduled');
    ctrl.abort();
  });

  it('restarts from now when Gmail no longer has the history position', async () => {
    google.mailbox(ALICE).minHistoryId = Number.MAX_SAFE_INTEGER;
    const run = await watcher.checkAll();
    expect(run.errors).toEqual({});
    google.mailbox(ALICE).minHistoryId = 1;
    expect(secrets.accounts.get(ALICE)!.historyId).toBe(String(google.mailbox(ALICE).historyId));
  });
});

describe('MCP', () => {
  const rpc = (k: string, body: unknown) =>
    fetch(`${base}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${k}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, body: await r.json() }));

  it('lists only the tools the key allows and runs them', async () => {
    const readerKey = key({ name: 'mcp-reader', scopes: ['mail:read'], accounts: [ALICE] });
    const init = await rpc(readerKey, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } });
    expect(init.status).toBe(200);
    const tools = await rpc(readerKey, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    const names = tools.body.result.tools.map((t: any) => t.name);
    expect(names).toContain('search_mail');
    expect(names).not.toContain('send_mail');
    const search = await rpc(readerKey, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'search_mail', arguments: { query: 'interview' } } });
    expect(search.body.result.isError).toBeFalsy();
    expect(search.body.result.content[0].text).toContain('Interview');
    const denied = await rpc(readerKey, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'read_message', arguments: { account: BOB, id: 'm1' } } });
    expect(denied.body.result.isError).toBe(true);
  });

  it('rejects MCP without a key', async () => {
    const r = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(r.status).toBe(401);
  });
});

describe('alerts and backups in the dashboard', () => {
  it('saves Telegram without ever returning the token, sends test alerts, validates settings', async () => {
    expect((await call('PUT', '/api/admin/telegram', { body: { botToken: BOT_TOKEN, chatId: '42' } })).status).toBe(401);
    expect((await call('PUT', '/api/admin/telegram', { cookie, body: { botToken: 'nope' } })).status).toBe(400);
    const saved = await call('PUT', '/api/admin/telegram', { cookie, body: { botToken: BOT_TOKEN, chatId: '42' } });
    expect(saved.status).toBe(200);
    expect(saved.body).toMatchObject({ configured: true, chatId: '42', botUsername: 'dash_bot' });
    const overview = await call('GET', '/api/admin/overview', { cookie });
    expect(JSON.stringify(overview.body)).not.toContain(BOT_TOKEN);
    expect(overview.body.telegram.chatId).toBe('42');

    const test = await call('POST', '/api/admin/alerts/test', { cookie });
    expect(test.body.delivery).toBe('ok');
    expect(telegramSent.at(-1)).toMatch(/test alert/);

    expect((await call('PATCH', '/api/admin/settings', { cookie, body: { backupKeep: -1 } })).status).toBe(400);
    expect((await call('PATCH', '/api/admin/settings', { cookie, body: { alertAfterFailures: 2, alertStaleHours: 12, backupKeep: 3 } })).body).toMatchObject({ alertAfterFailures: 2, alertStaleHours: 12, backupKeep: 3 });
    expect((await call('DELETE', '/api/admin/telegram', { cookie })).status).toBe(204);
    expect((await call('GET', '/api/admin/telegram', { cookie })).body.configured).toBe(false);
  });

  it('tells you on Telegram when Google revokes an account', async () => {
    await call('PUT', '/api/admin/telegram', { cookie, body: { botToken: BOT_TOKEN, chatId: '42' } });
    google.revokedRefresh.add(`rt-${BOB}`);
    // Force a token refresh: the cached access token would hide the revocation.
    await call('POST', `/api/admin/accounts/${encodeURIComponent(BOB)}/check`, { cookie });
    await watcher.checkAll();
    google.revokedRefresh.delete(`rt-${BOB}`);
    expect(telegramSent.some((t) => t.includes(`${BOB} needs reconnecting`))).toBe(true);
  });

  it('runs a backup on request and lists it', async () => {
    const r = await call('POST', '/api/admin/backups/run', { cookie });
    expect(r.status).toBe(200);
    expect(r.body.files).toHaveLength(2);
    const list = await call('GET', '/api/admin/backups', { cookie });
    expect(list.body.files.map((f: any) => f.file)).toEqual(expect.arrayContaining(r.body.files));
  });
});

describe('deploymentProblems', () => {
  const env = { JOBHUNT_SECRETS_DIR: '/tmp/x' };
  it('asks nothing of the laptop (loopback HOST)', () => {
    expect(deploymentProblems(loadConfig(env), env)).toEqual([]);
  });
  it('on a box needs an outside master key, exact extension origins and https', () => {
    const box = { ...env, HOST: '0.0.0.0' };
    expect(deploymentProblems(loadConfig(box), box)).toHaveLength(3);
    const wild = { ...box, JOBHUNT_EXTENSION_ORIGINS: 'chrome-extension://*' };
    expect(deploymentProblems(loadConfig(wild), wild).join(' ')).toMatch(/JOBHUNT_EXTENSION_ORIGINS/);
    const good = { ...box, JOBHUNT_MASTER_KEY: randomBytes(32).toString('base64'), JOBHUNT_EXTENSION_ORIGINS: 'chrome-extension://abcdef', PUBLIC_URL: 'https://jobs.example.com' };
    expect(deploymentProblems(loadConfig(good), good)).toEqual([]);
  });
});
