// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CHECK_NAG_MINUTES, addWorkingDays, createJobLinks, stepKind } from '../server/job-links.mjs';
import { createReminders, fmtIst } from '../server/reminders.mjs';
import { createSecretStore } from '../server/secrets.mjs';

const ME = 'me@example.com';
const HOUR = 3_600_000;
/** Tue 22 Dec 2026 10:00 India time. */
const T0 = Date.parse('2026-12-22T04:30:00Z');
const ist = (s: string) => new Date(`${s}:00+05:30`);

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c();
});

function setup() {
  const dir = mkdtempSync(path.join(tmpdir(), 'jobhunt-links-'));
  const clock = { t: T0 };
  const now = () => new Date(clock.t);
  const secrets = createSecretStore(path.join(dir, 'secrets.sqlite'), { now });
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }), () => secrets.close());
  const reminders = createReminders({ secrets, now, send: async () => 'm' });
  const links = createJobLinks({ secrets, reminders: () => reminders, now });
  const apply = (o: any = {}) => secrets.appLog.add({ at: new Date(clock.t).toISOString(), event: 'application', company: 'Acme', role: 'Backend Engineer', account: ME, recipients: ['hr@acme.example'], threadId: 'th1', origin: 'server', ...o });
  const open = () => secrets.reminders.list().filter((r: any) => r.source === 'joblog');
  return { secrets, reminders, links, apply, open, clock };
}

describe('helpers', () => {
  it('counts working days in India time and lands at 10:00', () => {
    expect(fmtIst(addWorkingDays(ist('2026-12-21T15:00'), 2))).toBe('Wed 23 Dec 10:00 IST'); // Mon
    expect(fmtIst(addWorkingDays(ist('2026-12-25T18:00'), 2))).toBe('Tue 29 Dec 10:00 IST'); // Fri
    expect(fmtIst(addWorkingDays(ist('2026-12-26T09:00'), 2))).toBe('Tue 29 Dec 10:00 IST'); // Sat
  });
  it('tells interviews from assessments', () => {
    expect(stepKind('Your HackerRank assessment')).toBe('assessment');
    expect(stepKind('Interview invitation: technical round')).toBe('interview');
    expect(stepKind('Weekly newsletter')).toBeNull();
  });
});

describe('Check <company> after an application', () => {
  it('makes one check 2 working days later, links the job post and the thread, never twice', async () => {
    const env = setup();
    env.apply({ extra: { link: 'https://jobs.acme.example/42' } });
    await env.links.tick();
    await env.links.tick();
    const [r] = env.open();
    expect(env.open()).toHaveLength(1);
    expect(r).toMatchObject({ priority: 'normal', nagMinutes: CHECK_NAG_MINUTES, state: 'pending' });
    expect(fmtIst(new Date(r.dueAt))).toBe('Thu 24 Dec 10:00 IST');
    expect(r.text.split('\n')[0]).toBe('Check Acme (Backend Engineer): any answer? Applied Tue 22 Dec 10:00 IST.');
    expect(r.links.map((l: any) => l.label)).toEqual(['Job post', 'Open in Gmail']);
  });

  it('one check per company; none when follow-ups are scheduled; none for old imports', async () => {
    const env = setup();
    env.apply();
    env.apply({ role: 'SRE', threadId: 'th2' });
    env.apply({ company: 'Old Co', at: new Date(T0 - 9 * 24 * HOUR).toISOString(), recipients: ['a@old.example'], threadId: 'th3' });
    const spy = env.secrets.scheduled.activeSequences;
    env.secrets.scheduled.activeSequences = () => [{ threadId: 'th9', recipients: ['jobs@beta.example'] }] as any;
    env.apply({ company: 'Beta', recipients: ['jobs@beta.example'], threadId: 'th9' });
    await env.links.tick();
    env.secrets.scheduled.activeSequences = spy;
    expect(env.open().map((r: any) => r.text.split(':')[0])).toEqual(['Check Acme (Backend Engineer)']);
  });

  it('closes itself when the company answers (log or important mail), noting why', async () => {
    const env = setup();
    env.apply();
    env.apply({ company: 'Zeta', recipients: ['people@zeta.example'], threadId: 'tz' });
    await env.links.tick();
    env.clock.t += HOUR;
    env.secrets.appLog.add({ at: new Date(env.clock.t).toISOString(), event: 'recruiter_reply', company: 'Acme', account: ME, threadId: 'th1', origin: 'server' });
    env.secrets.mailTriage.add({ account: ME, messageId: 'mz', threadId: 'other', fromAddr: 'talent@zeta.example', subject: 'Re: application', verdict: 'important', via: 'rules', links: [] });
    const out: any = await env.links.tick();
    expect(out.closed).toBe(2);
    const all = env.secrets.reminders.list({ states: ['done'] });
    expect(all.map((r: any) => r.text.split('\n')[1])).toEqual(expect.arrayContaining([expect.stringMatching(/^Closed by itself: recruiter reply logged/), 'Closed by itself: mail from talent@zeta.example.']));
  });
});

