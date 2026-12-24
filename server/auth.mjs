import { randomToken, sha256 } from './crypto.mjs';
import { HttpError, cookies } from './http.mjs';

/**
 * Who may call the server, and what each caller may do.
 *
 * Callers authenticate with an API key ("jh_..." in `Authorization: Bearer`).
 * Each agent gets its own key, so one can be revoked without touching the
 * others. Keys are stored only as SHA-256 and shown once at creation.
 *
 * The dashboard logs in once with an admin key and then uses an HttpOnly
 * cookie. The cookie is accepted only on same-origin requests, so a page on
 * another origin (even another localhost port, which browsers count as the
 * same "site") cannot ride it.
 *
 * Before any of that, every request passes checkRequest(): the Host header
 * must be one of ours (blocks DNS rebinding: evil.com resolving to 127.0.0.1)
 * and a browser Origin must be ours or an allowed extension (blocks any web
 * page you visit from calling 127.0.0.1:4777).
 */

export const SCOPES = ['jobs:read', 'jobs:write', 'mail:read', 'mail:draft', 'mail:send', 'mail:organize', 'discord:send', 'reminders', 'admin'];
export const SCOPE_HELP = {
  'jobs:read': 'read LinkedIn/WhatsApp posts, searches, applications',
  'jobs:write': 'store and edit job data (the extension needs this)',
  'mail:read': 'search and read mail, list labels',
  'mail:draft': 'create and edit drafts, draft replies',
  'mail:send': 'send mail and drafts (daily cap applies)',
  'mail:organize': 'labels, archive, read/unread, trash',
  'discord:send': 'post messages to your Discord channel (webhook set up in Settings)',
  reminders: 'create, list, snooze, complete and cancel reminders that nag you on Discord',
  admin: 'everything above, plus the dashboard: accounts, keys, audit, settings',
};
export const SESSION_COOKIE = 'jh_session';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const KEY_NAME = /^[a-z0-9][a-z0-9._-]{0,39}$/i;
const EMAIL = /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/;

export function hasScope(principal, scope) {
  return Boolean(principal) && (principal.scopes.includes('admin') || principal.scopes.includes(scope));
}

export function requireScope(principal, scope) {
  if (!hasScope(principal, scope)) throw new HttpError(403, `this API key lacks the "${scope}" scope`);
}

export function canUseAccount(principal, email) {
  return principal.accounts.includes('*') || principal.accounts.includes(String(email).toLowerCase());
}

/** Normalise and validate the editable fields of a key. Throws HttpError(400). */
export function cleanKeyFields({ name, scopes, accounts, sendDailyCap, recipientRules }) {
  if (typeof name !== 'string' || !KEY_NAME.test(name)) {
    throw new HttpError(400, 'name: 1-40 letters, digits, ".", "_" or "-" (it becomes the Gmail label AI/<name>)');
  }
  if (!Array.isArray(scopes) || scopes.length === 0) throw new HttpError(400, `scopes: pick at least one of ${SCOPES.join(', ')}`);
  const bad = scopes.filter((s) => !SCOPES.includes(s));
  if (bad.length) throw new HttpError(400, `unknown scopes: ${bad.join(', ')}`);
  const accs = (accounts ?? ['*']).map((a) => String(a).trim().toLowerCase()).filter(Boolean);
  if (accs.length === 0) throw new HttpError(400, 'accounts: list emails, or "*" for all');
  for (const a of accs) if (a !== '*' && !EMAIL.test(a)) throw new HttpError(400, `accounts: "${a}" is not an email`);
  if (sendDailyCap !== undefined && sendDailyCap !== null && !(Number.isInteger(sendDailyCap) && sendDailyCap >= 0)) {
    throw new HttpError(400, 'sendDailyCap must be a whole number (0 = no sending) or empty for the default');
  }
  const rules = { allow: cleanRules(recipientRules?.allow), block: cleanRules(recipientRules?.block) };
  return { name, scopes: [...new Set(scopes)], accounts: accs.includes('*') ? ['*'] : [...new Set(accs)], sendDailyCap: sendDailyCap ?? null, recipientRules: rules };
}

function cleanRules(list) {
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list)) throw new HttpError(400, 'recipientRules.allow/block must be arrays');
  return list.map((r) => String(r).trim().toLowerCase()).filter(Boolean);
}

