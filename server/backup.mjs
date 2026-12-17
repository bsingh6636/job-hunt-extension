import { chmodSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openBytes, sealBytes } from './crypto.mjs';

/**
 * Encrypted daily backups of both SQLite files (job data and secrets).
 *
 * How: `VACUUM INTO` makes a consistent copy while the server keeps writing
 * (WAL), through a separate read-only connection, so the stores are untouched.
 * The copy is encrypted with AES-256-GCM under a key derived from the master
 * key (crypto.mjs deriveKey "backup"), written as
 * `<name>-<YYYYMMDD-HHMMSS>.sqlite.enc` with mode 0600, and the plain copy is
 * deleted. The newest `backupKeep` per database are kept (setting, default 7).
 *
 * Why encrypted: the secrets file holds the audit log, mail subjects and
 * snippets in plain text, and backups are what tends to get copied to other
 * disks and clouds. The catch: a backup is only as recoverable as the master
 * key. Keep a copy of master.key somewhere safe and separate (a password
 * manager), never next to the backups.
 *
 * Restore: `npm run backup -- decrypt <file.sqlite.enc> <out.sqlite>`.
 *
 * With `offsite` (offsite.mjs, JOBHUNT_S3_*), every run also copies the new backups and all
 * data files (attachments, samples, manual), encrypted, to S3-compatible storage (Cloudflare R2).
 */

const DAY = 24 * 60 * 60 * 1000;
const FILE_RE = /^(?<name>[a-z]+)-(?<stamp>\d{8}-\d{6})\.sqlite\.enc$/;

const stampOf = (d) => d.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);

/** Decrypt one backup file to a plain SQLite file. */
export function decryptBackup(key, file, out) {
  writeFileSync(out, openBytes(key, readFileSync(file)), { mode: 0o600, flag: 'wx' });
}

/**
 * @param {{
 *   sources: { name: string, path: string }[],
 *   dir: string,
 *   key: Buffer,
 *   secrets: ReturnType<typeof import('./secrets.mjs').createSecretStore>,
 *   onRun?: (result: { ok: boolean, at: string, files: string[], error?: string }) => unknown,
 *   now?: () => Date,
 *   log?: (line: string) => void,
 * }} deps
 */
export function createBackups({ sources, dir, key, secrets, onRun, offsite, now = () => new Date(), log = () => {} }) {
  let timer;
  let running = false;
  let lastRun = null;

  /** Backup files, newest first. */
  function list() {
    let names = [];
    try {
      names = readdirSync(dir);
    } catch {
      return [];
    }
    return names
      .map((file) => ({ file, m: FILE_RE.exec(file) }))
      .filter((x) => x.m)
      .map(({ file, m }) => ({ file, name: m.groups.name, stamp: m.groups.stamp, bytes: statSync(path.join(dir, file)).size }))
      .sort((a, b) => b.stamp.localeCompare(a.stamp));
  }

  function prune(keep) {
    const seen = new Map();
    for (const f of list()) {
      const n = (seen.get(f.name) ?? 0) + 1;
      seen.set(f.name, n);
      if (n > keep) rmSync(path.join(dir, f.file), { force: true });
    }
  }

  function backupOne(source, stamp) {
    const plain = path.join(dir, `.tmp-${source.name}-${stamp}.sqlite`);
    const out = path.join(dir, `${source.name}-${stamp}.sqlite.enc`);
    rmSync(plain, { force: true });
    try {
      const db = new DatabaseSync(source.path, { readOnly: true });
      try {
        db.prepare('VACUUM INTO ?').run(plain);
      } finally {
        db.close();
      }
      chmodSync(plain, 0o600);
      writeFileSync(out, sealBytes(key, readFileSync(plain)), { mode: 0o600 });
    } finally {
      rmSync(plain, { force: true });
    }
    return out;
  }

  async function runNow() {
    if (running) return { ok: false, at: now().toISOString(), files: [], error: 'a backup is already running', skipped: true };
    running = true;
    const at = now();
    const result = { ok: true, at: at.toISOString(), files: [] };
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      chmodSync(dir, 0o700);
      const stamp = stampOf(at);
      for (const s of sources) result.files.push(path.basename(backupOne(s, stamp)));
      prune(Math.max(secrets.settings.get().backupKeep, 1));
      log(`backup: wrote ${result.files.join(', ')}`);
      if (offsite) {
        // The local backup is done; an offsite failure still fails the run, so the backup alert fires.
        try {
          result.offsite = await offsite.sync(result.files);
        } catch (err) {
          result.ok = false;
          result.offsite = { error: err.message };
          result.error = `offsite upload failed: ${err.message}`;
          log(`backup: ${result.error}`);
        }
      }
    } catch (err) {
      result.ok = false;
      result.error = err.message;
      log(`backup failed: ${err.message}`);
    } finally {
      running = false;
      lastRun = result;
    }
    if (onRun) await Promise.resolve(onRun(result)).catch((err) => log(`backup: alert hook: ${err.message}`));
    return result;
  }

  /** Back up when the newest backup is a day old or there is none. Checked hourly. */
  async function maybeRun() {
    if (!(secrets.settings.get().backupKeep > 0)) return;
    const newest = list()[0];
    const newestAt = newest ? statSync(path.join(dir, newest.file)).mtimeMs : 0;
    if (now().getTime() - newestAt >= DAY) await runNow();
  }

  return {
    dir,
    list,
    runNow,
    maybeRun,
    status: () => ({ dir, enabled: secrets.settings.get().backupKeep > 0, offsite: offsite ? offsite.prefix : null, running, lastRun, files: list() }),
    start() {
      if (timer) return;
      // First check a minute after start (not during boot), then hourly.
      timer = setTimeout(function tick() {
        maybeRun().catch((err) => log(`backup: ${err.message}`));
        timer = setTimeout(tick, 60 * 60 * 1000);
        timer.unref?.();
      }, 60 * 1000);
      timer.unref?.();
    },
    stop() {
      clearTimeout(timer);
      timer = undefined;
    },
  };
}
