// Discord webhook sender: sealed URL, scope check, audit, no pings, splitting, MCP tools.
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createSealer } from '../server/crypto.mjs';
import { createDiscord, splitMessage } from '../server/discord.mjs';
import { toolDefinitions } from '../server/mcp.mjs';
import { createSecretStore } from '../server/secrets.mjs';

const ID = '123456789012345678';
const TOKEN = 'FakeWebhookTokenForTestsOnly_abcdefghijklmnopqrstuvwxyz0123';
const URL_OK = `https://discord.com/api/webhooks/${ID}/${TOKEN}`;

let dir = '';
let secrets: ReturnType<typeof createSecretStore>;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'jobhunt-discord-'));
  secrets = createSecretStore(path.join(dir, 'secrets.sqlite'));
});
afterEach(() => {
  secrets.close();
  rmSync(dir, { recursive: true, force: true });
});

/** A fake Discord webhook endpoint. `status` forces every call to answer with that HTTP status. */
function fakeDiscord() {
  const posts: any[] = [];
  const state = { status: 200 };
  const fetch = async (input: string | URL | Request, init: RequestInit = {}) => {
    const reply = (status: number, data: unknown) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
    if (state.status === 429) return reply(429, { message: 'You are being rate limited.', retry_after: 2.4 });
    if (state.status !== 200) return reply(state.status, { message: `bad thing near ${TOKEN}` });
    if (!String(input).startsWith(URL_OK)) return reply(404, { message: 'Unknown Webhook' });
    if ((init.method ?? 'GET') === 'GET') return reply(200, { id: ID, name: 'job-alerts', channel_id: '999' });
    const body = JSON.parse(String(init.body));
    posts.push(body);
    return reply(200, { id: String(posts.length) });
  };
  return { fetch: fetch as typeof globalThis.fetch, posts, state };
}

const agent = { keyId: 'k1', name: 'scout', scopes: ['discord:send'], accounts: ['*'] };
const mailOnly = { keyId: 'k2', name: 'mailer', scopes: ['mail:read', 'mail:send'], accounts: ['*'] };

describe('discord', () => {
  it('seals the webhook URL and never returns it', async () => {
    const fake = fakeDiscord();
    const discord = createDiscord({ secrets, sealer: createSealer(randomBytes(32)), fetch: fake.fetch });
    await expect(discord.save({ webhookUrl: 'https://evil.example.com/api/webhooks/1/x' })).rejects.toThrow(/not a Discord webhook/);
    const status = await discord.save({ webhookUrl: URL_OK });
    expect(status).toMatchObject({ configured: true, name: 'job-alerts', channelId: '999', webhookId: ID });
    expect(JSON.stringify(status)).not.toContain(TOKEN);
    expect(secrets.sealed.get('discord')).not.toContain(TOKEN);
  });

  it('sends with the key scope, no pings, key name as display name, and audits', async () => {
    const fake = fakeDiscord();
    const discord = createDiscord({ secrets, sealer: createSealer(randomBytes(32)), fetch: fake.fetch });
    await expect(discord.sendAs(agent, 'rest', { content: 'hi' })).rejects.toMatchObject({ status: 503 });
    await discord.save({ webhookUrl: URL_OK });
    await expect(discord.sendAs(mailOnly, 'rest', { content: 'hi' })).rejects.toMatchObject({ status: 403 });
    const r = await discord.sendAs(agent, 'mcp', { content: '@everyone new job at Acme', silent: true });
    expect(r).toMatchObject({ ok: true, parts: 1, messageIds: ['1'], channelId: '999' });
    expect(fake.posts[0]).toEqual({ content: '@everyone new job at Acme', username: 'scout', allowed_mentions: { parse: [] }, flags: 4096 });
    await discord.sendAs({ ...agent, name: 'discord-bot' }, 'rest', { content: 'x' });
    expect(fake.posts[1].username).toBe('bot');
    await expect(discord.sendAs(agent, 'rest', { content: '   ' })).rejects.toMatchObject({ status: 400 });
    const audit = secrets.audit.list({ action: 'discord_send' });
    expect(audit.map((a: any) => a.ok)).toEqual([false, true, true, false]);
    expect(audit[2]).toMatchObject({ key_name: 'scout', via: 'mcp', target: 'job-alerts' });
  });

  it('splits long text and keeps the token out of errors', async () => {
    const fake = fakeDiscord();
    const discord = createDiscord({ secrets, sealer: createSealer(randomBytes(32)), fetch: fake.fetch });
    await discord.save({ webhookUrl: URL_OK });
    const long = Array.from({ length: 300 }, (_, i) => `line ${i} ${'x'.repeat(10)}`).join('\n');
    const r = await discord.send({ content: long });
    expect(r.parts).toBe(fake.posts.length);
    expect(fake.posts.every((p) => p.content.length <= 2000)).toBe(true);
    expect(fake.posts.map((p) => p.content).join('\n')).toBe(long);
    await expect(discord.send({ content: 'x'.repeat(8001) })).rejects.toThrow(/at most 8000/);
    fake.state.status = 400;
    const err = await discord.send({ content: 'x' }).catch((e) => e);
    expect(err.message).not.toContain(TOKEN);
    expect(discord.status().lastError).not.toContain(TOKEN);
    fake.state.status = 429;
    await expect(discord.send({ content: 'x' })).rejects.toThrow(/rate limit: try again in 3 s/);
    fake.state.status = 404;
    await expect(discord.send({ content: 'x' })).rejects.toThrow(/does not exist/);
  });

  it('splitMessage prefers line breaks', () => {
    expect(splitMessage('short')).toEqual(['short']);
    expect(splitMessage(`${'a'.repeat(15)}\n${'b'.repeat(10)}`, 20)).toEqual(['a'.repeat(15), 'b'.repeat(10)]);
    expect(splitMessage('c'.repeat(45), 20)).toEqual(['c'.repeat(20), 'c'.repeat(20), 'c'.repeat(5)]);
  });

  it('MCP shows the Discord tools only to keys with discord:send', () => {
    const discord = createDiscord({ secrets, sealer: createSealer(randomBytes(32)), fetch: fakeDiscord().fetch });
    const names = (p: any) => toolDefinitions({} as any, p, { discord }).map((t) => t.name);
    expect(names(agent)).toEqual(['send_discord_message', 'discord_status']);
    expect(names(mailOnly)).not.toContain('send_discord_message');
    expect(names({ scopes: ['admin'], accounts: ['*'] })).toContain('send_discord_message');
  });
});
