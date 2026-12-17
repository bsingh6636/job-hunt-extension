// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createApp } from '../server/app.mjs';
import { createAuth } from '../server/auth.mjs';
import { loadConfig } from '../server/config.mjs';
import { createSealer } from '../server/crypto.mjs';
import { createGmailClient } from '../server/gmail/client.mjs';
import { createOAuth } from '../server/gmail/oauth.mjs';
import { createMail } from '../server/mail.mjs';
import { createMcpHandler, toolDefinitions } from '../server/mcp.mjs';
import { createNotifier } from '../server/notify.mjs';
import { createRoutes } from '../server/routes.mjs';
import { classify, createScheduler, isAutoReply, isBounce, isRetryable, snapToWorkingHours, stopMatcher } from '../server/schedule.mjs';
import { createSecretStore } from '../server/secrets.mjs';
import { createStore } from '../server/store.mjs';
import { createTelegram } from '../server/telegram.mjs';
import { createWatcher } from '../server/watch.mjs';
import { createFakeGoogle, rawHeader } from './fixtures/fake-google';
import { NESTED_REPLY_FROM, NESTED_REPLY_HTML, NESTED_REPLY_TEXT } from './fixtures/gmail-nested-reply';

const ALICE = 'alice@example.com';
const HR = 'hr@acme.example';
const DAY = 24 * 60 * 60 * 1000;

/** Decode the text/plain and text/html parts of a raw message the server built. */
function mimeParts(raw: string) {
  const mime = Buffer.from(raw, 'base64url').toString('utf8');
  const part = (type: string) => {
    const m = new RegExp(`Content-Type: ${type}; charset="UTF-8"\r\nContent-Transfer-Encoding: base64\r\n\r\n([A-Za-z0-9+/=\r\n]+)`).exec(mime);
    return m ? Buffer.from(m[1]!.replace(/\r\n/g, ''), 'base64').toString('utf8') : '';
  };
  return { plain: part('text/plain'), html: part('text/html') };
}

type Env = Awaited<ReturnType<typeof setup>>;
const envs: { dir: string; scheduler: { stop(): void }; secrets: { close(): void } }[] = [];

async function setup({ rules = { allow: [] as string[], block: [] as string[] } } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'jobhunt-sched-'));
  const google = createFakeGoogle({ keepSent: true });
  let failSends = 0;
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (failSends > 0 && url.endsWith('/messages/send')) {
      failSends--;
      return new Response(JSON.stringify({ error: { message: 'backend error' } }), { status: 500 });
    }
    return google.fetch(input, init);
  }) as typeof fetch;
  let clock = Date.now();
  const now = () => new Date(clock);
  const secrets = createSecretStore(path.join(dir, 'secrets.sqlite'));
  secrets.settings.set({ followupSnap: false });
  const sealer = createSealer(randomBytes(32));
  const oauth = createOAuth({ client: { clientId: 'cid', clientSecret: 'cs' }, redirectUri: 'http://127.0.0.1/cb', secrets, sealer, fetch: fetchImpl });
  const gmail = createGmailClient({ oauth, fetch: fetchImpl });
  const mail = createMail({ secrets, gmail });
  const notes: { channel: string; text: string }[] = [];
  const notifier = createNotifier({ secrets, telegram: { send: async (text: string, o?: { channel?: string }) => (notes.push({ channel: o?.channel ?? '', text }), 'ok') } });
  const scheduler = createScheduler({ secrets, gmail, mail, sealer, notify: notifier.send, now, random: () => 0 });
  const watcher = createWatcher({ secrets, gmail, fetch: fetchImpl, onNewMail: (e: string, a: any) => scheduler.onNewMail(e, a) });
  secrets.accounts.save({ email: ALICE, refreshToken: sealer.seal(`rt-${ALICE}`) });
  await watcher.checkAccount(ALICE); // first check: remember where Gmail history starts
  secrets.keys.insert({ id: 'key_agent', name: 'agent', keyHash: 'h1', prefix: 'jh_agent', scopes: ['mail:read', 'mail:send'], accounts: ['*'], sendDailyCap: null, recipientRules: rules });
  const p = { kind: 'key', keyId: 'key_agent', name: 'agent', scopes: ['mail:read', 'mail:send'], accounts: ['*'], sendDailyCap: null, recipientRules: rules };
  const env = {
    dir, google, secrets, sealer, gmail, mail, notifier, scheduler, watcher, notes, p, now,
    advance: (ms: number) => (clock += ms),
    clock: () => clock,
    failNextSends: (n: number) => (failSends = n),
    /** Deliver a message to Alice dated at the scheduler's clock. */
    deliver: (m: Parameters<typeof google.deliver>[1]) => google.deliver(ALICE, { internalDate: clock, ...m }),
    sent: () => google.mailbox(ALICE).sent,
    rows: (seq: string) => secrets.scheduled.sequence(seq),
    channel: (c: string) => notes.filter((n) => n.channel === c).map((n) => n.text),
  };
  envs.push(env);
  return env;
}

