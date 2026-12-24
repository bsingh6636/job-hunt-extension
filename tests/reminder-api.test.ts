// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.mjs';
import { createAuth } from '../server/auth.mjs';
import { toolDefinitions } from '../server/mcp.mjs';
import { parseWhen } from '../server/remind-parse.mjs';
import { createReminderApi, MAX_OPEN_REMINDERS } from '../server/reminder-api.mjs';
import { createReminders } from '../server/reminders.mjs';
import { createRoutes } from '../server/routes.mjs';
import { createSampleStore } from '../server/samples.mjs';
import { createSecretStore } from '../server/secrets.mjs';
import { createStore } from '../server/store.mjs';

/** Tue 22 Dec 2026 10:00 India time. */
const T0 = Date.parse('2026-12-22T04:30:00Z');
const agent = { kind: 'key', keyId: 'k1', name: 'claude', scopes: ['reminders'], accounts: ['*'] };
const mailOnly = { kind: 'key', keyId: 'k2', name: 'mailer', scopes: ['mail:read', 'mail:send'], accounts: ['*'] };

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

function setup({ ai }: { ai?: any } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'jobhunt-remapi-'));
  const clock = { t: T0 };
  const now = () => new Date(clock.t);
  const secrets = createSecretStore(path.join(dir, 'secrets.sqlite'), { now });
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }), () => secrets.close());
  const changes: { id: string; state: string; via: string }[] = [];
  const reminders = createReminders({ secrets, send: async () => 'm1', onChange: (r, via) => changes.push({ id: r.id, state: r.state, via }), now });
  const api = createReminderApi({ reminders, secrets, ai, now });
  return { dir, secrets, reminders, api, changes, clock };
}

describe('parseWhen', () => {
  const now = new Date(T0);
  it('reads ISO times; no offset and bare dates are India time', async () => {
    expect((await parseWhen('2026-12-23T10:00:00Z', { now })).dueAt.toISOString()).toBe('2026-12-23T10:00:00.000Z');
    expect((await parseWhen('2026-12-23T10:00', { now })).dueAt.toISOString()).toBe('2026-12-23T04:30:00.000Z');
    expect((await parseWhen('2026-12-23', { now })).dueAt.toISOString()).toBe('2026-12-23T03:30:00.000Z');
    expect((await parseWhen('2026-12-23T10:00', { now })).via).toBe('iso');
  });
  it('reads words with the rules, with nag and repeat', async () => {
    const w = await parseWhen('tomorrow 10am every 20m', { now });
    expect(w).toMatchObject({ via: 'rules', nagMinutes: 20 });
    expect(w.dueAt.toISOString()).toBe('2026-12-23T04:30:00.000Z');
  });
  it('flags a guess when words are left over and AI is off', async () => {
    const w = await parseWhen('next friday', { now });
    expect(w.via).toBe('rules');
    expect(w.note).toMatch(/next/);
  });
  it('refuses nonsense and bad dates', async () => {
    await expect(parseWhen('whenever', { now })).rejects.toMatchObject({ status: 400 });
    await expect(parseWhen('2026-13-40T10:00', { now })).rejects.toMatchObject({ status: 400 });
    await expect(parseWhen('', { now })).rejects.toMatchObject({ status: 400 });
  });
});

