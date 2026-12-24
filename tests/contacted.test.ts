// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createContactIndex, emailsOf, partiesOf, worthIndexing } from '../server/contacted.mjs';
import { createMail } from '../server/mail.mjs';
import { createSecretStore } from '../server/secrets.mjs';

const ME = 'me@example.com';
const ALT = 'me.alt@example.org';
const HR = 'hr@acme.example';

type Msg = { id: string; threadId: string; labelIds: string[]; internalDate: string; from?: string; to?: string; cc?: string; bcc?: string; subject?: string };

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A real secrets store plus a Gmail stand-in that serves `messages` and counts reads. */
function setup(messages: Msg[] = [], { pageSize = 2 } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'jobhunt-contacted-'));
  dirs.push(dir);
  const secrets = createSecretStore(path.join(dir, 'secrets.sqlite'));
  secrets.accounts.save({ email: ME, refreshToken: 'sealed' });
  secrets.accounts.save({ email: ALT, refreshToken: 'sealed' });
  const byId = new Map(messages.map((m) => [m.id, m]));
  const reads: string[] = [];
  const queries: string[] = [];
  let failListAt = -1;
  const gmail = {
    async getParties(_account: string, id: string) {
      reads.push(id);
      const m = byId.get(id);
      if (!m) throw new Error(`no message ${id}`);
      return m;
    },
    async listPage(_account: string, q: string, { pageToken }: { pageToken?: string } = {}) {
      queries.push(`${q}|${pageToken ?? ''}`);
      const start = Number(pageToken ?? 0);
      if (failListAt === start) throw new Error('Gmail GET /messages failed (500)');
      const sent = messages.filter((m) => m.labelIds.includes('SENT'));
      const ids = sent.slice(start, start + pageSize).map((m) => m.id);
      return { ids, nextPageToken: start + pageSize < sent.length ? String(start + pageSize) : undefined };
    },
  };
  const index = createContactIndex({ secrets, gmail: gmail as any });
  return { secrets, index, reads, queries, failAt: (n: number) => (failListAt = n) };
}

const at = (day: number) => new Date(Date.UTC(2026, 9, day, 10)).toISOString();

describe('contacted: parsing', () => {
  it('reads bare addresses from header values and skips junk', () => {
    expect(emailsOf('"Doe, Jane" <Jane@Acme.example>, hr@acme.example', undefined, 'undisclosed-recipients:;')).toEqual(['jane@acme.example', 'hr@acme.example']);
  });

  it('indexes sent mail and personal inbox mail only', () => {
    expect(worthIndexing(['SENT'])).toBe(true);
    expect(worthIndexing(['INBOX', 'CATEGORY_PERSONAL'])).toBe(true);
    expect(worthIndexing(['INBOX', 'CATEGORY_PROMOTIONS'])).toBe(false);
    expect(worthIndexing(['DRAFT'])).toBe(false);
    expect(worthIndexing(['SENT', 'TRASH'])).toBe(false);
  });

  it('splits parties by direction, without your own accounts or machine senders', () => {
    const self = new Set([ME, ALT]);
    expect(partiesOf({ labelIds: ['SENT'], from: ME, to: `${HR}, ${ALT}`, cc: 'boss@acme.example', bcc: 'me2@example.net' }, self)).toEqual({ sent: [HR, 'boss@acme.example', 'me2@example.net'], received: [] });
    expect(partiesOf({ labelIds: ['INBOX'], from: `Recruiter <${HR}>`, to: ME }, self)).toEqual({ sent: [], received: [HR] });
    expect(partiesOf({ labelIds: ['INBOX'], from: 'no-reply@jobs.example', to: ME }, self)).toEqual({ sent: [], received: [] });
  });
});