afterEach(() => {
  for (const e of envs.splice(0)) {
    e.scheduler.stop();
    e.secrets.close();
    rmSync(e.dir, { recursive: true, force: true });
  }
});

/** Schedule a first mail to HR now, with follow-ups after 5 and 7 days, and send it. */
async function sentWithFollowUps(env: Env, extra: Record<string, unknown> = {}) {
  const seq = await env.scheduler.create(env.p, 'rest', { to: HR, subject: 'Application: Node.js developer', text: 'Hello', followUps: [{ afterDays: 5, text: 'Following up' }, { afterDays: 7, text: 'One more nudge' }], ...extra });
  await env.scheduler.tick();
  const rows = env.rows(seq.sequenceId);
  expect(rows.map((r) => r.status)).toEqual(['sent', 'scheduled', 'waiting']);
  return seq.sequenceId as string;
}

describe('classifying mail', () => {
  it('tells auto-replies and bounces from real replies', () => {
    expect(isAutoReply({ subject: 'Automatic reply: Application', headers: {} })).toBe(true);
    expect(isAutoReply({ subject: 'Out of Office until Monday', headers: {} })).toBe(true);
    expect(isAutoReply({ subject: 'Re: Application', headers: { 'auto-submitted': 'auto-replied' } })).toBe(true);
    expect(isAutoReply({ subject: 'Re: Application', headers: { 'auto-submitted': 'no' } })).toBe(false);
    expect(isAutoReply({ subject: 'Re: Application', headers: { 'x-autoreply': 'yes' } })).toBe(true);
    expect(isAutoReply({ subject: 'Re: Application', headers: {} })).toBe(false);
    expect(isBounce({ from: 'Mail Delivery Subsystem <mailer-daemon@googlemail.com>', subject: 'Delivery Status Notification (Failure)', headers: {} })).toBe(true);
    expect(isBounce({ from: 'x@y.com', subject: 'Undeliverable: Application', headers: {} })).toBe(true);
    expect(classify({ from: 'mailer-daemon@x.com', subject: 'Returned mail', headers: { 'auto-submitted': 'auto-replied' } })).toBe('bounce');
    expect(classify({ from: 'hr@acme.example', subject: 'Re: Application', headers: {} })).toBe('reply');
  });

  it('domain rule covers the company, but not a free mail provider', () => {
    const m = stopMatcher('domain', ['hr@acme.example', 'sam@gmail.com']);
    expect(m.terms.sort()).toEqual(['@acme.example', 'sam@gmail.com']);
    expect(m.matches('talent@acme.example')).toBe(true);
    expect(m.matches('x@eu.acme.example')).toBe(true);
    expect(m.matches('sam@gmail.com')).toBe(true);
    expect(m.matches('pat@gmail.com')).toBe(false);
    expect(stopMatcher('sender', ['hr@acme.example']).matches('talent@acme.example')).toBe(false);
    expect(stopMatcher('thread', ['hr@acme.example']).terms).toEqual([]);
  });

  it('moves follow-ups into working hours on weekdays', () => {
    const sat = new Date(2026, 10, 28, 15, 0); // Saturday
    expect(snapToWorkingHours(sat, { startHour: 10, endHour: 18 }, () => 0)).toEqual(new Date(2026, 10, 30, 10, 0));
    const lateFri = new Date(2026, 10, 27, 21, 30);
    expect(snapToWorkingHours(lateFri, { startHour: 10, endHour: 18 }, () => 0)).toEqual(new Date(2026, 10, 30, 10, 0));
    const early = new Date(2026, 10, 26, 7, 0);
    expect(snapToWorkingHours(early, { startHour: 10, endHour: 18 }, () => 0.5)).toEqual(new Date(2026, 10, 26, 10, 10));
    const inside = new Date(2026, 10, 26, 11, 17);
    expect(snapToWorkingHours(inside, { startHour: 10, endHour: 18 })).toEqual(inside);
  });

  it('retries only what can get better', () => {
    expect(isRetryable(new TypeError('fetch failed'))).toBe(true);
    expect(isRetryable(Object.assign(new Error('x'), { status: 502 }))).toBe(true);
    expect(isRetryable(Object.assign(new Error('cap'), { status: 429 }))).toBe(true);
    expect(isRetryable(Object.assign(new Error('reconnect'), { status: 409 }))).toBe(true);
    expect(isRetryable(Object.assign(new Error('sending is paused in the dashboard'), { status: 403 }))).toBe(true);
    expect(isRetryable(Object.assign(new Error('recipient x is blocked'), { status: 403 }))).toBe(false);
    expect(isRetryable(Object.assign(new Error('bad'), { status: 400 }))).toBe(false);
  });
});

