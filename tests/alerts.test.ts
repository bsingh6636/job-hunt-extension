// Telegram alerts, health alerts, encrypted backups, master key file, file permissions.
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createAlerts } from '../server/alerts.mjs';
import { createBackups, decryptBackup } from '../server/backup.mjs';
import { createSealer, deriveKey, loadMasterKey, openBytes, sealBytes } from '../server/crypto.mjs';
import { tightenPermissions } from '../server/harden.mjs';
import { createSecretStore } from '../server/secrets.mjs';
import { createTelegram } from '../server/telegram.mjs';

const TOKEN = '123456789:AAFakeTokenForTestsOnly_abcdefghijklmnop';
const posix = process.platform !== 'win32';

let dir = '';
let secrets: ReturnType<typeof createSecretStore>;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'jobhunt-alerts-'));
  secrets = createSecretStore(path.join(dir, 'secrets.sqlite'));
});
afterEach(() => {
  secrets.close();
  rmSync(dir, { recursive: true, force: true });
});

/** A fake Telegram Bot API. `fail` makes every call fail with Telegram's own error shape. */
function fakeTelegram() {
  const calls: { method: string; token: string; body: any }[] = [];
  const updates: any[] = [];
  let fail: string | null = null;
  const fetch = async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const [, botPart, method] = url.pathname.split('/');
    const token = botPart!.slice(3);
    const body = JSON.parse(String(init.body ?? '{}'));
    calls.push({ method: method!, token, body });
    const reply = (status: number, data: unknown) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
    if (token !== TOKEN) return reply(401, { ok: false, description: 'Unauthorized' });
    if (fail) return reply(400, { ok: false, description: `${fail} (token ${token})` });
    if (method === 'getMe') return reply(200, { ok: true, result: { id: 1, is_bot: true, username: 'jobhunt_test_bot' } });
    if (method === 'sendMessage') return reply(200, { ok: true, result: { message_id: calls.length } });
    if (method === 'getUpdates') return reply(200, { ok: true, result: updates });
    return reply(404, { ok: false, description: 'Not Found' });
  };
  return {
    fetch: fetch as unknown as typeof globalThis.fetch,
    calls,
    updates,
    sent: () => calls.filter((c) => c.method === 'sendMessage').map((c) => c.body.text as string),
    setFail: (f: string | null) => (fail = f),
  };
}

describe('master key and encrypted files', () => {
  it('reads the key from a file outside the secrets folder', () => {
    const key = randomBytes(32);
    const file = path.join(dir, 'elsewhere.key');
    writeFileSync(file, key.toString('base64'));
    expect(loadMasterKey({ dir: path.join(dir, 'secrets'), keyFile: file }).equals(key)).toBe(true);
    writeFileSync(file, 'short');
    expect(() => loadMasterKey({ dir, keyFile: file })).toThrow(/32-byte/);
  });

  it('seals whole files; the wrong key or a flipped byte fails', () => {
    const master = randomBytes(32);
    const key = deriveKey(master, 'backup');
    expect(key.equals(master)).toBe(false);
    expect(key.equals(deriveKey(master, 'other'))).toBe(false);
    const sealed = sealBytes(key, Buffer.from('SQLite format 3 data'));
    expect(sealed.includes(Buffer.from('SQLite'))).toBe(false);
    expect(openBytes(key, sealed).toString()).toBe('SQLite format 3 data');
    expect(() => openBytes(deriveKey(randomBytes(32), 'backup'), sealed)).toThrow(/wrong master key/);
    sealed[sealed.length - 1]! ^= 1;
    expect(() => openBytes(key, sealed)).toThrow(/wrong master key or the file is damaged/);
  });
});