describe('contacted: index', () => {
  it('counts a message once and keeps the earliest first and the latest last, in any order', () => {
    const { secrets } = setup();
    expect(secrets.contacts.record(ME, { messageId: 'm2', threadId: 't2', subject: 'Second', at: at(5), sent: [HR], received: [] })).toBe(true);
    expect(secrets.contacts.record(ME, { messageId: 'm1', threadId: 't1', subject: 'First', at: at(1), sent: [HR], received: [] })).toBe(true);
    expect(secrets.contacts.record(ME, { messageId: 'm1', threadId: 't1', subject: 'First', at: at(1), sent: [HR], received: [] })).toBe(false);
    const [row] = secrets.contacts.find({ emails: [HR] });
    expect(row).toMatchObject({ account: ME, direction: 'sent', count: 2, firstAt: at(1), lastAt: at(5), lastMessageId: 'm2', lastThreadId: 't2', lastSubject: 'Second' });
  });

  it('finds by address or domain (subdomains too), per account and since a date', () => {
    const { secrets } = setup();
    secrets.contacts.record(ME, { messageId: 'a', at: at(1), sent: [HR], received: [] });
    secrets.contacts.record(ALT, { messageId: 'b', at: at(9), sent: ['jo@eu.acme.example', 'x@notacme.example'], received: [] });
    expect(secrets.contacts.find({ domains: ['acme.example'] }).map((r) => r.email).sort()).toEqual([HR, 'jo@eu.acme.example']);
    expect(secrets.contacts.find({ emails: [HR], accounts: [ALT] })).toEqual([]);
    expect(secrets.contacts.find({ domains: ['acme.example'], since: at(5) }).map((r) => r.email)).toEqual(['jo@eu.acme.example']);
    // LIKE wildcards in a domain are literal
    expect(secrets.contacts.find({ domains: ['%'] })).toEqual([]);
  });

  it('watcher hook: reads new sent and personal inbox mail once, skips the rest without a Gmail call', async () => {
    const { secrets, index, reads } = setup([
      { id: 's1', threadId: 't1', labelIds: ['SENT'], internalDate: at(2), from: ME, to: HR, subject: 'Backend role' },
      { id: 'r1', threadId: 't1', labelIds: ['INBOX', 'CATEGORY_PERSONAL'], internalDate: at(3), from: `HR <${HR}>`, to: ME, subject: 'Re: Backend role' },
      { id: 'p1', threadId: 't9', labelIds: ['INBOX', 'CATEGORY_PROMOTIONS'], internalDate: at(3), from: 'deals@shop.example', to: ME },
    ]);
    await index.onNewMail(ME, [
      { id: 's1', threadId: 't1', labelIds: ['SENT'] },
      { id: 'r1', threadId: 't1', labelIds: ['INBOX', 'CATEGORY_PERSONAL'] },
      { id: 'p1', threadId: 't9', labelIds: ['INBOX', 'CATEGORY_PROMOTIONS'] },
      { id: 'd1', threadId: 't8', labelIds: ['DRAFT'] },
    ]);
    expect(reads).toEqual(['s1', 'r1']);
    const rows = secrets.contacts.find({ emails: [HR] });
    expect(rows.map((r) => r.direction).sort()).toEqual(['received', 'sent']);
    await index.onNewMail(ME, [{ id: 's1', threadId: 't1', labelIds: ['SENT'] }]);
    expect(reads).toEqual(['s1', 'r1']); // already seen: no second read
    expect(secrets.contacts.find({ emails: [HR] }).find((r) => r.direction === 'sent')?.count).toBe(1);
  });

  it('a message Gmail cannot return does not stop the others', async () => {
    const { secrets, index } = setup([{ id: 's2', threadId: 't2', labelIds: ['SENT'], internalDate: at(2), from: ME, to: HR }]);
    await expect(index.onNewMail(ME, [
      { id: 'gone', threadId: 'tx', labelIds: ['SENT'] },
      { id: 's2', threadId: 't2', labelIds: ['SENT'] },
    ])).rejects.toThrow('no message gone');
    expect(secrets.contacts.find({ emails: [HR] })).toHaveLength(1);
  });

  it('mail the server sends is recorded at once, so the poll does not read it again', async () => {
    const { secrets, index, reads } = setup();
    const sentRaw: string[] = [];
    const gmail = { send: async (_e: string, raw: string) => (sentRaw.push(raw), { id: 'out1', threadId: 'tout' }), ensureLabel: async () => 'L', batchModify: async () => ({}) };
    const mail = createMail({ secrets, gmail: gmail as any, contacts: index });
    const principal = { keyId: 'k1', name: 'agent', scopes: ['mail:send'], accounts: ['*'], sendDailyCap: null, recipientRules: { allow: [], block: [] } };
    await mail.send(principal, 'rest', { account: ME, to: `HR <${HR}>`, cc: ALT, subject: 'Hello', text: 'Hi there' });
    const rows = secrets.contacts.find({ emails: [HR, ALT] });
    expect(rows).toHaveLength(1); // ALT is one of your own accounts
    expect(rows[0]).toMatchObject({ account: ME, email: HR, direction: 'sent', lastMessageId: 'out1', lastThreadId: 'tout', lastSubject: 'Hello' });
    await index.onNewMail(ME, [{ id: 'out1', threadId: 'tout', labelIds: ['SENT'] }]);
    expect(reads).toEqual([]);
  });
});