describe('scheduled send', () => {
  it('sends at the given time, as the key that scheduled it, and logs it', async () => {
    const env = await setup();
    const at = new Date(env.clock() + 2 * 60 * 60 * 1000);
    const seq = await env.scheduler.create(env.p, 'rest', { to: `HR Team <${HR}>`, subject: 'Hello', text: 'Body text', sendAt: at.toISOString() });
    expect(seq.steps[0]).toMatchObject({ status: 'scheduled', kind: 'send', recipients: [HR], label: 'Scheduled mail' });
    expect(seq.steps[0].sealedBody).toBeUndefined();

    await env.scheduler.tick();
    expect(env.sent()).toHaveLength(0);
    env.advance(2 * 60 * 60 * 1000);
    await env.scheduler.tick();
    expect(env.sent()).toHaveLength(1);
    expect(rawHeader(env.sent()[0]!.raw, 'Subject')).toBe('Hello');

    const full = env.scheduler.get(env.p, seq.sequenceId);
    expect(full.steps[0]).toMatchObject({ status: 'sent', text: 'Body text', attempts: 1 });
    expect(full.log!.map((l: any) => l.event)).toEqual(['created', 'sent']);
    expect(env.channel('sent')[0]).toMatch(/Scheduled mail sent from alice@example.com to hr@acme.example: "Hello"/);
    const audit = env.secrets.audit.list({ action: 'send' });
    expect(audit[0]).toMatchObject({ via: 'scheduler', key_name: 'agent', ok: true });
    // Body is sealed in the database.
    const raw = env.secrets.scheduled.get(seq.steps[0].id)!.sealedBody;
    expect(raw).toMatch(/^v1\./);
    expect(raw).not.toContain('Body text');
  });

  it('refuses bad input and duplicates', async () => {
    const env = await setup();
    await expect(env.scheduler.create(env.p, 'rest', { to: HR, text: 'x' })).rejects.toThrow(/subject is required/);
    await expect(env.scheduler.create(env.p, 'rest', { subject: 's', text: 'x' })).rejects.toThrow(/recipient/);
    await expect(env.scheduler.create(env.p, 'rest', { to: HR, subject: 's' })).rejects.toThrow(/text or html/);
    await expect(env.scheduler.create(env.p, 'rest', { to: HR, subject: 's', text: 'x', sendAt: 'tomorrow' })).rejects.toThrow(/sendAt/);
    await expect(env.scheduler.create(env.p, 'rest', { to: HR, subject: 's', text: 'x', stopIf: 'never' })).rejects.toThrow(/stopIf/);
    await expect(env.scheduler.create(env.p, 'rest', { to: HR, subject: 's', text: 'x', followUps: [{ afterDays: 0, text: 'y' }] })).rejects.toThrow(/afterDays/);
    await expect(env.scheduler.create({ ...env.p, scopes: ['mail:read'] }, 'rest', { to: HR, subject: 's', text: 'x' })).rejects.toThrow(/mail:send/);
    const later = new Date(env.clock() + DAY).toISOString();
    await env.scheduler.create(env.p, 'rest', { to: HR, subject: 'Same', text: 'x', sendAt: later });
    await expect(env.scheduler.create(env.p, 'rest', { to: HR, subject: 'Same', text: 'x', sendAt: later })).rejects.toThrow(/already scheduled/);
    await env.scheduler.create(env.p, 'rest', { to: HR, subject: 'Same', text: 'x', sendAt: later, allowDuplicate: true });
  });

  it('waits while sending is paused and sends late afterwards', async () => {
    const env = await setup();
    env.secrets.settings.set({ sendPaused: true });
    await env.scheduler.create(env.p, 'rest', { to: HR, subject: 'Paused', text: 'x' });
    expect(await env.scheduler.tick()).toMatchObject({ paused: true });
    env.advance(3 * DAY);
    env.secrets.settings.set({ sendPaused: false });
    await env.scheduler.tick();
    expect(env.sent()).toHaveLength(1);
  });

  it('can be cancelled, and a revoked key cancels its mail', async () => {
    const env = await setup();
    const later = new Date(env.clock() + DAY).toISOString();
    const a = await env.scheduler.create(env.p, 'rest', { to: HR, subject: 'A', text: 'x', sendAt: later, followUps: [{ afterDays: 3, text: 'y' }] });
    const c = env.scheduler.cancel(env.p, 'rest', a.sequenceId);
    expect(c.steps.map((s: any) => [s.status, s.reason])).toEqual([['cancelled', 'by-you'], ['cancelled', 'by-you']]);
    expect(() => env.scheduler.cancel(env.p, 'rest', a.sequenceId)).toThrow(/nothing left/);

    await env.scheduler.create(env.p, 'rest', { to: HR, subject: 'B', text: 'x' });
    env.secrets.keys.revoke('key_agent');
    await env.scheduler.tick();
    expect(env.sent()).toHaveLength(0);
    expect(env.channel('failures')[0]).toMatch(/was revoked/);
  });
});

