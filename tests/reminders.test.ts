// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  afterQuietHours,
  cleanLinks,
  createReminders,
  fmtIst,
  inQuietHours,
  linkMismatch,
  nagText,
  nextOccurrence,
} from '../server/reminders.mjs';
import { createSecretStore } from '../server/secrets.mjs';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
/** Tue 22 Dec 2026 10:00 India time. */
const T0 = Date.parse('2026-12-22T04:30:00Z');
const QUIET = { start: 23, end: 8 };
/** A moment given as India time, e.g. ist('2026-12-22T23:30'). */
const ist = (s: string) => new Date(`${s}:00+05:30`);

const dirs: string[] = [];
const stores: { close(): void }[] = [];
afterEach(() => {
  for (const s of stores.splice(0)) s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setup({ start = T0, failSends = 0, ready = true } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'jobhunt-rem-'));
  dirs.push(dir);
  let clock = start;
  const now = () => new Date(clock);
  const dbPath = path.join(dir, 'secrets.sqlite');
  const secrets = createSecretStore(dbPath, { now });
  stores.push(secrets);
  const sent: { id: string; text: string; at: number }[] = [];
  let failing = failSends;
  let isReady = ready;
  const send = async (r: { id: string }, text: string) => {
    if (failing > 0) {
      failing--;
      throw new Error('Discord unreachable');
    }
    sent.push({ id: r.id, text, at: clock });
    return `msg${sent.length}`;
  };
  const make = (s = secrets) => createReminders({ secrets: s, send, now, ready: () => isReady });
  return {
    secrets,
    dbPath,
    sent,
    rem: make(),
    make,
    advance: (ms: number) => (clock += ms),
    setClock: (t: number) => (clock = t),
    setReady: (v: boolean) => (isReady = v),
  };
}

describe('quiet hours and time helpers', () => {
  it('knows the 23:00-08:00 India-time window, crossing midnight', () => {
    expect(inQuietHours(ist('2026-12-22T22:59'), QUIET)).toBe(false);
    expect(inQuietHours(ist('2026-12-22T23:00'), QUIET)).toBe(true);
    expect(inQuietHours(ist('2026-12-23T02:00'), QUIET)).toBe(true);
    expect(inQuietHours(ist('2026-12-23T08:00'), QUIET)).toBe(false);
    expect(inQuietHours(ist('2026-12-23T02:00'), { start: 8, end: 8 })).toBe(false);
    expect(inQuietHours(ist('2026-12-23T02:00'), null)).toBe(false);
  });

  it('moves a time inside the window to 08:00', () => {
    expect(afterQuietHours(ist('2026-12-22T23:30'), QUIET).getTime()).toBe(ist('2026-12-23T08:00').getTime());
    expect(afterQuietHours(ist('2026-12-23T02:00'), QUIET).getTime()).toBe(ist('2026-12-23T08:00').getTime());
    expect(afterQuietHours(ist('2026-12-23T12:00'), QUIET).getTime()).toBe(ist('2026-12-23T12:00').getTime());
  });

  it('formats India time', () => {
    expect(fmtIst(new Date(T0))).toBe('Tue 22 Dec 10:00 IST');
  });

  it('finds the next occurrence, skipping missed ones', () => {
    const due = ist('2026-12-22T09:00');
    expect(nextOccurrence(due, { every: 1, unit: 'day' }, ist('2026-12-22T09:30')).getTime()).toBe(ist('2026-12-23T09:00').getTime());
    // Server down for three days: the next one is tomorrow, not the missed ones.
    expect(nextOccurrence(due, { every: 1, unit: 'day' }, ist('2026-12-25T10:00')).getTime()).toBe(ist('2026-12-26T09:00').getTime());
    expect(nextOccurrence(due, { every: 2, unit: 'hour' }, ist('2026-12-22T12:00')).getTime()).toBe(ist('2026-12-22T13:00').getTime());
    expect(nextOccurrence(due, { every: 1, unit: 'week' }, due).getTime()).toBe(ist('2026-12-29T09:00').getTime());
    // Done pressed early (before the due time) still moves to the one after.
    expect(nextOccurrence(due, { every: 1, unit: 'day' }, ist('2026-12-21T20:00')).getTime()).toBe(ist('2026-12-23T09:00').getTime());
  });

  it('weekday repeats skip Saturday and Sunday', () => {
    const fri = ist('2026-12-25T09:00');
    expect(nextOccurrence(fri, { every: 1, unit: 'weekday' }, ist('2026-12-25T09:05')).getTime()).toBe(ist('2026-12-28T09:00').getTime());
  });
});

