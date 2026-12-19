import { closeSync, mkdirSync, openSync, rmSync, writeSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sha256Hex } from './attachments.mjs';
import { HttpError } from './http.mjs';

/**
 * Saving mail attachments to disk (MCP download_attachment, through mail.mjs).
 *
 * The file is untrusted: it is written once, mode 600, into one fixed folder,
 * and never opened, unpacked or run. Its name comes from the sender, so it is
 * cleaned first (no folders, no "..", no leading dot, no control or bidi
 * characters), and a name that is taken gets -1, -2, ... instead of
 * overwriting.
 */

/** Gmail's own limit for a received attachment. */
export const MAX_DOWNLOAD_BYTES = 25 * 1024 * 1024;

/** Linux allows 255 bytes per name; leave room for -NNN. */
const MAX_NAME_BYTES = 200;

/** ~/Downloads/job-hunt-attachments unless JOBHUNT_DOWNLOADS_DIR says otherwise. */
export function defaultDownloadsDir(env = process.env) {
  return env.JOBHUNT_DOWNLOADS_DIR ? path.resolve(env.JOBHUNT_DOWNLOADS_DIR) : path.join(os.homedir(), 'Downloads', 'job-hunt-attachments');
}

/** A file name that is safe to create inside one folder. Never empty. */
export function safeFileName(name) {
  let s = String(name ?? '')
    .normalize('NFC')
    .replace(/[\p{Cc}\p{Cf}]/gu, '') // control characters, and format characters such as right-to-left override
    .replace(/[/\\]/g, '_')
    .replace(/[<>:"|?*]/g, '_') // not allowed on Windows
    .replace(/\.{2,}/g, '.')
    .replace(/^[\s.]+/, '')
    .replace(/[\s.]+$/, '');
  if (!s) s = 'attachment';
  if (Buffer.byteLength(s) > MAX_NAME_BYTES) {
    // Count UTF-8 bytes (a Japanese or emoji name is 3-4 bytes a character) and cut whole code points only.
    const ext = [...path.extname(s)].slice(0, 20).join('');
    const stem = [...s.slice(0, s.length - path.extname(s).length)];
    while (stem.length && Buffer.byteLength(stem.join('') + ext) > MAX_NAME_BYTES) stem.pop();
    s = (stem.join('') || 'attachment') + ext;
  }
  return s;
}

/**
 * Write `data` as a new file in `dir` (created if missing). Never overwrites:
 * "a.pdf" taken means "a-1.pdf", then "a-2.pdf". The exclusive open ('wx')
 * also refuses an existing symlink, so nothing outside `dir` is written.
 * Returns { path, filename, size, sha256 }.
 */
export function saveDownload(dir, name, data) {
  if (!Buffer.isBuffer(data)) throw new TypeError('data must be a Buffer');
  if (data.length > MAX_DOWNLOAD_BYTES) throw new HttpError(413, `attachment larger than ${MAX_DOWNLOAD_BYTES / 1024 / 1024} MB`);
  const root = path.resolve(dir);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const clean = safeFileName(name);
  const ext = path.extname(clean);
  const stem = clean.slice(0, clean.length - ext.length) || 'attachment';
  for (let n = 0; n < 1000; n++) {
    const filename = n === 0 ? clean : `${stem}-${n}${ext}`;
    const full = path.join(root, filename);
    if (path.dirname(full) !== root) throw new HttpError(400, `unsafe file name "${filename}"`);
    let fd;
    try {
      fd = openSync(full, 'wx', 0o600);
    } catch (err) {
      if (err.code === 'EEXIST') continue;
      throw err;
    }
    try {
      for (let off = 0; off < data.length; ) off += writeSync(fd, data, off);
    } catch (err) {
      closeSync(fd);
      rmSync(full, { force: true });
      throw err;
    }
    closeSync(fd);
    return { path: full, filename, size: data.length, sha256: sha256Hex(data) };
  }
  throw new HttpError(409, `too many files named like "${clean}" in ${root}`);
}