describe('interview prep and assessment deadlines', () => {
  it('an interview mail with a time gets an evening-before and a 2-hours-before reminder', async () => {
    const env = setup();
    env.secrets.mailTriage.add({ account: ME, messageId: 'mi', subject: 'Interview invitation', summary: 'Technical interview on Thursday.', deadline: '2026-12-24 15:00', company: 'Acme', role: 'Backend Engineer', fromAddr: 'hr@acme.example', verdict: 'important', via: 'rules+ai', links: [] });
    await env.links.tick();
    await env.links.tick();
    const rs = env.open().sort((a: any, b: any) => a.dueAt.localeCompare(b.dueAt));
    expect(rs.map((r: any) => [fmtIst(new Date(r.dueAt)), r.priority])).toEqual([
      ['Wed 23 Dec 19:00 IST', 'high'],
      ['Thu 24 Dec 13:00 IST', 'critical'],
    ]);
    expect(rs[0].text).toMatch(/^Prepare for the Acme interview \(Backend Engineer\): Thu 24 Dec 15:00 IST/);
    expect(rs[1].links[0].label).toBe('Open the mail');
  });

  it('an interview logged for later today gets only the reminder before it', async () => {
    const env = setup();
    env.secrets.appLog.add({ at: ist('2026-12-22T16:00').toISOString(), event: 'interview', company: 'Beta', account: ME, origin: 'server' });
    await env.links.tick();
    expect(env.open().map((r: any) => [fmtIst(new Date(r.dueAt)), r.priority])).toEqual([
      ['Tue 22 Dec 10:00 IST', 'high'], // the evening before has passed and it is more than 3 h away: prepare now
      ['Tue 22 Dec 14:00 IST', 'critical'],
    ]);
  });

  it('an assessment gets a reminder a day before its deadline that turns critical 6 hours before', async () => {
    const env = setup();
    env.secrets.mailTriage.add({ account: ME, messageId: 'ma', subject: 'Your HackerRank test', deadline: '2026-12-25 18:00', company: 'Acme', fromAddr: 'no-reply@hackerrank.example', verdict: 'important', via: 'rules+ai', links: [] });
    await env.links.tick();
    const [r] = env.open();
    expect([fmtIst(new Date(r.dueAt)), r.priority]).toEqual(['Thu 24 Dec 18:00 IST', 'high']);
    env.clock.t = ist('2026-12-25T13:00').getTime();
    const out: any = await env.links.tick();
    expect(out.raised).toBe(1);
    expect(env.reminders.get(r.id)).toMatchObject({ priority: 'critical', nagMinutes: 15 });
  });

  it('mail without a time, or not about a step, makes nothing', async () => {
    const env = setup();
    env.secrets.mailTriage.add({ account: ME, messageId: 'm1', subject: 'Interview: pick a slot', verdict: 'important', via: 'rules', links: [] });
    env.secrets.mailTriage.add({ account: ME, messageId: 'm2', subject: 'Question about your CV', deadline: '2026-12-24 10:00', verdict: 'important', via: 'ai', links: [] });
    await env.links.tick();
    expect(env.open()).toEqual([]);
  });
});
