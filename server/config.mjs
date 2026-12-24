import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultDownloadsDir } from './downloads.mjs';

/**
 * Every setting the server reads from the environment, in one place, so the
 * same code runs on this laptop now and on a server later with different env.
 *
 *   HOST                       bind address (127.0.0.1). Anything else (0.0.0.0 in a container with no
 *                              published ports, behind a TLS proxy) needs the settings deploymentProblems() lists
 *   PORT                       4777
 *   PUBLIC_URL                 the URL a browser uses to reach the server (OAuth redirect, dashboard)
 *   JOBHUNT_DB                 job data SQLite file (server/data/jobhunt.sqlite)
 *   JOBHUNT_SAMPLES            page samples folder (server/data/samples)
 *   JOBHUNT_SECRETS_DIR        Gmail tokens, API keys, audit log, master key. Outside the repo
 *                              and outside OneDrive by default: %LOCALAPPDATA%\jobhunt on Windows
 *   JOBHUNT_MASTER_KEY         base64 32-byte key that encrypts Gmail tokens (else master.key in the secrets dir)
 *   JOBHUNT_MASTER_KEY_FILE    file holding that key, e.g. outside the data disk on a VM. A systemd
 *                              credential named jobhunt-master-key ($CREDENTIALS_DIRECTORY) is used too
 *   JOBHUNT_BACKUP_DIR         encrypted daily backups (default <secrets dir>/backups)
 *   JOBHUNT_EXTENSION_ORIGINS  comma list of browser origins allowed to call the API (chrome-extension://*)
 *   JOBHUNT_ALLOWED_HOSTS      extra Host header values to accept (DNS-rebinding guard)
 *   JOBHUNT_ATTACHMENTS_DIR    the only folder mail attachments may come from (unset = attachments off)
 *   JOBHUNT_DOWNLOADS_DIR      the only folder download_attachment saves received attachments to (~/Downloads/job-hunt-attachments;
 *                              on a server with a non-loopback HOST: server/data/downloads, the persisted volume)
 *   GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET   else google-client.json in the secrets dir
 *
 * `npm run server` also reads a git-ignored .env in the repo root (--env-file-if-exists), so
 * these can live there instead of being typed on every start.
 */
const here = path.dirname(fileURLToPath(import.meta.url));

export function defaultSecretsDir(env = process.env, platform = process.platform) {
  if (platform === 'win32') return path.join(env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'), 'jobhunt');
  return path.join(env.XDG_CONFIG_HOME ?? path.join(os.homedir(), '.config'), 'jobhunt');
}

const list = (value) =>
  (value ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

/** Google OAuth client: env first, else the JSON file Google Cloud Console downloads. */
export function loadGoogleClient(env, secretsDir) {
  if (env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET) {
    return { clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET, source: 'env' };
  }
  const file = path.join(secretsDir, 'google-client.json');
  if (!existsSync(file)) return undefined;
  const json = JSON.parse(readFileSync(file, 'utf8'));
  const c = json.web ?? json.installed ?? json;
  if (!c.client_id || !c.client_secret) throw new Error(`${file} has no client_id/client_secret`);
  return { clientId: c.client_id, clientSecret: c.client_secret, source: file };
}

/** JOBHUNT_MASTER_KEY_FILE, else the systemd credential if the unit passes one (LoadCredential=jobhunt-master-key:...). */
function masterKeyFile(env) {
  if (env.JOBHUNT_MASTER_KEY_FILE) return path.resolve(env.JOBHUNT_MASTER_KEY_FILE);
  if (env.CREDENTIALS_DIRECTORY) {
    const file = path.join(env.CREDENTIALS_DIRECTORY, 'jobhunt-master-key');
    if (existsSync(file)) return file;
  }
  return undefined;
}

export function loadConfig(env = process.env) {
  const port = Number(env.PORT ?? 4777);
  const host = env.HOST ?? '127.0.0.1';
  const publicUrl = (env.PUBLIC_URL ?? `http://127.0.0.1:${port}`).replace(/\/+$/, '');
  const dataDir = path.join(here, 'data');
  const secretsDir = env.JOBHUNT_SECRETS_DIR ?? defaultSecretsDir(env);
  const publicHost = new URL(publicUrl).host;

  return {
    host,
    port,
    publicUrl,
    dataDir,
    dbPath: env.JOBHUNT_DB ?? path.join(dataDir, 'jobhunt.sqlite'),
    samplesDir: env.JOBHUNT_SAMPLES ?? path.join(dataDir, 'samples'),
    secretsDir,
    secretsDbPath: path.join(secretsDir, 'secrets.sqlite'),
    masterKey: env.JOBHUNT_MASTER_KEY,
    masterKeyFile: masterKeyFile(env),
    backupDir: env.JOBHUNT_BACKUP_DIR ? path.resolve(env.JOBHUNT_BACKUP_DIR) : path.join(secretsDir, 'backups'),
    extensionOrigins: env.JOBHUNT_EXTENSION_ORIGINS ? list(env.JOBHUNT_EXTENSION_ORIGINS) : ['chrome-extension://*'],
    allowedHosts: [...new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`, publicHost, ...list(env.JOBHUNT_ALLOWED_HOSTS)])],
    attachmentsDir: env.JOBHUNT_ATTACHMENTS_DIR ? path.resolve(env.JOBHUNT_ATTACHMENTS_DIR) : undefined,
    // On a server (non-loopback HOST) only server/data is a persisted volume, so downloads go there.
    downloadsDir: env.JOBHUNT_DOWNLOADS_DIR || LOOPBACK.has(host) ? defaultDownloadsDir(env) : path.join(dataDir, 'downloads'),
    webDir: path.join(here, 'web'),
    google: loadGoogleClient(env, secretsDir),
    googleRedirectUri: `${publicUrl}/auth/google/callback`,
    // The Discord bot's application (Developer Portal > General Information). Neither is a secret:
    // the public key only checks Discord's signatures. The bot token is sealed (npm run discord -- set-bot).
    discord: { applicationId: env.DISCORD_APPLICATION_ID?.trim() || undefined, publicKey: env.DISCORD_PUBLIC_KEY?.trim() || undefined },
  };
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1']);

/**
 * A HOST other than loopback means the server is on a box (e.g. the temp-box
 * container, HOST=0.0.0.0 behind Caddy and Cloudflare). Then it must not fall
 * back to the laptop defaults: a master.key next to the data it encrypts, any
 * extension origin, or a session cookie without Secure. Returns what is wrong;
 * index.mjs refuses to start when the list is not empty.
 */
export function deploymentProblems(config, env = process.env) {
  if (LOOPBACK.has(config.host)) return [];
  const problems = [];
  if (!config.masterKey && !config.masterKeyFile) problems.push('set JOBHUNT_MASTER_KEY or JOBHUNT_MASTER_KEY_FILE (a master.key next to secrets.sqlite does not protect it)');
  if (!env.JOBHUNT_EXTENSION_ORIGINS || config.extensionOrigins.some((o) => o.includes('*'))) problems.push('set JOBHUNT_EXTENSION_ORIGINS to your exact extension origin(s), e.g. chrome-extension://<id>, without "*"');
  if (!config.publicUrl.startsWith('https://')) problems.push('set PUBLIC_URL to the https:// address browsers use');
  return problems;
}

/** Folders that sync to someone's cloud. Secrets there would be uploaded. */
export function looksSynced(dir) {
  return /[\\/](OneDrive|Dropbox|Google Drive|iCloud Drive)[^\\/]*[\\/]/i.test(dir + path.sep);
}