/**
 * @param {{ secrets: ReturnType<typeof import('./secrets.mjs').createSecretStore>, config: ReturnType<typeof import('./config.mjs').loadConfig> }} deps
 */
export function createAuth({ secrets, config }) {
  const allowedHosts = new Set(config.allowedHosts.map((h) => h.toLowerCase()));
  const selfOrigins = new Set([...allowedHosts].flatMap((h) => [`http://${h}`, `https://${h}`]));
  selfOrigins.add(new URL(config.publicUrl).origin);
  const secureCookie = config.publicUrl.startsWith('https://');

  const isExtensionOrigin = (origin) =>
    config.extensionOrigins.some((pattern) => (pattern.endsWith('*') ? origin.startsWith(pattern.slice(0, -1)) : origin === pattern));

  const toPrincipal = (key, kind) => ({
    kind,
    keyId: key.id,
    name: key.name,
    scopes: key.scopes,
    accounts: key.accounts,
    sendDailyCap: key.sendDailyCap,
    recipientRules: key.recipientRules,
  });

  function principalFromKey(raw) {
    if (typeof raw !== 'string' || !raw.startsWith('jh_')) return null;
    const key = secrets.keys.byHash(sha256(raw));
    if (!key) return null;
    secrets.keys.touch(key.id);
    return toPrincipal(key, 'key');
  }

  function principalFromSession(token) {
    if (!token) return null;
    const session = secrets.sessions.get(sha256(token));
    if (!session) return null;
    const key = secrets.keys.get(session.key_id);
    // Revoking the admin key ends its dashboard sessions too.
    if (!key || key.revokedAt || !key.scopes.includes('admin')) return null;
    return toPrincipal(key, 'session');
  }

  return {
    /**
     * Host and Origin checks. Returns the origin to echo in CORS headers
     * (undefined when the caller is not a cross-origin browser page).
     */
    checkRequest(req) {
      const host = (req.headers.host ?? '').toLowerCase();
      if (!allowedHosts.has(host)) throw new HttpError(403, `host "${host}" is not allowed (add it to JOBHUNT_ALLOWED_HOSTS if it is yours)`);
      const origin = req.headers.origin;
      if (!origin || selfOrigins.has(origin)) return undefined;
      if (isExtensionOrigin(origin)) return origin;
      throw new HttpError(403, `origin "${origin}" is not allowed`);
    },

    /** Bearer key first, else the dashboard cookie on a same-origin request. Null when neither. */
    authenticate(req) {
      const header = req.headers.authorization ?? '';
      const bearer = /^Bearer\s+(\S+)$/i.exec(header)?.[1];
      if (bearer) return principalFromKey(bearer);
      const site = req.headers['sec-fetch-site'];
      if (site && site !== 'same-origin' && site !== 'none') return null;
      return principalFromSession(cookies(req)[SESSION_COOKIE]);
    },

    createKey(fields) {
      const clean = cleanKeyFields(fields);
      const key = `jh_${randomToken(32)}`;
      const record = secrets.keys.insert({ id: `key_${randomToken(6)}`, keyHash: sha256(key), prefix: key.slice(0, 9), ...clean });
      return { key, record };
    },
    updateKey(id, fields) {
      const existing = secrets.keys.get(id);
      if (!existing || existing.revokedAt) throw new HttpError(404, 'no such active key');
      return secrets.keys.update(id, cleanKeyFields({ ...existing, ...fields }));
    },
    revokeKey(id) {
      if (!secrets.keys.revoke(id)) throw new HttpError(404, 'no such active key');
    },
    listKeys: () => secrets.keys.list(),

    /** Dashboard login with an admin key. Returns the Set-Cookie header value. */
    login(rawKey) {
      const principal = principalFromKey(rawKey);
      if (!principal) throw new HttpError(401, 'unknown or revoked key');
      if (!principal.scopes.includes('admin')) throw new HttpError(403, 'the dashboard needs a key with the "admin" scope');
      const token = randomToken(32);
      secrets.sessions.create(sha256(token), principal.keyId, SESSION_TTL_MS);
      return {
        principal,
        cookie: `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_TTL_MS / 1000}${secureCookie ? '; Secure' : ''}`,
      };
    },
    logout(req) {
      const token = cookies(req)[SESSION_COOKIE];
      if (token) secrets.sessions.remove(sha256(token));
      return `${SESSION_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secureCookie ? '; Secure' : ''}`;
    },
  };
}