describe('Telegram', () => {
  it('checks the token, stores it sealed, never shows it, and sends plain text to one chat', async () => {
    const tg = fakeTelegram();
    const telegram = createTelegram({ secrets, sealer: createSealer(randomBytes(32)), fetch: tg.fetch });
    expect(await telegram.send('hello')).toBe('not configured');

    await expect(telegram.save({ botToken: 'not-a-token', chatId: '1' })).rejects.toThrow(/does not look like a bot token/);
    await expect(telegram.save({ botToken: TOKEN, chatId: 'abc' })).rejects.toThrow(/chat id must be a number/);
    await expect(telegram.save({ botToken: '123456789:AAWrongTokenButRightShape_abcdefghijk' })).rejects.toThrow(/Unauthorized/);

    const status = await telegram.save({ botToken: TOKEN });
    expect(status).toMatchObject({ configured: true, chatId: '', botUsername: 'jobhunt_test_bot' });
    expect(JSON.stringify(status)).not.toContain(TOKEN);
    const raw = new DatabaseSync(secrets.path).prepare("SELECT value FROM sealed_values WHERE name = 'telegram'").get() as { value: string };
    expect(raw.value).not.toContain(TOKEN);
    expect(await telegram.send('no chat yet')).toBe('not configured');

    tg.updates.push(
      { update_id: 1, message: { chat: { id: 4242, type: 'private', first_name: 'Test', username: 'tester' }, text: '/start' } },
      { update_id: 2, message: { chat: { id: -100, type: 'group', title: 'Some group' }, text: 'hi' } },
    );
    // Groups are listed too, so a channel (health, sent, replies, failures) can go to a group or a forum topic.
    expect(await telegram.findChats()).toEqual([
      { chatId: '4242', name: 'Test', username: 'tester', type: 'private' },
      { chatId: '-100', name: 'Some group', username: null, type: 'group' },
    ]);

    // Changing only the chat id keeps the saved token.
    await telegram.save({ chatId: '4242' });
    expect(await telegram.send('<b>not html</b>')).toBe('ok');
    const msg = tg.calls.at(-1)!;
    expect(msg.body).toEqual({ chat_id: '4242', text: '<b>not html</b>', disable_web_page_preview: true });
    expect(msg.body.parse_mode).toBeUndefined();

    // Errors never carry the token, even when Telegram echoes it back.
    tg.setFail('Bad Request: chat not found');
    const failed = await telegram.send('x');
    expect(failed).toMatch(/^failed: .*chat not found/);
    expect(failed).not.toContain(TOKEN);
    expect(telegram.status().lastError).not.toContain(TOKEN);

    telegram.clear();
    expect(telegram.status().configured).toBe(false);
  });
});

describe('health alerts', () => {
  function setup() {
    let t = new Date('2026-11-17T10:00:00Z').getTime();
    const sent: string[] = [];
    const alerts = createAlerts({ secrets, telegram: { send: async (text: string) => (sent.push(text), 'ok') }, now: () => new Date(t) });
    secrets.accounts.save({ email: 'a@example.com', refreshToken: 'sealed' });
    return { alerts, sent, advance: (ms: number) => (t += ms) };
  }
  const fail = { at: '', events: 0, ok: [], errors: { 'a@example.com': 'Gmail 500: backend error' } };
  const good = { at: '', events: 0, ok: ['a@example.com'], errors: {} };

  it('alerts once after N failures in a row, then once on recovery', async () => {
    const { alerts, sent } = setup();
    await alerts.watchRun(fail);
    await alerts.watchRun(fail);
    expect(sent).toEqual([]);
    await alerts.watchRun(fail);
    await alerts.watchRun(fail);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatch(/a@example.com failed 3 times in a row: Gmail 500/);
    expect(alerts.status().open).toEqual(['failing: a@example.com']);
    await alerts.watchRun(good);
    await alerts.watchRun(good);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatch(/work again/);
    // A single failure after recovery does not alert.
    await alerts.watchRun(fail);
    expect(sent).toHaveLength(2);
  });

  it('alerts when an account needs reconnecting, and when it is back', async () => {
    const { alerts, sent } = setup();
    secrets.accounts.setStatus('a@example.com', 'needs_reauth', 'invalid_grant');
    await alerts.watchRun({ ...good, ok: [] });
    await alerts.watchRun({ ...good, ok: [] });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatch(/needs reconnecting/);
    secrets.accounts.setStatus('a@example.com', 'connected');
    await alerts.watchRun(good);
    expect(sent[1]).toMatch(/connected again/);
  });

  it('alerts when no check has succeeded for the stale window, even without a poll', async () => {
    const { alerts, sent, advance } = setup();
    await alerts.watchRun(good);
    advance(23 * 60 * 60 * 1000);
    await alerts.tick();
    expect(sent).toEqual([]);
    advance(60 * 60 * 1000);
    await alerts.tick();
    await alerts.tick();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatch(/no successful Gmail check for a@example.com in 24 h/);
    // Polling switched off on purpose: no stale alerts.
    secrets.settings.set({ pollSeconds: 0 });
    const quiet = setup();
    quiet.advance(48 * 60 * 60 * 1000);
    await quiet.alerts.tick();
    expect(quiet.sent).toEqual([]);
  });

  it('alerts on a failed backup once, and on the next good one', async () => {
    const { alerts, sent } = setup();
    await alerts.backupRun({ ok: false, error: 'disk full' });
    await alerts.backupRun({ ok: false, error: 'disk full' });
    await alerts.backupRun({ ok: true });
    expect(sent).toEqual(['Job Hunt server: backup failed: disk full', 'Job Hunt server: backups work again.']);
  });

  it('records alerts without Telegram', async () => {
    const alerts = createAlerts({ secrets });
    expect(await alerts.test()).toBe('not configured');
    expect(alerts.status().recent[0]).toMatchObject({ kind: 'test', delivery: 'not configured' });
  });
});

