// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createSealer } from '../server/crypto.mjs';
import { COMMANDS, createDiscordBot, renderReminder, verifyDiscordRequest } from '../server/discord-bot.mjs';
import { createReminders } from '../server/reminders.mjs';
import { createSecretStore } from '../server/secrets.mjs';

const MIN = 60_000;
/** Tue 22 Dec 2026 10:00 India time. */
const T0 = Date.parse('2026-12-22T04:30:00Z');
const OWNER = '111111111111111111';
const STRANGER = '222222222222222222';
const APP = '333333333333333333';
const DM = '444444444444444444';
const TOKEN = `${'A'.repeat(26)}.${'B'.repeat(6)}.${'C'.repeat(38)}`;

const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const PUBLIC_HEX = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');

const dirs: string[] = [];
const stores: { close(): void }[] = [];
afterEach(() => {
  for (const s of stores.splice(0)) s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A fake Discord REST API that records every call. */
function fakeDiscord() {
  const calls: { method: string; path: string; body: any; auth: string | null }[] = [];
  let n = 0;
  const fetchImpl = (async (input: string, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input));
    const p = url.pathname.replace('/api/v10', '');
    const method = init.method ?? 'GET';
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path: p, body, auth: (init.headers as Record<string, string>)?.authorization ?? null });
    const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
    if (method === 'GET' && p === '/users/@me') return json({ id: APP, username: 'Spidey Bot', bot: true });
    if (method === 'POST' && p === '/users/@me/channels') return json({ id: DM, type: 1 });
    if (method === 'POST' && /^\/channels\/\d+\/messages$/.test(p)) return json({ id: `m${++n}` });
    if (method === 'PATCH') return json({ id: 'x' });
    if (method === 'DELETE') return new Response(null, { status: 204 });
    if (method === 'PUT' && p.endsWith('/commands')) return json(body.map((c: any) => ({ ...c, id: '1' })));
    return json({ message: 'not found' }, 404);
  }) as unknown as typeof globalThis.fetch;
  return { calls, fetch: fetchImpl };
}

async function setup({ ai }: { ai?: any } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'jobhunt-bot-'));
  dirs.push(dir);
  let clock = T0;
  const now = () => new Date(clock);
  const secrets = createSecretStore(path.join(dir, 'secrets.sqlite'), { now });
  stores.push(secrets);
  const sealer = createSealer(randomBytes(32));
  const discord = fakeDiscord();
  let reminders: ReturnType<typeof createReminders>;
  const bot = createDiscordBot({ secrets, sealer, applicationId: APP, publicKey: PUBLIC_HEX, reminders: () => reminders, ai, fetch: discord.fetch, now });
  reminders = createReminders({ secrets, now, ready: () => bot.canPost(), send: (r) => bot.postNag(r), onChange: (r, via) => bot.onChange(r, via) });
  await bot.save({ botToken: TOKEN, userId: OWNER });
  discord.calls.length = 0;

  /** Send an interaction as Discord would, signed. */
  const interact = async (body: unknown, { signer = privateKey, age = 0 } = {}) => {
    const raw = Buffer.from(JSON.stringify(body));
    const ts = String(Math.floor(clock / 1000) - age);
    const sig = sign(null, Buffer.concat([Buffer.from(ts), raw]), signer).toString('hex');
    const out = await bot.handleInteraction(raw, { 'x-signature-ed25519': sig, 'x-signature-timestamp': ts });
    await out.after?.();
    await new Promise((r) => setTimeout(r, 0)); // background deletes
    return out;
  };
  const cmd = (name: string, options: Record<string, string> = {}, user = OWNER) => interact({ type: 2, token: 'itok', user: { id: user }, data: { name, options: Object.entries(options).map(([k, v]) => ({ name: k, value: v })) } });
  const press = (customId: string, messageId?: string, values?: string[]) => interact({ type: 3, token: 'itok', user: { id: OWNER }, message: { id: messageId }, data: { custom_id: customId, values } });
  return { secrets, bot, reminders: () => reminders, discord, interact, cmd, press, advance: (ms: number) => (clock += ms) };
}

const buttons = (payload: any) => payload.components.flatMap((row: any) => row.components);