describe('links', () => {
  it('keeps only http(s), at most 5, no credentials', () => {
    expect(cleanLinks(['https://example.com/a', { url: 'http://x.example/b', label: 'Job post' }])).toEqual([
      { url: 'https://example.com/a' },
      { url: 'http://x.example/b', label: 'Job post' },
    ]);
    expect(() => cleanLinks(['javascript:alert(1)'])).toThrow(/only http and https/);
    expect(() => cleanLinks(['https://user:pw@example.com/'])).toThrow(/user name or password/);
    expect(() => cleanLinks(Array(6).fill('https://example.com'))).toThrow(/at most 5/);
  });

  it('flags a link whose text names another site', () => {
    expect(linkMismatch('paypal.com', 'https://evil.example/login')).toBe(true);
    expect(linkMismatch('www.acme.com/jobs', 'https://careers.acme.com/1')).toBe(false);
    expect(linkMismatch('Job post', 'https://evil.example/')).toBe(false);
    const text = nagText({ id: 'rem_1', text: 'Apply', dueAt: new Date(T0).toISOString(), nagMinutes: 30, repeat: null, nagCount: 1, priority: 'normal', links: [{ url: 'https://evil.example/x', label: 'acme.com' }] });
    expect(text).toContain('(evil.example)');
    expect(text).toContain('check before opening');
  });
});

