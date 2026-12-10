import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/**
 * Encryption for Gmail refresh tokens at rest. A refresh token is a long-lived
 * login to a Gmail account, so the SQLite file alone must not be enough to use
 * it: the key lives in a separate file (or env var on a server).
 */

export const sha256 = (text) => createHash('sha256').update(text).digest('hex');
export const randomToken = (bytes = 32) => randomBytes(bytes).toString('base64url');

/** Constant-time string compare, for secrets. */
export function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * The 32-byte master key, from the first of:
 *   1. `envKey` (JOBHUNT_MASTER_KEY, base64)
 *   2. `keyFile` (JOBHUNT_MASTER_KEY_FILE, or a systemd credential), so on a VM
 *      the key can live outside the data folder (see docs/GMAIL_SETUP.md)
 *   3. `<dir>/master.key`, created on first use
 * Losing the key means reconnecting every Gmail account and losing every backup.
 */
/** @param {{ dir: string, envKey?: string, keyFile?: string }} opts */
export function loadMasterKey({ dir, envKey, keyFile }) {
  if (envKey) {
    const key = Buffer.from(envKey, 'base64');
    if (key.length !== 32) throw new Error('JOBHUNT_MASTER_KEY must be 32 bytes, base64 encoded');
    return key;
  }
  if (keyFile) {
    const key = Buffer.from(readFileSync(keyFile, 'utf8').trim(), 'base64');
    if (key.length !== 32) throw new Error(`${keyFile} is not a 32-byte base64 key`);
    return key;
  }
  const file = path.join(dir, 'master.key');
  if (!existsSync(file)) {
    mkdirSync(dir, { recursive: true });
    // mode is honoured on Linux/macOS; on Windows the folder's ACL (your user profile) protects it.
    writeFileSync(file, randomBytes(32).toString('base64'), { mode: 0o600, flag: 'wx' });
  }
  const key = Buffer.from(readFileSync(file, 'utf8').trim(), 'base64');
  if (key.length !== 32) throw new Error(`${file} is not a 32-byte base64 key`);
  return key;
}

/** AES-256-GCM. Output: "v1." + base64url(iv | tag | ciphertext). GCM's tag makes tampering fail loudly. */
export function createSealer(key) {
  return {
    seal(plaintext) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const body = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
      return `v1.${Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64url')}`;
    },
    open(sealed) {
      if (typeof sealed !== 'string' || !sealed.startsWith('v1.')) throw new Error('not a sealed value');
      const raw = Buffer.from(sealed.slice(3), 'base64url');
      const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
      decipher.setAuthTag(raw.subarray(12, 28));
      return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
    },
  };
}

/**
 * A separate key for one purpose (e.g. "backup"), derived from the master key,
 * so a bug in one use cannot be turned against another.
 */
export const deriveKey = (master, purpose) => Buffer.from(hkdfSync('sha256', master, Buffer.alloc(0), `jobhunt:${purpose}:v1`, 32));

const FILE_MAGIC = Buffer.from('JHE1');

/** Whole-file AES-256-GCM: "JHE1" | iv | tag | ciphertext. For backups. */
export function sealBytes(key, plain) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(FILE_MAGIC);
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([FILE_MAGIC, iv, cipher.getAuthTag(), body]);
}

export function openBytes(key, sealed) {
  if (sealed.length < 32 || !sealed.subarray(0, 4).equals(FILE_MAGIC)) throw new Error('not an encrypted Job Hunt file');
  const decipher = createDecipheriv('aes-256-gcm', key, sealed.subarray(4, 16));
  decipher.setAAD(FILE_MAGIC);
  decipher.setAuthTag(sealed.subarray(16, 32));
  try {
    return Buffer.concat([decipher.update(sealed.subarray(32)), decipher.final()]);
  } catch {
    throw new Error('cannot decrypt: wrong master key or the file is damaged');
  }
}