describe('request checks', () => {
  it('verifies Ed25519 signatures and refuses tampered or old requests', async () => {
    const t = await setup();
    const body = Buffer.from('{"type":1}');
    const ts = '1700000000';
    const sig = sign(null, Buffer.concat([Buffer.from(ts), body]), privateKey).toString('hex');
    expect(verifyDiscordRequest(PUBLIC_HEX, sig, ts, body)).toBe(true);
    expect(verifyDiscordRequest(PUBLIC_HEX, sig, ts, Buffer.from('{"type":2}'))).toBe(false);
    expect(verifyDiscordRequest(PUBLIC_HEX, 'zz', ts, body)).toBe(false);

    expect((await t.interact({ type: 1 })).body).toEqual({ type: 1 });
    const other = generateKeyPairSync('ed25519').privateKey;
    expect((await t.interact({ type: 1 }, { signer: other })).status).toBe(401);
    expect((await t.interact({ type: 1 }, { age: 600 })).status).toBe(401);
  });

  it('obeys only the owner', async () => {
    const t = await setup();
    const out = await t.cmd('remind', { text: 'call Rahul tomorrow 10am' }, STRANGER);
    expect(out.body.data.content).toMatch(/only takes orders from its owner/);
    expect(out.body.data.flags).toBe(64);
    expect(t.reminders().list()).toHaveLength(0);
  });

  it('keeps the token out of status and posts to your DMs by default', async () => {
    const t = await setup();
    const s = t.bot.status();
    expect(s).toMatchObject({ configured: true, target: 'DM', bot: { name: 'Spidey Bot' } });
    expect(JSON.stringify(s)).not.toContain(TOKEN);
    expect(t.secrets.sealed.get('discord_bot')).not.toContain(TOKEN);
    await expect(t.bot.save({ botToken: 'short', userId: OWNER })).rejects.toThrow(/bot token/);
  });

  it('registers the slash commands', async () => {
    const t = await setup();
    expect(await t.bot.registerCommands()).toEqual(COMMANDS.map((c) => c.name));
    const put = t.discord.calls.find((c) => c.method === 'PUT')!;
    expect(put.path).toBe(`/applications/${APP}/commands`);
    expect(put.auth).toBe(`Bot ${TOKEN}`);
  });
});

describe('/remind and lists', () => {
  it('sets a reminder from plain text and echoes what it understood', async () => {
    const t = await setup();
    const out = await t.cmd('remind', { text: 'call Rahul tomorrow 10am every 20m', link: 'https://meet.example.com/abc', priority: 'high' });
    expect(out.body.type).toBe(4);
    expect(out.body.data.content).toContain('Reminder set: **call Rahul**');
    expect(out.body.data.content).toContain('due Wed 23 Dec 10:00 IST · nag every 20m');
    expect(buttons(out.body.data).map((b: any) => b.label)).toEqual(['Change interval', 'Cancel', 'meet.example.com']);
    const [r] = t.reminders().list();
    expect(r).toMatchObject({ text: 'call Rahul', priority: 'high', nagMinutes: 20, source: 'discord', links: [{ url: 'https://meet.example.com/abc' }] });

    const bad = await t.cmd('remind', { text: 'buy milk' });
    expect(bad.body.data.content).toMatch(/could not find a time/);
    const badLink = await t.cmd('remind', { text: 'x tomorrow 9am', link: 'javascript:alert(1)' });
    expect(badLink.body.data.content).toMatch(/only http and https/);
  });

  it('answers at once and edits the reply when AI has to read the text', async () => {
    const ai = {
      configured: () => true,
      json: async () => ({ understood: true, task: 'call Acme', date: '2026-12-25', time: '11:00', nag_minutes: 0, repeat_unit: 'none', repeat_every: 1, priority: 'unspecified' }),
    };
    const t = await setup({ ai });
    const out = await t.cmd('remind', { text: 'next friday 11 call Acme' });
    expect(out.body).toEqual({ type: 5 });
    const edit = t.discord.calls.find((c) => c.path === `/webhooks/${APP}/itok/messages/@original`)!;
    expect(edit.method).toBe('PATCH');
    expect(edit.auth).toBeNull(); // interaction token, not the bot token
    expect(edit.body.content).toContain('Fri 25 Dec 11:00 IST');
    expect(edit.body.content).toContain('read by AI');
  });

  it('lists today, overdue and the digest, and completes by autocomplete id', async () => {
    const t = await setup();
    const a = t.reminders().create({ text: 'overdue one', dueAt: new Date(T0 - 60 * MIN) });
    t.reminders().create({ text: 'later today', dueAt: new Date(T0 + 3 * 60 * MIN) });
    t.reminders().create({ text: 'next week', dueAt: new Date(T0 + 4 * 24 * 60 * MIN) });
    expect((await t.cmd('today')).body.data.content).toMatch(/Due today or overdue\*\* \(2\)/);
    expect((await t.cmd('overdue')).body.data.content).toContain('overdue one');
    expect((await t.cmd('digest')).body.data.content).toMatch(/Next 7 days\*\* \(1\)/);
    const ac = await t.interact({ type: 4, user: { id: OWNER }, data: { name: 'done', options: [{ name: 'reminder', value: 'overdue', focused: true }] } });
    expect(ac.body).toEqual({ type: 8, data: { choices: [{ name: expect.stringContaining('overdue one'), value: a.id }] } });
    expect((await t.cmd('done', { reminder: a.id })).body.data.content).toMatch(/Done/);
    expect(t.reminders().get(a.id).state).toBe('done');
  });
});