describe('reminder API', () => {
  it('creates from an ISO dueAt or from the time inside the text, and says what it read', async () => {
    const { api, secrets } = setup();
    const a: any = await api.create(agent, 'mcp', { text: 'Call Rahul', dueAt: '2026-12-23T10:00', priority: 'high' });
    expect(a.reminder).toMatchObject({ text: 'Call Rahul', priority: 'high', nagMinutes: 60, state: 'pending', setBy: 'claude', due: 'Wed 23 Dec 10:00 IST' });
    expect(a.reminder.schedule).toBe('due Wed 23 Dec 10:00 IST · nag every 1h · high');
    expect(a.readBy).toBe('iso');
    expect(a.reminder.discordMessageId).toBeUndefined();
    const b: any = await api.create(agent, 'rest', { text: 'send the form tomorrow 6pm every 15m' });
    expect(b.reminder).toMatchObject({ text: 'send the form', nagMinutes: 15, dueAt: '2026-12-23T12:30:00.000Z' });
    expect(secrets.reminders.get(b.reminder.id)!.source).toBe('rest');
    const audit = secrets.audit.list({ action: 'reminder_create' });
    expect(audit).toHaveLength(2);
    expect(audit[1]).toMatchObject({ key_name: 'claude', via: 'mcp', ok: true });
  });

  it('explicit fields win over the words; nagMinutes null means no nagging', async () => {
    const { api } = setup();
    const r: any = await api.create(agent, 'mcp', { text: 'Pay rent', dueAt: 'tomorrow 9am every 20m', nagMinutes: null, repeat: { unit: 'week' }, links: ['https://bank.example/pay'] });
    expect(r.reminder).toMatchObject({ nagMinutes: null, repeat: { every: 1, unit: 'week' }, links: [{ url: 'https://bank.example/pay' }] });
  });

  it('needs the reminders scope, and audits refusals of bad input', async () => {
    const { api, secrets } = setup();
    await expect(api.create(mailOnly, 'mcp', { text: 'x', dueAt: 'tomorrow' })).rejects.toMatchObject({ status: 403 });
    await expect(api.list(mailOnly)).rejects.toMatchObject({ status: 403 });
    await expect(api.create(agent, 'mcp', { text: 'x', dueAt: 'tomorrow', links: ['javascript:alert(1)'] })).rejects.toMatchObject({ status: 400 });
    await expect(api.create(agent, 'mcp', { text: 'just words' })).rejects.toMatchObject({ status: 400 });
    expect(secrets.reminders.list({ states: ['pending'] })).toHaveLength(0);
    const audit = secrets.audit.list({ action: 'reminder_create' });
    expect(audit.filter((a: any) => !a.ok)).toHaveLength(2); // the scope check fails before the audit
  });

  it('lists open, closed, by words and due time', async () => {
    const { api } = setup();
    const a: any = await api.create(agent, 'mcp', { text: 'Call Rahul', dueAt: '2026-12-22T12:00' });
    await api.create(agent, 'mcp', { text: 'Check Acme portal', dueAt: '2026-12-25T12:00' });
    await api.complete(agent, 'mcp', { id: a.reminder.id });
    expect((await api.list(agent)).reminders.map((r: any) => r.text)).toEqual(['Check Acme portal']);
    expect((await api.list(agent, { state: 'closed' })).reminders.map((r: any) => r.state)).toEqual(['done']);
    expect((await api.list(agent, { state: 'all', q: 'rahul' })).count).toBe(1);
    expect((await api.list(agent, { state: 'all', dueBefore: '2026-12-23' })).count).toBe(1);
    await expect(api.list(agent, { state: 'bogus' })).rejects.toMatchObject({ status: 400 });
  });

  it('updates, snoozes, completes and cancels through the same state machine, telling the bot', async () => {
    const { api, changes, clock, reminders } = setup();
    const { reminder } = (await api.create(agent, 'mcp', { text: 'Call Rahul', dueAt: '2026-12-22T10:30' })) as any;
    const id = reminder.id;
    const u: any = await api.update(agent, 'mcp', { id, dueAt: 'today 11am', text: 'Call Rahul back' });
    expect(u.reminder).toMatchObject({ text: 'Call Rahul back', dueAt: '2026-12-22T05:30:00.000Z' });
    await expect(api.update(agent, 'mcp', { id })).rejects.toMatchObject({ status: 400 });
    clock.t = Date.parse('2026-12-22T05:31:00Z');
    await reminders.tick();
    const s: any = await api.snooze(agent, 'mcp', { id, minutes: 60 });
    expect(s.reminder).toMatchObject({ state: 'snoozed', snoozedUntil: '2026-12-22T06:31:00.000Z' });
    await expect(api.snooze(agent, 'mcp', { id })).rejects.toMatchObject({ status: 400 });
    const stop: any = await api.update(agent, 'mcp', { id, nagMinutes: null });
    expect(stop.reminder.nagMinutes).toBeNull();
    const d: any = await api.complete(agent, 'mcp', { id, seen: true });
    expect(d).toMatchObject({ changed: true, reminder: { state: 'seen' } });
    const again: any = await api.cancel(agent, 'mcp', { id });
    expect(again).toMatchObject({ changed: false, message: 'Nothing changed: the reminder is seen.' });
    expect(changes.filter((c) => c.id === id).map((c) => c.via)).toEqual(['mcp', 'mcp', 'mcp', 'mcp', 'mcp']);
    expect(() => api.get(agent, 'rem_nope')).toThrow(/no reminder/);
  });

  it('a repeating reminder moves on when completed', async () => {
    const { api } = setup();
    const { reminder } = (await api.create(agent, 'mcp', { text: 'Standup notes', dueAt: '2026-12-22T09:00', repeat: { unit: 'weekday' } })) as any;
    const d: any = await api.complete(agent, 'mcp', { id: reminder.id });
    expect(d.reminder).toMatchObject({ state: 'pending', due: 'Wed 23 Dec 09:00 IST' });
  });

  it('refuses more than the open-reminder limit', async () => {
    const { api, secrets } = setup();
    const counts = secrets.reminders.counts;
    secrets.reminders.counts = () => ({ ...counts(), pending: MAX_OPEN_REMINDERS });
    await expect(api.create(agent, 'mcp', { text: 'one more', dueAt: 'tomorrow' })).rejects.toMatchObject({ status: 429 });
  });

  it('uses AI only for words the rules do not fully understand', async () => {
    const calls: any[] = [];
    const ai = {
      configured: () => true,
      json: async (req: any) => {
        calls.push(req);
        return { understood: true, task: 'x', date: '2026-12-25', time: '18:00', nag_minutes: 0, repeat_unit: 'none', repeat_every: 1, priority: 'unspecified' };
      },
    };
    const { api } = setup({ ai });
    await api.create(agent, 'mcp', { text: 'Call Rahul', dueAt: 'tomorrow 10am' });
    expect(calls).toHaveLength(0);
    const r: any = await api.create(agent, 'mcp', { text: 'Call Rahul', dueAt: 'next friday evening' });
    expect(calls).toHaveLength(1);
    expect(calls[0].data).toBe('next friday evening');
    expect(r).toMatchObject({ readBy: 'ai', reminder: { text: 'Call Rahul', dueAt: '2026-12-25T12:30:00.000Z' } });
  });
});

