import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/**
 * The secrets database: connected Gmail accounts (refresh tokens sealed with
 * crypto.mjs), agent API keys (only their SHA-256), dashboard sessions, the
 * audit log and broker settings.
 *
 * It is a separate file from jobhunt.sqlite on purpose: job data may sit in a
 * synced folder and is served by generic CRUD routes; secrets must not be
 * either. Default location: %LOCALAPPDATA%\jobhunt\secrets.sqlite.
 */

/** Actions that send mail; the daily cap counts these. */
export const SEND_ACTIONS = ['send', 'send_draft', 'reply_send'];

export const DEFAULT_BROKER_SETTINGS = {
  /** Stop every send at once (dashboard switch). Reads and drafts still work. */
  sendPaused: false,
  /** Sends per key per account per rolling 24 hours, when the key sets no cap of its own. */
  defaultSendCap: 50,
  /** Put "AI/<key name>" on every message an agent sends, so Gmail shows who sent it. */
  labelSent: true,
};

const iso = (d) => d.toISOString();
const json = (v) => (v === undefined || v === null ? null : JSON.stringify(v));
const parseJson = (s, fallback) => (s === null || s === undefined ? fallback : JSON.parse(s));

/**
 * @param {string} dbPath
 * @param {{ now?: () => Date }} [options]
 */