describe('contacted: Sent-folder backfill', () => {
  const sent = (n: number): Msg[] =>
    Array.from({ length: n }, (_, i) => ({ id: `s${i}`, threadId: `t${i}`, labelIds: ['SENT'], internalDate: at(i + 1), from: ME, to: `person${i}@acme.example` }));

  it('pages through in:sent, records everyone and finishes', async () => {
    const { secrets, index, queries } = setup(sent(5));
    const r = await index.backfill(ME, { days: 30 });
    expect(r).toMatchObject({ status: 'done', days: 30, messages: 5, nextPageToken: null });
    expect(queries).toEqual(['in:sent newer_than:30d|', 'in:sent newer_than:30d|2', 'in:sent newer_than:30d|4']);
    expect(secrets.contacts.find({ domains: ['acme.example'] })).toHaveLength(5);
    expect(index.status().find((s) => s.account === ME)).toMatchObject({ people: 5, backfill: { status: 'done', messages: 5 } });
  });

  it('a failure keeps the page token; after a restart it resumes there instead of starting over', async () => {
    const t = setup(sent(5));
    t.failAt(2);
    expect(await t.index.backfill(ME, { days: 30 })).toMatchObject({ status: 'failed', nextPageToken: '2', messages: 2 });
    t.failAt(-1);
    // A server killed mid-backfill leaves the row "running" with its page token; that is what backfillPending resumes.
    const raw = new DatabaseSync(t.secrets.path);
    raw.prepare("UPDATE contact_backfill SET status = 'running' WHERE account = ?").run(ME);
    raw.close();
    t.queries.length = 0;
    await t.index.backfillPending();
    expect(t.queries[0]).toBe('in:sent newer_than:30d|2');
    expect(t.secrets.contacts.backfill.get(ME)).toMatchObject({ status: 'done', messages: 5 });
    expect(t.secrets.contacts.find({ domains: ['acme.example'], accounts: [ME] })).toHaveLength(5);
  });

  it('backfillPending starts accounts never indexed and leaves done ones alone', async () => {
    const { secrets, index, queries } = setup(sent(1));
    await index.backfillPending();
    expect(secrets.contacts.backfill.get(ME)?.status).toBe('done');
    expect(secrets.contacts.backfill.get(ALT)?.status).toBe('done');
    queries.length = 0;
    await index.backfillPending();
    expect(queries).toEqual([]);
  });

  it('disconnecting an account forgets its index', () => {
    const { secrets } = setup();
    secrets.contacts.record(ME, { messageId: 'a', at: at(1), sent: [HR], received: [] });
    secrets.contacts.backfill.start(ME, 30);
    secrets.contacts.removeAccount(ME);
    expect(secrets.contacts.find({ emails: [HR] })).toEqual([]);
    expect(secrets.contacts.seen(ME, 'a')).toBe(false);
    expect(secrets.contacts.backfill.get(ME)).toBeUndefined();
  });
});