describe('reminder engine', () => {
  it('nags at its interval until Done, never twice for the same slot', async () => {
    const t = setup();
    const r = t.rem.create({ text: 'Call Rahul', dueAt: new Date(T0 + 10 * MIN) });
    expect(r.state).toBe('pending');
    await t.rem.tick();
    expect(t.sent).toHaveLength(0);

    t.advance(10 * MIN);
    await t.rem.tick();
    await t.rem.tick(); // same moment again: nothing new
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]!.text).toContain('Call Rahul');
    expect(t.sent[0]!.text).toContain('due Tue 22 Dec 10:10 IST · nag every 30m');
    expect(t.rem.get(r.id)).toMatchObject({ state: 'nagging', nagCount: 1, discordMessageId: 'msg1' });

    t.advance(29 * MIN);
    await t.rem.tick();
    expect(t.sent).toHaveLength(1);
    t.advance(MIN);
    await t.rem.tick();
    expect(t.sent).toHaveLength(2);
    expect(t.sent[1]!.text).toContain('nag #2');

    // No limit: it keeps going.
    for (let i = 0; i < 10; i++) {
      t.advance(30 * MIN);
      await t.rem.tick();
    }
    expect(t.sent).toHaveLength(12);

    expect(t.rem.act(r.id, 'done').changed).toBe(true);
    t.advance(DAY);
    await t.rem.tick();
    expect(t.sent).toHaveLength(12);
    expect(t.rem.get(r.id).state).toBe('done');
  });

  it('uses the priority default interval, and low priority is digest only', async () => {
    const t = setup();
    const crit = t.rem.create({ text: 'Assessment closes', dueAt: new Date(T0), priority: 'critical' });
    const high = t.rem.create({ text: 'Reply to recruiter', dueAt: new Date(T0), priority: 'high' });
    const low = t.rem.create({ text: 'Tidy notes', dueAt: new Date(T0), priority: 'low' });
    const custom = t.rem.create({ text: 'Custom', dueAt: new Date(T0), nagMinutes: 20 });
    expect([crit.nagMinutes, high.nagMinutes, low.nagMinutes, custom.nagMinutes]).toEqual([15, 60, null, 20]);
    await t.rem.tick();
    expect(t.sent.map((s) => s.id).sort()).toEqual([crit.id, high.id, custom.id].sort());
    expect(t.rem.get(low.id).state).toBe('quiet');
    t.advance(15 * MIN);
    await t.rem.tick();
    expect(t.sent.filter((s) => s.id === crit.id)).toHaveLength(2);
    expect(t.sent.filter((s) => s.id === high.id)).toHaveLength(1);
  });

  it('snooze pauses, then nags again', async () => {
    const t = setup();
    const r = t.rem.create({ text: 'Send portfolio', dueAt: new Date(T0) });
    await t.rem.tick();
    expect(t.rem.act(r.id, 'snooze', { minutes: 60 }).reminder.state).toBe('snoozed');
    t.advance(59 * MIN);
    await t.rem.tick();
    expect(t.sent).toHaveLength(1);
    t.advance(MIN);
    await t.rem.tick();
    expect(t.sent).toHaveLength(2);
    expect(t.rem.get(r.id)).toMatchObject({ state: 'nagging', snoozedUntil: null });
    expect(() => t.rem.act(r.id, 'snooze', { minutes: -5 })).toThrow(/future/);
  });

  it('holds nags in quiet hours, except critical ones', async () => {
    const t = setup({ start: ist('2026-12-22T23:30').getTime() });
    const normal = t.rem.create({ text: 'Normal', dueAt: ist('2026-12-22T23:30') });
    const crit = t.rem.create({ text: 'Critical', dueAt: ist('2026-12-22T23:30'), priority: 'critical' });
    expect(normal.nextNagAt).toBe(ist('2026-12-23T08:00').toISOString());
    await t.rem.tick();
    expect(t.sent.map((s) => s.id)).toEqual([crit.id]);
    t.setClock(ist('2026-12-23T07:59').getTime());
    await t.rem.tick();
    expect(t.sent.filter((s) => s.id === normal.id)).toHaveLength(0);
    t.setClock(ist('2026-12-23T08:00').getTime());
    await t.rem.tick();
    expect(t.sent.filter((s) => s.id === normal.id)).toHaveLength(1);

    // A nag that falls into the window is moved to 08:00 too.
    const t2 = setup({ start: ist('2026-12-22T22:45').getTime() });
    const r = t2.rem.create({ text: 'Late', dueAt: ist('2026-12-22T22:45') });
    await t2.rem.tick();
    expect(t2.rem.get(r.id).nextNagAt).toBe(ist('2026-12-23T08:00').toISOString());

    // Quiet hours off: nags go out at night.
    t2.secrets.settings.set({ reminderQuietHours: false });
    const night = t2.rem.create({ text: 'Night', dueAt: ist('2026-12-22T23:30') });
    expect(night.nextNagAt).toBe(ist('2026-12-22T23:30').toISOString());
  });

  it('resumes a quiet reminder when the API sets a numeric interval', async () => {
    const t = setup();
    const r = t.rem.create({ text: 'Call', dueAt: new Date(T0), priority: 'low' });
    await t.rem.tick();
    expect(t.rem.update(r.id, { text: 'Call back', nagMinutes: null }).reminder.state).toBe('quiet');
    expect(t.rem.update(r.id, { nagMinutes: 15 }).reminder).toMatchObject({
      state: 'nagging', nextNagAt: new Date(T0 + 15 * MIN).toISOString(),
    });
    t.advance(14 * MIN);
    await t.rem.tick();
    expect(t.sent).toHaveLength(0);
    t.advance(MIN);
    await t.rem.tick();
    expect(t.sent).toHaveLength(1);
  });

  it('Stop nagging keeps it open but quiet; a new interval wakes it', async () => {
    const t = setup();
    const r = t.rem.create({ text: 'Update resume', dueAt: new Date(T0) });
    await t.rem.tick();
    expect(t.rem.act(r.id, 'quiet').reminder).toMatchObject({ state: 'quiet', nextNagAt: null });
    t.advance(DAY);
    await t.rem.tick();
    expect(t.sent).toHaveLength(1);
    expect(t.rem.list().map((x: { id: string }) => x.id)).toContain(r.id);
    expect(t.rem.act(r.id, 'interval', { nagMinutes: 20 }).reminder.state).toBe('nagging');
    t.advance(20 * MIN);
    await t.rem.tick();
    expect(t.sent).toHaveLength(2);
    expect(t.sent[1]!.text).toContain('nag every 20m');
  });

  it('a repeating reminder moves to its next occurrence on Done', async () => {
    const t = setup();
    const r = t.rem.create({ text: 'Check job board', dueAt: new Date(T0), repeat: { every: 1, unit: 'day' } });
    await t.rem.tick();
    const done = t.rem.act(r.id, 'done').reminder;
    expect(done).toMatchObject({ state: 'pending', dueAt: new Date(T0 + DAY).toISOString(), nagCount: 0 });
    t.advance(DAY);
    await t.rem.tick();
    expect(t.sent).toHaveLength(2);
    expect(t.rem.act(r.id, 'cancel').reminder.state).toBe('cancelled');
    t.advance(DAY);
    await t.rem.tick();
    expect(t.sent).toHaveLength(2);
  });

  it('two presses at once act only once', async () => {
    const t = setup();
    const r = t.rem.create({ text: 'Daily', dueAt: new Date(T0), repeat: { every: 1, unit: 'day' } });
    await t.rem.tick();
    const pressed = t.rem.get(r.id);
    // Both buttons were made for the same occurrence.
    const a = t.rem.act(r.id, 'done', { expect: { dueAt: pressed.dueAt } });
    const b = t.rem.act(r.id, 'done', { expect: { dueAt: pressed.dueAt } });
    expect([a.changed, b.changed]).toEqual([true, false]);
    expect(t.rem.get(r.id).dueAt).toBe(new Date(T0 + DAY).toISOString()); // one day, not two

    const once = t.rem.create({ text: 'Once', dueAt: new Date(T0) });
    expect(t.rem.act(once.id, 'done').changed).toBe(true);
    expect(t.rem.act(once.id, 'cancel').changed).toBe(false);
    expect(t.rem.get(once.id).state).toBe('done');

    // A write based on an old version loses.
    const cur = t.rem.get(r.id);
    expect(t.secrets.reminders.update(r.id, cur.version, { text: 'x' })).toBeTruthy();
    expect(t.secrets.reminders.update(r.id, cur.version, { text: 'y' })).toBeUndefined();
  });

  it('after a restart it picks up without repeating a nag', async () => {
    const t = setup();
    const r = t.rem.create({ text: 'Follow up Acme', dueAt: new Date(T0) });
    await t.rem.tick();
    expect(t.sent).toHaveLength(1);
    // "Restart": a new engine on a new connection to the same database.
    const again = createSecretStore(t.dbPath);
    stores.push(again);
    const rem2 = t.make(again);
    await rem2.tick();
    expect(t.sent).toHaveLength(1);
    // Down for five hours: one nag on the way back up, not ten.
    t.advance(5 * HOUR);
    await rem2.tick();
    await rem2.tick();
    expect(t.sent).toHaveLength(2);
    expect(rem2.get(r.id).nextNagAt).toBe(new Date(T0 + 5 * HOUR + 30 * MIN).toISOString());
  });

  it('a failed send is tried again a minute later', async () => {
    const t = setup({ failSends: 1 });
    const r = t.rem.create({ text: 'Retry me', dueAt: new Date(T0) });
    await t.rem.tick();
    expect(t.sent).toHaveLength(0);
    expect(t.rem.get(r.id).lastError).toMatch(/unreachable/);
    t.advance(MIN);
    await t.rem.tick();
    expect(t.sent).toHaveLength(1);
    expect(t.rem.get(r.id).lastError).toBeNull();
  });

  it('holds everything while Discord is not set up', async () => {
    const t = setup({ ready: false });
    t.rem.create({ text: 'Waiting', dueAt: new Date(T0) });
    expect(await t.rem.tick()).toEqual({ notReady: true });
    t.setReady(true);
    await t.rem.tick();
    expect(t.sent).toHaveLength(1);
  });

  it('checks input', () => {
    const t = setup();
    expect(() => t.rem.create({ text: '', dueAt: new Date(T0) })).toThrow(/text/);
    expect(() => t.rem.create({ text: 'x', dueAt: 'tomorrow' })).toThrow(/dueAt/);
    expect(() => t.rem.create({ text: 'x', dueAt: new Date(T0), priority: 'urgent' })).toThrow(/priority/);
    expect(() => t.rem.create({ text: 'x', dueAt: new Date(T0), nagMinutes: 1 })).toThrow(/nagMinutes/);
    expect(() => t.rem.create({ text: 'x', dueAt: new Date(T0), repeat: { every: 1, unit: 'minute' } })).toThrow(/repeat/);
    expect(() => t.rem.act('rem_missing', 'done')).toThrow(/no reminder/);
  });

  it('editing the due time starts the occurrence again', async () => {
    const t = setup();
    const r = t.rem.create({ text: 'Move me', dueAt: new Date(T0) });
    await t.rem.tick();
    const moved = t.rem.update(r.id, { dueAt: new Date(T0 + 2 * HOUR) }).reminder;
    expect(moved).toMatchObject({ state: 'pending', nagCount: 0, nextNagAt: new Date(T0 + 2 * HOUR).toISOString() });
    const up = t.rem.update(r.id, { priority: 'high' }).reminder;
    expect(up.nagMinutes).toBe(60);
  });
});