describe('nags and buttons', () => {
  it('posts one main message, edits it per nag, pings under it and deletes the old ping', async () => {
    const t = await setup();
    const r = t.reminders().create({ text: 'Send portfolio [now](https://evil.example)', dueAt: new Date(T0) });
    await t.reminders().tick();
    // First nag in a DM: the new main message notifies by itself, no ping.
    expect(t.discord.calls.map((c) => `${c.method} ${c.path}`)).toEqual([`POST /channels/${DM}/messages`]);
    const main = t.discord.calls[0]!.body;
    expect(main.content).toContain('Send portfolio \\[now\\]\\(https://evil.example\\)');
    expect(main.allowed_mentions).toEqual({ parse: [] });
    expect(buttons(main).map((b: any) => b.label)).toEqual(['Done', 'Seen', 'Snooze 1h', 'Snooze 3h', 'Tomorrow 9am', 'Stop nagging', 'Change interval', 'Cancel']);
    expect(t.reminders().get(r.id)).toMatchObject({ discordMessageId: 'm1', discordChannelId: DM, discordPingId: null });

    t.discord.calls.length = 0;
    t.advance(30 * MIN);
    await t.reminders().tick();
    expect(t.discord.calls.map((c) => `${c.method} ${c.path}`)).toEqual([`PATCH /channels/${DM}/messages/m1`, `POST /channels/${DM}/messages`]);
    expect(t.discord.calls[1]!.body).toMatchObject({ message_reference: { message_id: 'm1' }, allowed_mentions: { parse: [], users: [] } });
    expect(t.discord.calls[1]!.body.content).toContain('nag #2');
    expect(t.reminders().get(r.id).discordPingId).toBe('m2');

    t.discord.calls.length = 0;
    t.advance(30 * MIN);
    await t.reminders().tick();
    expect(t.discord.calls.map((c) => `${c.method} ${c.path}`)).toEqual([`PATCH /channels/${DM}/messages/m1`, `POST /channels/${DM}/messages`, `DELETE /channels/${DM}/messages/m2`]);
  });

  it('Done on the main message updates it in place, deletes the ping, and a second press changes nothing', async () => {
    const t = await setup();
    const r = t.reminders().create({ text: 'Reply to Acme', dueAt: new Date(T0) });
    await t.reminders().tick();
    t.advance(30 * MIN);
    await t.reminders().tick();
    const cur = t.reminders().get(r.id);
    const done = buttons(renderReminder(cur)).find((b: any) => b.label === 'Done').custom_id;
    t.discord.calls.length = 0;
    const out = await t.press(done, 'm1');
    expect(out.body.type).toBe(7);
    expect(out.body.data.content).toContain('✅ Done');
    expect(buttons(out.body.data)).toEqual([]);
    expect(t.discord.calls.map((c) => `${c.method} ${c.path}`)).toEqual([`DELETE /channels/${DM}/messages/m2`]); // no extra edit of the main message
    const again = await t.press(done, 'm1');
    expect(again.body.data.content).toContain('✅ Done');
    expect(t.reminders().get(r.id).state).toBe('done');
  });

  it('a slash command edits the main message; Change interval asks with a menu', async () => {
    const t = await setup();
    const r = t.reminders().create({ text: 'Prep interview', dueAt: new Date(T0) });
    await t.reminders().tick();
    t.discord.calls.length = 0;
    await t.cmd('snooze', { reminder: r.id, for: '1h' });
    expect(t.discord.calls[0]).toMatchObject({ method: 'PATCH', path: `/channels/${DM}/messages/m1` });
    expect(t.discord.calls[0]!.body.content).toContain('😴 Snoozed until Tue 22 Dec 11:00 IST');

    const k = `${r.id}:${Date.parse(t.reminders().get(r.id).dueAt).toString(36)}`;
    const menu = await t.press(`r:i:${k}`, 'm1');
    expect(menu.body.data.components[0].components[0].options.map((o: any) => o.value)).toContain('20');
    const set = await t.press(`r:iv:${k}`, 'eph', ['20']);
    expect(set.body).toEqual({ type: 7, data: { content: 'Nagging every 20m now.', components: [] } });
    expect(t.reminders().get(r.id).nagMinutes).toBe(20);
  });

  it('flags a link whose text names another site', async () => {
    const r = { id: 'rem_1', text: 'Assessment', dueAt: new Date(T0).toISOString(), state: 'nagging', nagMinutes: 30, nagCount: 1, priority: 'normal', repeat: null, links: [{ url: 'https://evil.example/x', label: 'hackerrank.com' }] };
    const msg = renderReminder(r);
    expect(msg.content).toContain('goes to evil.example: check before opening');
    expect(buttons(msg).at(-1)).toMatchObject({ style: 5, label: '⚠ evil.example', url: 'https://evil.example/x' });
  });
});