describe('MCP tools', () => {
  it('only keys with the reminders scope (or admin) see them', () => {
    const { api } = setup();
    const names = (p: any) => toolDefinitions({} as any, p, { reminderApi: api }).map((t) => t.name);
    const all = ['create_reminder', 'list_reminders', 'get_reminder', 'update_reminder', 'snooze_reminder', 'complete_reminder', 'cancel_reminder'];
    expect(names(agent)).toEqual(all);
    expect(names(mailOnly)).not.toContain('create_reminder');
    expect(names({ ...mailOnly, scopes: ['admin'] })).toEqual(expect.arrayContaining(all));
  });

  it('runs through the API with via mcp', async () => {
    const { api, secrets } = setup();
    const tools = Object.fromEntries(toolDefinitions({} as any, agent, { reminderApi: api }).map((t) => [t.name, t]));
    const created: any = await tools.create_reminder!.run({ text: 'Mail Priya', dueAt: 'in 2h' });
    expect(created.reminder.due).toBe('Tue 22 Dec 12:00 IST');
    const listed: any = await tools.list_reminders!.run({});
    expect(listed.count).toBe(1);
    expect(secrets.reminders.get(created.reminder.id)!.source).toBe('mcp');
  });
});

describe('REST /api/reminders', () => {
  async function server() {
    const s = setup();
    const store = createStore(path.join(s.dir, 'jobs.sqlite'));
    const port = 4900 + Math.floor(Math.random() * 500);
    const host = `127.0.0.1:${port}`;
    const auth = createAuth({ secrets: s.secrets, config: { allowedHosts: [host], extensionOrigins: [], publicUrl: `http://${host}` } as any });
    const routes = createRoutes({ config: {} as any, secrets: s.secrets, auth, reminderApi: s.api } as any);
    const app = createApp(store, { samples: createSampleStore(path.join(s.dir, 'samples')), security: { auth, routes } });
    await new Promise<void>((resolve) => app.listen(port, '127.0.0.1', resolve));
    cleanups.push(async () => {
      app.closeAllConnections?.();
      await new Promise<void>((resolve) => app.close(() => resolve()));
      store.close();
    });
    const key = (scopes: string[]) => auth.createKey({ name: `k${scopes.length}`, scopes }).key;
    const call = async (k: string, method: string, p: string, body?: unknown) => {
      const res = await fetch(`http://${host}${p}`, { method, headers: { authorization: `Bearer ${k}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: res.status, body: (await res.json()) as any };
    };
    return { ...s, key, call };
  }

  it('creates, lists, edits, snoozes, completes and cancels; other keys get 403', async () => {
    const { key, call, secrets } = await server();
    const k = key(['reminders']);
    const made = await call(k, 'POST', '/api/reminders', { text: 'Check Acme', dueAt: '2026-12-24T11:00' });
    expect(made.status).toBe(201);
    const id = made.body.reminder.id;
    expect((await call(k, 'GET', '/api/reminders?state=open')).body.count).toBe(1);
    expect((await call(k, 'GET', `/api/reminders/${id}`)).body.text).toBe('Check Acme');
    expect((await call(k, 'PATCH', `/api/reminders/${id}`, { priority: 'critical', id: 'rem_other' })).body.reminder).toMatchObject({ id, priority: 'critical', nagMinutes: 15 });
    expect((await call(k, 'POST', `/api/reminders/${id}/snooze`, { until: '2026-12-24T15:00' })).body.reminder.state).toBe('snoozed');
    expect((await call(k, 'POST', `/api/reminders/${id}/done`, {})).body.reminder.state).toBe('done');
    expect((await call(k, 'POST', `/api/reminders/${id}/cancel`)).body.changed).toBe(false);
    expect((await call(k, 'GET', '/api/reminders/rem_missing')).status).toBe(404);
    expect((await call(k, 'DELETE', `/api/reminders/${id}`)).status).toBe(404);
    expect((await call(key(['mail:read']), 'GET', '/api/reminders')).status).toBe(403);
    expect(secrets.audit.list({ action: 'reminder_update' })[0]).toMatchObject({ via: 'rest', target: id });
  });
});