export function createSecretStore(dbPath, { now = () => new Date() } = {}) {
  mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS gmail_accounts (
      email         TEXT PRIMARY KEY,
      status        TEXT NOT NULL,          -- connected | needs_reauth
      refresh_token TEXT,                   -- sealed, see crypto.mjs
      scope         TEXT,
      history_id    TEXT,
      last_error    TEXT,
      created_at    TEXT NOT NULL,
      updated_at    TEXT NOT NULL,
      last_used_at  TEXT
    );
    CREATE TABLE IF NOT EXISTS api_keys (
      id              TEXT PRIMARY KEY,
      name            TEXT NOT NULL,
      key_hash        TEXT NOT NULL UNIQUE,  -- sha256 of the key; the key itself is shown once
      prefix          TEXT NOT NULL,         -- first characters, to recognise a key in lists
      scopes          TEXT NOT NULL,         -- JSON array
      accounts        TEXT NOT NULL,         -- JSON array of emails, ["*"] = all
      send_daily_cap  INTEGER,               -- null = settings.defaultSendCap
      recipient_rules TEXT,                  -- JSON { allow: [], block: [] }
      created_at      TEXT NOT NULL,
      last_used_at    TEXT,
      revoked_at      TEXT
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      key_id     TEXT NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS audit (
      id       INTEGER PRIMARY KEY AUTOINCREMENT,
      at       TEXT NOT NULL,
      key_id   TEXT,
      key_name TEXT,
      via      TEXT,                          -- rest | mcp | dashboard
      account  TEXT,
      action   TEXT NOT NULL,
      target   TEXT,
      ok       INTEGER NOT NULL,
      error    TEXT,
      detail   TEXT                           -- JSON
    );
    CREATE INDEX IF NOT EXISTS audit_at ON audit(at);
    CREATE INDEX IF NOT EXISTS audit_sends ON audit(key_id, account, action, at);
    CREATE TABLE IF NOT EXISTS settings (
      name  TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);

  const stmts = {
    accountList: db.prepare('SELECT * FROM gmail_accounts ORDER BY created_at'),
    accountGet: db.prepare('SELECT * FROM gmail_accounts WHERE email = ?'),
    accountUpsert: db.prepare(`
      INSERT INTO gmail_accounts (email, status, refresh_token, scope, history_id, last_error, created_at, updated_at)
      VALUES (?, 'connected', ?, ?, ?, NULL, ?, ?)
      ON CONFLICT(email) DO UPDATE SET status = 'connected', refresh_token = excluded.refresh_token, scope = excluded.scope,
        history_id = COALESCE(excluded.history_id, history_id), last_error = NULL, updated_at = excluded.updated_at
    `),
    accountStatus: db.prepare('UPDATE gmail_accounts SET status = ?, last_error = ?, updated_at = ? WHERE email = ?'),
    accountTouch: db.prepare('UPDATE gmail_accounts SET last_used_at = ? WHERE email = ?'),
    accountRemove: db.prepare('DELETE FROM gmail_accounts WHERE email = ?'),

    keyInsert: db.prepare(`
      INSERT INTO api_keys (id, name, key_hash, prefix, scopes, accounts, send_daily_cap, recipient_rules, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    keyList: db.prepare('SELECT * FROM api_keys ORDER BY created_at'),
    keyById: db.prepare('SELECT * FROM api_keys WHERE id = ?'),
    keyByHash: db.prepare('SELECT * FROM api_keys WHERE key_hash = ? AND revoked_at IS NULL'),
    keyUpdate: db.prepare('UPDATE api_keys SET name = ?, scopes = ?, accounts = ?, send_daily_cap = ?, recipient_rules = ? WHERE id = ?'),
    keyRevoke: db.prepare('UPDATE api_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL'),
    keyTouch: db.prepare('UPDATE api_keys SET last_used_at = ? WHERE id = ?'),

    sessionInsert: db.prepare('INSERT INTO sessions (token_hash, key_id, created_at, expires_at) VALUES (?, ?, ?, ?)'),
    sessionGet: db.prepare('SELECT * FROM sessions WHERE token_hash = ? AND expires_at > ?'),
    sessionDelete: db.prepare('DELETE FROM sessions WHERE token_hash = ?'),
    sessionPurge: db.prepare('DELETE FROM sessions WHERE expires_at <= ?'),

    auditInsert: db.prepare(`
      INSERT INTO audit (at, key_id, key_name, via, account, action, target, ok, error, detail)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    sendsSince: db.prepare(`
      SELECT COUNT(*) AS n FROM audit
      WHERE key_id = ? AND account = ? AND ok = 1 AND at >= ? AND action IN (${SEND_ACTIONS.map(() => '?').join(',')})
    `),

    settingGet: db.prepare('SELECT value FROM settings WHERE name = ?'),
    settingSet: db.prepare('INSERT INTO settings (name, value) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value'),
  };

  const toAccount = (r) =>
    r && {
      email: r.email,
      status: r.status,
      refreshToken: r.refresh_token,
      scope: r.scope,
      historyId: r.history_id,
      lastError: r.last_error,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      lastUsedAt: r.last_used_at,
    };

  const toKey = (r) =>
    r && {
      id: r.id,
      name: r.name,
      prefix: r.prefix,
      scopes: parseJson(r.scopes, []),
      accounts: parseJson(r.accounts, []),
      sendDailyCap: r.send_daily_cap,
      recipientRules: parseJson(r.recipient_rules, { allow: [], block: [] }),
      createdAt: r.created_at,
      lastUsedAt: r.last_used_at,
      revokedAt: r.revoked_at,
    };

  return {
    path: dbPath,

    accounts: {
      /** Without refresh tokens: safe to hand to the dashboard. */
      list: () => stmts.accountList.all().map((r) => ({ ...toAccount(r), refreshToken: undefined })),
      get: (email) => toAccount(stmts.accountGet.get(email)),
      save({ email, refreshToken, scope, historyId }) {
        const t = iso(now());
        stmts.accountUpsert.run(email, refreshToken, scope ?? null, historyId ?? null, t, t);
      },
      setStatus: (email, status, error = null) => stmts.accountStatus.run(status, error, iso(now()), email),
      touch: (email) => stmts.accountTouch.run(iso(now()), email),
      remove: (email) => stmts.accountRemove.run(email).changes,
    },

    keys: {
      insert({ id, name, keyHash, prefix, scopes, accounts, sendDailyCap, recipientRules }) {
        stmts.keyInsert.run(id, name, keyHash, prefix, json(scopes), json(accounts), sendDailyCap ?? null, json(recipientRules), iso(now()));
        return toKey(stmts.keyById.get(id));
      },
      list: () => stmts.keyList.all().map(toKey),
      get: (id) => toKey(stmts.keyById.get(id)),
      /** Active (not revoked) key by its hash. */
      byHash: (hash) => toKey(stmts.keyByHash.get(hash)),
      update(id, { name, scopes, accounts, sendDailyCap, recipientRules }) {
        stmts.keyUpdate.run(name, json(scopes), json(accounts), sendDailyCap ?? null, json(recipientRules), id);
        return toKey(stmts.keyById.get(id));
      },
      revoke: (id) => stmts.keyRevoke.run(iso(now()), id).changes,
      touch: (id) => stmts.keyTouch.run(iso(now()), id),
    },

    sessions: {
      create(tokenHash, keyId, ttlMs) {
        const t = now();
        stmts.sessionPurge.run(iso(t));
        stmts.sessionInsert.run(tokenHash, keyId, iso(t), iso(new Date(t.getTime() + ttlMs)));
      },
      get: (tokenHash) => stmts.sessionGet.get(tokenHash, iso(now())),
      remove: (tokenHash) => stmts.sessionDelete.run(tokenHash),
    },

    audit: {
      add({ keyId, keyName, via, account, action, target, ok, error, detail }) {
        stmts.auditInsert.run(iso(now()), keyId ?? null, keyName ?? null, via ?? null, account ?? null, action, target ?? null, ok ? 1 : 0, error ?? null, json(detail));
      },
      /** Newest first. Filters are exact matches; `before` is an audit id for paging. */
      list({ limit = 100, keyId, account, action, before, okOnly } = {}) {
        const where = [];
        const args = [];
        const filter = (clause, value) => {
          where.push(clause);
          args.push(value);
        };
        if (keyId) filter('key_id = ?', keyId);
        if (account) filter('account = ?', account);
        if (action) filter('action = ?', action);
        if (before) filter('id < ?', Number(before));
        if (okOnly) where.push('ok = 1');
        const sql = `SELECT * FROM audit ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`;
        args.push(Math.min(Math.max(Number(limit) || 100, 1), 500));
        return db
          .prepare(sql)
          .all(...args)
          .map((r) => ({ ...r, ok: r.ok === 1, detail: parseJson(r.detail, null) }));
      },
      /** Successful sends by this key from this account in the last `windowMs`. */
      sendsSince(keyId, account, windowMs = 24 * 60 * 60 * 1000) {
        return stmts.sendsSince.get(keyId, account, iso(new Date(now().getTime() - windowMs)), ...SEND_ACTIONS).n;
      },
    },

    settings: {
      get() {
        const out = { ...DEFAULT_BROKER_SETTINGS };
        for (const name of Object.keys(out)) {
          const row = stmts.settingGet.get(name);
          if (row) out[name] = JSON.parse(row.value);
        }
        return out;
      },
      set(patch) {
        for (const [name, value] of Object.entries(patch)) {
          if (!(name in DEFAULT_BROKER_SETTINGS)) throw new Error(`unknown setting "${name}"`);
          if (typeof value !== typeof DEFAULT_BROKER_SETTINGS[name]) throw new Error(`setting "${name}" must be a ${typeof DEFAULT_BROKER_SETTINGS[name]}`);
          stmts.settingSet.run(name, JSON.stringify(value));
        }
        return this.get();
      },
    },

    close: () => db.close(),
  };
}