describe('encrypted backups', () => {
  it('backs up a live database, encrypts it, keeps the newest N', async () => {
    const dbPath = path.join(dir, 'job.sqlite');
    const db = new DatabaseSync(dbPath);
    db.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('secret row');");
    let t = new Date('2026-11-17T10:00:00Z').getTime();
    const key = deriveKey(randomBytes(32), 'backup');
    const results: any[] = [];
    const backups = createBackups({
      sources: [
        { name: 'jobhunt', path: dbPath },
        { name: 'secrets', path: secrets.path },
      ],
      dir: path.join(dir, 'backups'),
      key,
      secrets,
      now: () => new Date(t),
      onRun: (r) => results.push(r),
    });
    secrets.settings.set({ backupKeep: 2 });

    const first = await backups.runNow();
    expect(first.ok).toBe(true);
    expect(first.files).toEqual(['jobhunt-20261117-100000.sqlite.enc', 'secrets-20261117-100000.sqlite.enc']);
    const file = path.join(dir, 'backups', first.files[0]!);
    expect(readFileSync(file).includes(Buffer.from('secret row'))).toBe(false);
    if (posix) {
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(statSync(path.join(dir, 'backups')).mode & 0o777).toBe(0o700);
    }

    const out = path.join(dir, 'restored.sqlite');
    decryptBackup(key, file, out);
    const restored = new DatabaseSync(out);
    expect(restored.prepare('SELECT v FROM t').get()).toEqual({ v: 'secret row' });
    restored.close();

    for (const h of [1, 2]) {
      t += h * 60 * 60 * 1000;
      await backups.runNow();
    }
    expect(backups.list().map((f) => f.file)).toEqual([
      'jobhunt-20261117-130000.sqlite.enc',
      'secrets-20261117-130000.sqlite.enc',
      'jobhunt-20261117-110000.sqlite.enc',
      'secrets-20261117-110000.sqlite.enc',
    ]);
    expect(results.every((r) => r.ok)).toBe(true);

    const broken = createBackups({ sources: [{ name: 'gone', path: path.join(dir, 'missing', 'x.sqlite') }], dir: path.join(dir, 'backups'), key, secrets, onRun: (r) => results.push(r) });
    expect((await broken.runNow()).ok).toBe(false);
    expect(results.at(-1).error).toBeTruthy();
    db.close();
  });
});

describe.runIf(posix)('file permissions', () => {
  it('tightens secrets to owner-only and leaves stricter files alone', () => {
    const file = path.join(dir, 'secrets.sqlite');
    chmodSync(file, 0o644);
    writeFileSync(path.join(dir, 'master.key'), 'k', { mode: 0o400 });
    chmodSync(dir, 0o755);
    const fixed = tightenPermissions({ dirs: [dir], files: [file, path.join(dir, 'master.key'), path.join(dir, 'absent')] });
    expect(fixed.length).toBeGreaterThanOrEqual(2);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(path.join(dir, 'master.key')).mode & 0o777).toBe(0o400);
    expect(tightenPermissions({ dirs: [dir], files: [file] })).toEqual([]);
  });
});