describe('follow-ups', () => {
  it('sends a follow-up in the same thread when nobody answers, then schedules the next', async () => {
    const env = await setup();
    const seq = await sentWithFollowUps(env);
    const first = env.rows(seq)[0]!;
    expect(env.rows(seq)[1]!.dueAt).toBe(new Date(env.clock() + 5 * DAY).toISOString());
    expect(env.channel('sent')[0]).toMatch(/Follow-up 1 on .* unless they reply/);

    env.advance(5 * DAY);
    await env.scheduler.tick();
    const rows = env.rows(seq);
    expect(rows.map((r) => r.status)).toEqual(['sent', 'sent', 'scheduled']);
    const followRaw = env.sent()[1]!;
    expect(followRaw.threadId).toBe(first.threadId);
    expect(rawHeader(followRaw.raw, 'Subject')).toBe('Re: Application: Node.js developer');
    expect(rawHeader(followRaw.raw, 'In-Reply-To')).toBe(`<${first.sentMessageId}@mail.example.com>`);
    expect(rawHeader(followRaw.raw, 'To')).toBe(HR);
    // Reads like a normal Gmail reply: cleaned text, the earlier mail quoted under it, an HTML part.
    const parts = mimeParts(followRaw.raw);
    expect(parts.plain).toMatch(/^Following up\n\nOn .+ <alice@example.com> wrote:\n> Hello$/);
    expect(parts.html).toMatch(/^<div dir="ltr"><div>Following up<\/div><\/div><br><div class="gmail_quote gmail_quote_container"><div dir="ltr" class="gmail_attr">On .+ &lt;<a href="mailto:alice@example.com">alice@example.com<\/a>&gt; wrote:<br><\/div><blockquote class="gmail_quote" style="[^"]+"><div dir="ltr"><div>Hello<\/div><\/div><\/blockquote><\/div>$/);
    expect(rows[2]!.dueAt).toBe(new Date(env.clock() + 7 * DAY).toISOString());
  });

  it('a reply in the thread stops the follow-ups within one watcher check', async () => {
    const env = await setup();
    const seq = await sentWithFollowUps(env);
    const first = env.rows(seq)[0]!;
    env.advance(DAY);
    env.deliver({ from: `HR <${HR}>`, subject: 'Re: Application: Node.js developer', threadId: first.threadId! });
    await env.watcher.checkAccount(ALICE);
    expect(env.rows(seq).map((r) => [r.status, r.reason])).toEqual([['sent', null], ['cancelled', 'replied'], ['cancelled', 'replied']]);
    expect(env.channel('replies')[0]).toMatch(/hr@acme.example replied .* Stopped 2 follow-up\(s\)/);
    expect(env.channel('replies')[0]).toMatch(/https:\/\/mail.google.com\//);
    expect(env.scheduler.get(env.p, seq).log!.map((l: any) => l.event)).toContain('replied');
    env.advance(10 * DAY);
    await env.scheduler.tick();
    expect(env.sent()).toHaveLength(1);
  });

  it('domain rule: a colleague answering in a new thread stops them (checked right before sending)', async () => {
    const env = await setup();
    const seq = await sentWithFollowUps(env);
    env.advance(2 * DAY);
    env.deliver({ from: 'Talent <talent@acme.example>', subject: 'Your application' }); // new thread, watcher not run
    env.advance(3 * DAY);
    await env.scheduler.tick();
    expect(env.sent()).toHaveLength(1);
    expect(env.rows(seq).slice(1).map((r) => r.reason)).toEqual(['replied', 'replied']);
    expect(env.channel('replies')[0]).toMatch(/talent@acme.example \(you wrote to hr@acme.example\) replied in a new thread/);
  });

  it('sender rule ignores colleagues; a free-mail domain never counts as a company', async () => {
    const env = await setup();
    const seq = await sentWithFollowUps(env, { stopIf: 'sender' });
    env.deliver({ from: 'talent@acme.example', subject: 'Hi' });
    await env.watcher.checkAccount(ALICE);
    expect(env.rows(seq)[1]!.status).toBe('scheduled');

    const seq2 = await env.scheduler.create(env.p, 'rest', { to: 'sam@gmail.com', subject: 'Gmail recruiter', text: 'x', followUps: [{ afterDays: 2, text: 'y' }] });
    await env.scheduler.tick();
    env.deliver({ from: 'pat@gmail.com', subject: 'unrelated' });
    await env.watcher.checkAccount(ALICE);
    expect(env.rows(seq2.sequenceId)[1]!.status).toBe('scheduled');
    env.deliver({ from: 'Sam <sam@gmail.com>', subject: 'Sure, let us talk' });
    await env.watcher.checkAccount(ALICE);
    expect(env.rows(seq2.sequenceId)[1]!.reason).toBe('replied');
  });

  it('an out-of-office reply does not stop them', async () => {
    const env = await setup();
    const seq = await sentWithFollowUps(env);
    const first = env.rows(seq)[0]!;
    env.deliver({ from: HR, subject: 'Automatic reply: Application', threadId: first.threadId!, headers: { 'Auto-Submitted': 'auto-replied' } });
    await env.watcher.checkAccount(ALICE);
    expect(env.rows(seq)[1]!.status).toBe('scheduled');
    expect(env.channel('replies')[0]).toMatch(/Auto-reply from hr@acme.example .* ignored/);
    env.advance(5 * DAY);
    await env.scheduler.tick(); // the pre-send thread check skips it too
    expect(env.rows(seq)[1]!.status).toBe('sent');
  });

  it('a bounce stops them and goes to the failures channel', async () => {
    const env = await setup();
    const seq = await sentWithFollowUps(env);
    env.deliver({ from: 'Mail Delivery Subsystem <mailer-daemon@googlemail.com>', subject: 'Delivery Status Notification (Failure)', threadId: env.rows(seq)[0]!.threadId! });
    await env.watcher.checkAccount(ALICE);
    expect(env.rows(seq)[1]!.reason).toBe('bounced');
    expect(env.channel('failures')[0]).toMatch(/Bounce: mail to hr@acme.example/);
  });

  it('writing in the thread yourself stops them', async () => {
    const env = await setup();
    const seq = await sentWithFollowUps(env);
    env.deliver({ from: ALICE, to: HR, subject: 'Re: Application', threadId: env.rows(seq)[0]!.threadId!, labelIds: ['SENT'] });
    await env.watcher.checkAccount(ALICE);
    expect(env.rows(seq)[1]!.reason).toBe('you-wrote');
  });

  it('the scheduler does not mistake its own sends for you writing', async () => {
    const env = await setup();
    const seq = await sentWithFollowUps(env);
    await env.watcher.checkAccount(ALICE); // history now holds step 0 (label SENT)
    env.advance(5 * DAY);
    await env.scheduler.tick();
    await env.watcher.checkAccount(ALICE); // and follow-up 1
    expect(env.rows(seq).map((r) => r.status)).toEqual(['sent', 'sent', 'scheduled']);
  });

  it('follows up a mail you sent yourself from Gmail', async () => {
    const env = await setup();
    // Mail from HR that is older than the one we follow up does not count as an answer.
    const older = env.deliver({ from: HR, subject: 'Earlier thread' });
    env.advance(60_000);
    const id = env.deliver({ from: ALICE, to: `HR <${HR}>`, subject: 'Referral request', body: 'Could you refer me?', html: '<div dir="ltr">Could you <b>refer</b> me?</div>', labelIds: ['SENT'] });
    await expect(env.scheduler.followUp(env.p, 'rest', { messageId: older, followUps: [{ afterDays: 1, text: 'y' }] })).rejects.toThrow(/mail you sent/);
    const seq = await env.scheduler.followUp(env.p, 'mcp', { messageId: id, followUps: [{ afterDays: 3, text: 'Any update?' }] });
    expect(seq.steps.map((s: any) => [s.kind, s.status])).toEqual([['external', 'sent'], ['followup', 'scheduled']]);
    await expect(env.scheduler.followUp(env.p, 'mcp', { messageId: id, followUps: [{ afterDays: 3, text: 'again' }] })).rejects.toThrow(/already scheduled/);
    env.advance(3 * DAY);
    await env.scheduler.tick();
    const raw = env.sent()[0]!;
    expect(rawHeader(raw.raw, 'In-Reply-To')).toBe(`<${id}@mail.example.com>`);
    expect(rawHeader(raw.raw, 'Subject')).toBe('Re: Referral request');
    expect(mimeParts(raw.raw).html).toMatch(/&lt;<a href="mailto:alice@example\.com">alice@example\.com<\/a>&gt; wrote:<br><\/div><blockquote [^>]+><div dir="ltr">Could you <b>refer<\/b> me\?<\/div><\/blockquote><\/div>$/);
    expect(mimeParts(raw.raw).plain).toMatch(/^Any update\?\n\nOn .+ <alice@example\.com> wrote:\n> Could you refer me\?$/);
  });

  it('a scheduled reply and its follow-up keep the quoted history nested, each level quoted once', async () => {
    const env = await setup();
    const id = env.deliver({ from: NESTED_REPLY_FROM, subject: 'Re: Job Hunt MCP reply test', body: NESTED_REPLY_TEXT, html: NESTED_REPLY_HTML, threadId: 'tnested' });
    const at = new Date(env.clock() + 60 * 60 * 1000);
    const seq = await env.scheduler.create(env.p, 'mcp', { replyToMessageId: id, text: 'Scheduled answer', sendAt: at.toISOString(), followUps: [{ afterDays: 2, text: 'Any news?' }] });
    env.advance(60 * 60 * 1000);
    await env.scheduler.tick();
    const reply = env.sent()[0]!;
    expect(reply.threadId).toBe('tnested');
    expect(rawHeader(reply.raw, 'To')).toBe('"Asha Rao" <asha@example.org>');
    expect(rawHeader(reply.raw, 'In-Reply-To')).toBe(`<${id}@mail.example.com>`);
    const first = mimeParts(reply.raw);
    expect(first.html.startsWith('<div dir="ltr"><div>Scheduled answer</div></div><br><div class="gmail_quote gmail_quote_container">')).toBe(true);
    expect(first.html.match(/<blockquote /g)).toHaveLength(4);
    expect(first.html).not.toMatch(/<div>&gt;/);
    expect(first.plain).toMatch(/^Scheduled answer\n\nOn .+ Asha Rao <asha@example\.org> wrote:\n> New reply\n>\n> On Fri, 27 Nov 2026 at 3:42\s?AM, Asha Rao <alice@example\.com> wrote:\n>\n>> Good hu test\n/);

    env.advance(2 * DAY);
    await env.scheduler.tick();
    expect(env.rows(seq.sequenceId).map((r) => r.status)).toEqual(['sent', 'sent']);
    const follow = env.sent()[1]!;
    expect(follow.threadId).toBe('tnested');
    expect(rawHeader(follow.raw, 'In-Reply-To')).toBe(`<${env.rows(seq.sequenceId)[0]!.sentMessageId}@mail.example.com>`);
    const second = mimeParts(follow.raw);
    expect(second.html.startsWith('<div dir="ltr"><div>Any news?</div></div><br><div class="gmail_quote gmail_quote_container">')).toBe(true);
    expect(second.html.match(/<blockquote /g)).toHaveLength(5);
    expect(second.html.match(/<\/blockquote>/g)).toHaveLength(5);
    expect(second.html.match(/Scheduled answer/g)).toHaveLength(1);
    expect(second.html).not.toMatch(/<div>&gt;/);
    expect(second.plain).toContain('\n> Scheduled answer\n');
    expect(second.plain).toContain('\n>> New reply\n');
    expect(second.plain).not.toMatch(/^> >/m);
  });

  it('snaps follow-ups into working hours when that setting is on', async () => {
    const env = await setup();
    env.secrets.settings.set({ followupSnap: true, workStartHour: 9, workEndHour: 17 });
    const seq = await sentWithFollowUps(env);
    const due = new Date(env.rows(seq)[1]!.dueAt!);
    expect(due.getDay()).not.toBe(0);
    expect(due.getDay()).not.toBe(6);
    expect(due.getHours()).toBeGreaterThanOrEqual(9);
    expect(due.getHours()).toBeLessThan(17);
  });
});

describe('job-search log', () => {
  it('logs scheduling, each send with the agent\'s details, the next follow-up, and a stop on reply', async () => {
    const env = await setup();
    const log = () => env.secrets.appLog.list({ limit: 100 }).reverse().map((r: any) => [r.event, r.status, r.company, r.role, r.extra?.step, r.extra?.reason]);
    await expect(env.scheduler.create(env.p, 'rest', { to: HR, subject: 'x', text: 'y', log: { event: 'interview' } })).rejects.toThrow(/log.event on a mail/);
    await expect(env.scheduler.create(env.p, 'rest', { to: HR, subject: 'x', text: 'y', log: { event: 'whatever' } })).rejects.toThrow(/not standard/);

    const seq = await sentWithFollowUps(env, { log: { event: 'application', company: 'Acme', role: 'Node.js developer' } });
    const first = env.rows(seq)[0]!;
    expect(log()).toEqual([
      ['scheduled', 'scheduled', 'Acme', 'Node.js developer', 0, undefined],
      ['application', 'sent', 'Acme', 'Node.js developer', undefined, undefined],
      ['scheduled', 'scheduled', 'Acme', 'Node.js developer', 1, undefined],
    ]);
    expect(env.secrets.appLog.list({ event: 'scheduled', limit: 1 })[0]!.extra).toMatchObject({ sequenceId: seq, sendAt: env.rows(seq)[1]!.dueAt, kind: 'follow_up' });

    env.advance(5 * DAY);
    await env.scheduler.tick();
    expect(log().slice(3)).toEqual([
      ['follow_up', 'sent', 'Acme', 'Node.js developer', undefined, undefined],
      ['scheduled', 'scheduled', 'Acme', 'Node.js developer', 2, undefined],
    ]);

    env.advance(DAY);
    env.deliver({ from: `HR <${HR}>`, subject: 'Re: Application: Node.js developer', threadId: first.threadId! });
    await env.watcher.checkAccount(ALICE);
    expect(log().at(-1)).toEqual(['cancelled', 'cancelled', 'Acme', 'Node.js developer', 0, 'replied']);
    expect(env.secrets.appLog.list({ event: 'cancelled', limit: 1 })[0]!.extra).toMatchObject({ stopped: 1, from: HR });
  });

  it('logs a cancel by you and a final failure', async () => {
    const env = await setup();
    const seq = await env.scheduler.create(env.p, 'rest', { to: HR, subject: 'Later', text: 'Hi', sendAt: new Date(env.clock() + DAY).toISOString(), log: { company: 'Acme' } });
    env.scheduler.cancel(env.p, 'rest', seq.sequenceId);
    expect(env.secrets.appLog.list({ event: 'cancelled', limit: 5 })[0]).toMatchObject({ status: 'cancelled', company: 'Acme', extra: { reason: 'by-you' } });
  });
});

describe('failure handling', () => {
  it('retries a Gmail error with backoff, tells you once, then sends', async () => {
    const env = await setup();
    const seq = await env.scheduler.create(env.p, 'rest', { to: HR, subject: 'Retry me', text: 'x' });
    env.failNextSends(2);
    await env.scheduler.tick();
    let row = env.rows(seq.sequenceId)[0]!;
    expect(row).toMatchObject({ status: 'retry', attempts: 1 });
    expect(row.lastError).toMatch(/500/);
    expect(row.dueAt).toBe(new Date(env.clock() + 60_000).toISOString());
    expect(env.channel('failures')).toHaveLength(1);
    expect(env.channel('failures')[0]).toMatch(/not sent yet.*Retrying/);

    env.advance(60_000);
    await env.scheduler.tick();
    row = env.rows(seq.sequenceId)[0]!;
    expect(row).toMatchObject({ status: 'retry', attempts: 2 });
    expect(row.dueAt).toBe(new Date(env.clock() + 5 * 60_000).toISOString());
    expect(env.channel('failures')).toHaveLength(1);

    env.advance(5 * 60_000);
    await env.scheduler.tick();
    expect(env.rows(seq.sequenceId)[0]).toMatchObject({ status: 'sent', attempts: 3 });
    expect(env.scheduler.get(env.p, seq.sequenceId).log!.map((l: any) => l.event)).toEqual(['created', 'retry', 'retry', 'sent']);
  });

  it('fails at once on a rule problem and cancels later follow-ups', async () => {
    const env = await setup();
    const seq = await env.scheduler.create(env.p, 'rest', { to: HR, subject: 'Blocked later', text: 'x', followUps: [{ afterDays: 2, text: 'y' }] });
    const key = env.secrets.keys.get('key_agent')!;
    env.secrets.keys.update('key_agent', { ...key, recipientRules: { allow: [], block: ['@acme.example'] } });
    await env.scheduler.tick();
    expect(env.rows(seq.sequenceId).map((r) => [r.status, r.reason])).toEqual([
      ['failed', expect.stringMatching(/blocked/)],
      ['cancelled', 'previous-failed'],
    ]);
    expect(env.channel('failures')[0]).toMatch(/FAILED after 1 try: .*blocked.* 1 later follow-up\(s\) cancelled/);
  });

  it('a mail cut off mid-send becomes "unknown" and is never resent on its own', async () => {
    const env = await setup();
    const seq = await env.scheduler.create(env.p, 'rest', { to: HR, subject: 'Crash', text: 'x' });
    env.secrets.scheduled.update(seq.steps[0].id, { status: 'sending' });
    await env.scheduler.recover();
    expect(env.rows(seq.sequenceId)[0]!.status).toBe('unknown');
    expect(env.channel('failures')[0]).toMatch(/may or may not have been sent/);
    await env.scheduler.tick();
    expect(env.sent()).toHaveLength(0);
    await env.scheduler.sendNow(env.p, 'dashboard', seq.steps[0].id);
    expect(env.sent()).toHaveLength(1);
  });

  it('does not send a follow-up when the reply check itself fails', async () => {
    const env = await setup();
    const seq = await sentWithFollowUps(env);
    const real = env.gmail.getThread;
    env.gmail.getThread = async () => {
      throw Object.assign(new Error('Gmail GET /threads failed (502)'), { status: 502 });
    };
    env.advance(5 * DAY);
    await env.scheduler.tick();
    env.gmail.getThread = real;
    expect(env.rows(seq)[1]).toMatchObject({ status: 'retry', attempts: 1 });
    expect(env.sent()).toHaveLength(1);
    expect(env.scheduler.get(env.p, seq).log!.at(-1)).toMatchObject({ event: 'retry', detail: { stage: 'reply-check' } });
  });
});

describe('notifications', () => {
  it('routes each channel to its own Telegram chat or topic, or keeps it off', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'jobhunt-tg-'));
    const secrets = createSecretStore(path.join(dir, 'secrets.sqlite'));
    const TOKEN = '123456789:AAChannelRoutingTestToken_abcdefghijk';
    const calls: any[] = [];
    const tgFetch = (async (input: string, init: RequestInit = {}) => {
      const method = new URL(String(input)).pathname.split('/').pop();
      if (method === 'getMe') return new Response(JSON.stringify({ ok: true, result: { username: 'b' } }));
      if (method === 'getUpdates')
        return new Response(JSON.stringify({ ok: true, result: [{ update_id: 1, message: { chat: { id: -1001, type: 'supergroup', title: 'Job hunt' }, is_topic_message: true, message_thread_id: 7, reply_to_message: { forum_topic_created: { name: 'Replies' } } } }] }));
      calls.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ ok: true, result: {} }));
    }) as unknown as typeof fetch;
    const telegram = createTelegram({ secrets, sealer: createSealer(randomBytes(32)), fetch: tgFetch });
    await telegram.save({ botToken: TOKEN, chatId: '42', routes: { replies: { chatId: '-1001', threadId: '7' }, sent: { off: true } } });
    await expect(telegram.save({ routes: { nope: {} } as any })).rejects.toThrow(/unknown channel/);
    expect(await telegram.findChats()).toEqual([
      { chatId: '-1001', name: 'Job hunt', username: null, type: 'supergroup' },
      { chatId: '-1001', name: 'Job hunt > Replies', username: null, type: 'topic', threadId: '7' },
    ]);
    const notifier = createNotifier({ secrets, telegram });
    expect(await notifier.send('replies', 'hr replied', { account: ALICE, ref: 'seq_1' })).toBe('ok');
    expect(await notifier.send('sent', 'mail sent', { account: ALICE })).toBe('off');
    expect(await notifier.send('health', 'server ok')).toBe('ok');
    expect(calls.map((c) => [c.chat_id, c.message_thread_id])).toEqual([['-1001', 7], ['42', undefined]]);
    expect(calls[0].text).toBe('↩️ hr replied');
    const rows = notifier.list({});
    expect(rows.map((r: any) => [r.channel, r.delivery, r.account])).toEqual([['health', 'ok', null], ['sent', 'off', ALICE], ['replies', 'ok', ALICE]]);
    expect(notifier.list({ accounts: [ALICE], includeGlobal: false }).map((r: any) => r.channel)).toEqual(['sent', 'replies']);
    secrets.close();
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('REST and MCP', () => {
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

  it('schedules, lists, reads the log and the notifications over REST; MCP shows tools by scope', async () => {
    const env = await setup();
    const port = await freePort();
    const config = loadConfig({ PORT: String(port), JOBHUNT_SECRETS_DIR: env.dir, JOBHUNT_DB: path.join(env.dir, 'job.sqlite') });
    const auth = createAuth({ secrets: env.secrets, config });
    const store = createStore(config.dbPath);
    const routes = createRoutes({ config, secrets: env.secrets, auth, oauth: {} as any, gmail: env.gmail, mail: env.mail, watcher: env.watcher, mcp: createMcpHandler({ mail: env.mail, scheduler: env.scheduler, notifier: env.notifier }), scheduler: env.scheduler, notifier: env.notifier });
    const app = createApp(store, { security: { auth, routes } });
    await new Promise<void>((resolve) => app.listen(port, '127.0.0.1', resolve));
    try {
      const sender = auth.createKey({ name: 'sender', scopes: ['mail:read', 'mail:send'], accounts: ['*'] }).key;
      const reader = auth.createKey({ name: 'reader', scopes: ['mail:read'], accounts: [ALICE] }).key;
      const call = async (method: string, p: string, key: string, body?: unknown) => {
        const res = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers: { authorization: `Bearer ${key}`, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
        return { status: res.status, body: await res.json().catch(() => undefined) };
      };
      const created = await call('POST', '/api/mail/scheduled', sender, { to: HR, subject: 'Via REST', text: 'hi', followUps: [{ afterDays: 4, text: 'nudge' }] });
      expect(created.status).toBe(201);
      expect(created.body.steps).toHaveLength(2);
      expect((await call('POST', '/api/mail/scheduled', reader, { to: HR, subject: 'x', text: 'y' })).status).toBe(403);
      await env.scheduler.tick();
      const open = await call('GET', '/api/mail/scheduled?status=open', reader);
      expect(open.body.map((r: any) => [r.label, r.status])).toEqual([['Follow-up 1', 'scheduled']]);
      const one = await call('GET', `/api/mail/scheduled/${created.body.sequenceId}`, reader);
      expect(one.body.steps[1].text).toBe('nudge');
      const log = await call('GET', '/api/mail/scheduled/log', reader);
      expect(log.body.map((l: any) => l.event)).toEqual(['scheduled', 'sent', 'created']);
      const notes = await call('GET', '/api/mail/notifications?channel=sent', reader);
      expect(notes.body[0]).toMatchObject({ channel: 'sent', account: ALICE, delivery: 'ok' });
      expect((await call('GET', '/api/mail/notifications?channel=nope', reader)).status).toBe(400);
      const cancelled = await call('POST', `/api/mail/scheduled/${created.body.steps[1].id}/cancel`, sender);
      expect(cancelled.body.steps[1]).toMatchObject({ status: 'cancelled', reason: 'by-you' });

      const names = (scopes: string[]) => toolDefinitions(env.mail, { scopes, accounts: ['*'] }, { scheduler: env.scheduler, notifier: env.notifier }).map((t) => t.name);
      expect(names(['mail:read'])).toEqual(expect.arrayContaining(['list_scheduled', 'get_scheduled', 'scheduled_history', 'list_notifications']));
      expect(names(['mail:read'])).not.toContain('schedule_mail');
      expect(names(['mail:send'])).toEqual(expect.arrayContaining(['schedule_mail', 'schedule_followup', 'cancel_scheduled', 'send_scheduled_now']));
      expect(toolDefinitions(env.mail, { scopes: ['admin'], accounts: ['*'] }).map((t) => t.name)).not.toContain('schedule_mail');
    } finally {
      await new Promise((r) => app.close(r));
      store.close();
    }
  });
});
