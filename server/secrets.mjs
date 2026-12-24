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
  /** How often watch.mjs asks Gmail for new mail, per account. 0 turns polling off. */
  pollSeconds: 60,
  /** alerts.mjs: alert after this many failed checks in a row for one account. */
  alertAfterFailures: 3,
  /** alerts.mjs: alert when an account has had no successful check for this long (while polling is on). */
  alertStaleHours: 24,
  /** backup.mjs: encrypted daily backups to keep per database. 0 turns backups off. */
  backupKeep: 7,
  /** schedule.mjs: move follow-ups that fall outside working hours (or on a weekend) to the next working hour. */
  followupSnap: true,
  /** schedule.mjs: working hours, server local time, Monday to Friday. */
  workStartHour: 10,
  workEndHour: 18,
  /** reminders.mjs: hold nags during quiet hours (India time, 0-23; the window may cross midnight). Critical reminders ignore it. */
  reminderQuietHours: true,
  reminderQuietStart: 23,
  reminderQuietEnd: 8,
  /** ai.mjs: AI calls (all purposes) per India-time day. Over the cap the server works on rules alone. 0 turns AI off. */
  aiDailyCap: 300,
  /** mail-alerts.mjs: important new mail becomes a reminder that nags in Discord. */
  mailAlerts: true,
  /** Only this approved webhook/channel pair may receive assistant messages. */
  assistantWebhookTarget: '',
  /** delivery.mjs: a digest of open, overdue and quiet reminders in Discord at these India-time hours (skipped when nothing is open). */
  reminderDigests: true,
  digestMorningHour: 9,
  digestEveningHour: 20,
};

/** Columns of scheduled_mail that schedule.mjs may change with scheduled.update(). */
const SCHEDULED_COLUMNS = ['status', 'reason', 'attempts', 'last_error', 'due_at', 'send_at', 'sent_message_id', 'sent_at', 'thread_id', 'reply_to_message_id'];

/** Reminder states that are still open (nagging, waiting, paused or quiet). */
export const REMINDER_OPEN_STATES = ['pending', 'nagging', 'snoozed', 'quiet'];

/** Fields reminders.mjs may change with reminders.update(), and their columns. */
const REMINDER_COLUMNS = {
  text: 'text', priority: 'priority', state: 'state', dueAt: 'due_at', repeat: 'repeat', nagMinutes: 'nag_minutes',
  nextNagAt: 'next_nag_at', snoozedUntil: 'snoozed_until', nagCount: 'nag_count', lastNagAt: 'last_nag_at', links: 'links',
  discordMessageId: 'discord_message_id', discordPingId: 'discord_ping_id', discordChannelId: 'discord_channel_id', lastError: 'last_error', closedAt: 'closed_at',
};

/** Notifications older than this are pruned. The scheduled-mail log is kept. */
const NOTIFICATION_KEEP_DAYS = 180;

/** Mail events older than this are pruned; they are notifications, not an archive. */
const EVENT_KEEP_DAYS = 30;

const iso = (d) => d.toISOString();
const json = (v) => (v === undefined || v === null ? null : JSON.stringify(v));
const parseJson = (s, fallback) => (s === null || s === undefined ? fallback : JSON.parse(s));
/** For LIKE patterns with ESCAPE '\'. */
const likeEscape = (s) => String(s).replace(/[\\%_]/g, (c) => `\\${c}`);

/** A reminders row in camelCase, JSON columns parsed. */
const toReminder = (r) =>
  r && {
    id: r.id, text: r.text, priority: r.priority, state: r.state, dueAt: r.due_at, repeat: parseJson(r.repeat, null),
    nagMinutes: r.nag_minutes, nextNagAt: r.next_nag_at, snoozedUntil: r.snoozed_until, nagCount: r.nag_count, lastNagAt: r.last_nag_at,
    links: parseJson(r.links, []), source: r.source, sourceRef: r.source_ref, discordMessageId: r.discord_message_id, discordPingId: r.discord_ping_id, discordChannelId: r.discord_channel_id, lastError: r.last_error,
    version: r.version, createdAt: r.created_at, updatedAt: r.updated_at, closedAt: r.closed_at,
  };

const toQueued = (r) =>
  r && {
    account: r.account, messageId: r.message_id, threadId: r.thread_id, labelIds: parseJson(r.label_ids, []), pending: parseJson(r.pending, []),
    state: r.state, attempts: r.attempts, nextTryAt: r.next_try_at, lastError: r.last_error, createdAt: r.created_at, updatedAt: r.updated_at,
  };

const toJobLink = (r) =>
  r && {
    key: r.key, kind: r.kind, state: r.state, account: r.account, company: r.company, threadId: r.thread_id, recipients: parseJson(r.recipients, []),
    since: r.since, deadline: r.deadline, reminderId: r.reminder_id, note: r.note, createdAt: r.created_at, closedAt: r.closed_at,
  };

const toTriage = (r) =>
  r && {
    account: r.account, messageId: r.message_id, threadId: r.thread_id, fromAddr: r.from_addr, fromName: r.from_name, subject: r.subject, receivedAt: r.received_at,
    verdict: r.verdict, priority: r.priority, reason: r.reason, summary: r.summary, deadline: r.deadline, action: r.action, company: r.company, role: r.role, context: r.context,
    links: parseJson(r.links, []), via: r.via, reminderId: r.reminder_id, createdAt: r.created_at,
  };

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
    -- A watch says "tell me when mail matching <query> arrives in <accounts>".
    CREATE TABLE IF NOT EXISTS watches (
      id             TEXT PRIMARY KEY,
      name           TEXT NOT NULL,
      accounts       TEXT NOT NULL,         -- JSON array of emails, ["*"] = all
      query          TEXT,                  -- Gmail search syntax; empty = every new inbox message
      webhook_url    TEXT,                  -- POSTed a JSON event; empty = event feed only
      webhook_secret TEXT NOT NULL,         -- HMAC-SHA256 key for the X-Jobhunt-Signature header
      enabled        INTEGER NOT NULL DEFAULT 1,
      created_at     TEXT NOT NULL,
      last_fired_at  TEXT
    );
    -- One row per (watch, message) match: the feed agents poll or stream.
    CREATE TABLE IF NOT EXISTS mail_events (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      at          TEXT NOT NULL,
      watch_id    TEXT NOT NULL,
      watch_name  TEXT NOT NULL,
      account     TEXT NOT NULL,
      message_id  TEXT NOT NULL,
      thread_id   TEXT,
      sender      TEXT,
      subject     TEXT,
      snippet     TEXT,
      received_at TEXT,
      delivery    TEXT,                     -- null (no webhook) | ok | failed: <reason>
      UNIQUE (watch_id, account, message_id)
    );
    CREATE INDEX IF NOT EXISTS mail_events_at ON mail_events(at);
    -- Other secrets (the Telegram bot token), sealed with crypto.mjs like refresh tokens.
    CREATE TABLE IF NOT EXISTS sealed_values (
      name       TEXT PRIMARY KEY,
      value      TEXT NOT NULL,             -- sealed, see crypto.mjs
      updated_at TEXT NOT NULL
    );
    -- Scheduled mail and follow-ups (schedule.mjs). One row per mail; a sequence is
    -- step 0 (the first mail, or "external" = a mail you sent yourself) plus its follow-ups.
    CREATE TABLE IF NOT EXISTS scheduled_mail (
      id                  TEXT PRIMARY KEY,
      sequence_id         TEXT NOT NULL,
      step                INTEGER NOT NULL,     -- 0 = first mail, 1.. = follow-ups
      kind                TEXT NOT NULL,        -- send | reply | followup | external
      key_id              TEXT,
      key_name            TEXT,
      via                 TEXT,                 -- rest | mcp | dashboard
      account             TEXT NOT NULL,
      to_addrs            TEXT,                 -- JSON array
      cc_addrs            TEXT,
      bcc_addrs           TEXT,
      recipients          TEXT,                 -- JSON array of bare emails, for reply detection
      subject             TEXT,
      body                TEXT NOT NULL,        -- sealed {text, html}, see crypto.mjs
      attachments         TEXT,                 -- JSON array of file names
      reply_to_message_id TEXT,
      thread_id           TEXT,
      after_days          REAL,                 -- follow-ups: days after the step before was sent
      stop_if             TEXT NOT NULL,        -- thread | sender | domain
      status              TEXT NOT NULL,        -- waiting | scheduled | sending | retry | sent | cancelled | failed | unknown
      reason              TEXT,
      attempts            INTEGER NOT NULL DEFAULT 0,
      last_error          TEXT,
      send_at             TEXT,                 -- planned time
      due_at              TEXT,                 -- next attempt
      sent_message_id     TEXT,
      sent_at             TEXT,
      created_at          TEXT NOT NULL,
      updated_at          TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS scheduled_due ON scheduled_mail(status, due_at);
    CREATE INDEX IF NOT EXISTS scheduled_seq ON scheduled_mail(sequence_id, step);
    CREATE INDEX IF NOT EXISTS scheduled_sent ON scheduled_mail(account, sent_message_id);
    -- Everything that happened to scheduled mail, for people and agents to query.
    CREATE TABLE IF NOT EXISTS scheduled_log (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      at          TEXT NOT NULL,
      mail_id     TEXT,
      sequence_id TEXT NOT NULL,
      account     TEXT,
      event       TEXT NOT NULL,                -- created | sent | retry | failed | cancelled | replied | bounced | you_wrote | auto_reply_ignored | unknown | ...
      detail      TEXT                          -- JSON
    );
    CREATE INDEX IF NOT EXISTS scheduled_log_seq ON scheduled_log(sequence_id, id);
    -- Every notification sent (or meant to be sent), by channel: health | sent | replies | failures.
    CREATE TABLE IF NOT EXISTS notifications (
      id       INTEGER PRIMARY KEY AUTOINCREMENT,
      at       TEXT NOT NULL,
      channel  TEXT NOT NULL,
      account  TEXT,
      text     TEXT NOT NULL,
      ref      TEXT,                            -- sequence id or other reference
      delivery TEXT                             -- ok | off | not configured | failed: ...
    );
    CREATE INDEX IF NOT EXISTS notifications_channel ON notifications(channel, id);
    -- Who you wrote to and who wrote to you, per account (contacted.mjs), so
    -- "have I mailed this person?" is a DB lookup instead of a Gmail search per account.
    CREATE TABLE IF NOT EXISTS contact_index (
      account         TEXT NOT NULL,
      email           TEXT NOT NULL,          -- the other person, lower-case bare address
      direction       TEXT NOT NULL,          -- sent | received
      first_at        TEXT NOT NULL,
      last_at         TEXT NOT NULL,
      count           INTEGER NOT NULL,
      last_message_id TEXT,
      last_thread_id  TEXT,
      last_subject    TEXT,
      PRIMARY KEY (account, email, direction)
    );
    CREATE INDEX IF NOT EXISTS contact_index_email ON contact_index(email);
    -- Messages already counted, so the watcher, the backfill and live checks never count one twice.
    CREATE TABLE IF NOT EXISTS contact_seen (
      account    TEXT NOT NULL,
      message_id TEXT NOT NULL,
      PRIMARY KEY (account, message_id)
    );
    -- The one job-search log (applog.mjs): every mail sent through the server is written here by
    -- mail.mjs, agents add company/role in the same call, and other events (a recruiter call, a
    -- mail sent by hand) are added with POST /api/mail/log. Older logs are imported once.
    CREATE TABLE IF NOT EXISTS app_log (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      at          TEXT NOT NULL,                -- when it happened (sent / received time)
      event       TEXT NOT NULL,                -- application | follow_up | reply | recruiter_reply | delivery_failure | note | mail | ...
      status      TEXT,                         -- sent | received | failed | ... (free text from imports)
      company     TEXT,
      role        TEXT,
      account     TEXT,                         -- our Gmail address
      recipients  TEXT,                         -- JSON array of bare addresses (to + cc + bcc), or the sender for received mail
      subject     TEXT,
      message_id  TEXT,
      thread_id   TEXT,
      attachments TEXT,                         -- JSON [{id?, name, size?, sha256?}]
      origin      TEXT NOT NULL,                -- server | manual | import
      key_name    TEXT,
      via         TEXT,
      extra       TEXT,                         -- JSON: note, lead ids, source post, link, anything else
      created_at  TEXT NOT NULL,
      dedupe      TEXT UNIQUE                   -- account|message|event, so a mail or an import row is never logged twice
    );
    CREATE INDEX IF NOT EXISTS app_log_at ON app_log(at);
    CREATE INDEX IF NOT EXISTS app_log_thread ON app_log(thread_id);
    CREATE INDEX IF NOT EXISTS app_log_company ON app_log(company COLLATE NOCASE);
    -- One-time Sent-folder backfill per account; next_page_token resumes it after a restart.
    CREATE TABLE IF NOT EXISTS contact_backfill (
      account         TEXT PRIMARY KEY,
      status          TEXT NOT NULL,          -- running | done | failed
      days            INTEGER NOT NULL,
      next_page_token TEXT,
      messages        INTEGER NOT NULL DEFAULT 0,
      started_at      TEXT NOT NULL,
      finished_at     TEXT,
      error           TEXT
    );
    -- Reminders that nag in Discord until you act (reminders.mjs, docs/plans/discord-bot).
    -- next_nag_at is the only thing the ticker reads: NULL means "send nothing" (closed,
    -- quiet, or low priority). version goes up on every change, so a stale button press
    -- or a second ticker cannot act on the same state twice.
    CREATE TABLE IF NOT EXISTS reminders (
      id            TEXT PRIMARY KEY,           -- rem_<hex>
      text          TEXT NOT NULL,
      priority      TEXT NOT NULL,              -- critical | high | normal | low
      state         TEXT NOT NULL,              -- pending | nagging | snoozed | quiet | seen | done | cancelled
      due_at        TEXT NOT NULL,              -- the current occurrence
      repeat        TEXT,                       -- JSON {every, unit}, NULL = once
      nag_minutes   INTEGER,                    -- NULL = digest only (low priority)
      next_nag_at   TEXT,
      snoozed_until TEXT,
      nag_count     INTEGER NOT NULL DEFAULT 0, -- nags sent for the current occurrence
      last_nag_at   TEXT,
      links         TEXT,                       -- JSON [{url, label?}]
      source        TEXT NOT NULL,              -- manual | discord | mcp | rest | mail | joblog
      source_ref    TEXT,                       -- message id, log id, ...
      discord_message_id TEXT,                  -- the reminder's main message (edited in place)
      discord_ping_id    TEXT,                  -- the latest ping under it (deleted when the next one comes)
      discord_channel_id TEXT,
      last_error    TEXT,
      version       INTEGER NOT NULL DEFAULT 1,
      created_at    TEXT NOT NULL,
      updated_at    TEXT NOT NULL,
      closed_at     TEXT
    );
    CREATE INDEX IF NOT EXISTS reminders_next ON reminders(next_nag_at);
    CREATE INDEX IF NOT EXISTS reminders_state ON reminders(state, due_at);
    -- AI calls per India-time day and purpose (ai.mjs), for the daily cap and the dashboard.
    CREATE TABLE IF NOT EXISTS ai_usage (
      day           TEXT NOT NULL,              -- YYYY-MM-DD, India time
      purpose       TEXT NOT NULL,              -- remind | mail | ...
      calls         INTEGER NOT NULL DEFAULT 0,
      errors        INTEGER NOT NULL DEFAULT 0,
      input_tokens  INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (day, purpose)
    );
    -- New mail waiting for its consumers (watch.mjs). Written in the same transaction
    -- that moves the account's Gmail history position, so no new message is lost when
    -- a consumer fails: the row stays until every consumer named in pending has run.
    CREATE TABLE IF NOT EXISTS mail_queue (
      account     TEXT NOT NULL,
      message_id  TEXT NOT NULL,
      thread_id   TEXT,
      label_ids   TEXT NOT NULL DEFAULT '[]',
      pending     TEXT NOT NULL,                -- JSON list of consumer names still to run
      state       TEXT NOT NULL DEFAULT 'queued', -- queued | failed (gave up; retry from the CLI)
      attempts    INTEGER NOT NULL DEFAULT 0,
      next_try_at TEXT NOT NULL,
      last_error  TEXT,
      created_at  TEXT NOT NULL,
      updated_at  TEXT NOT NULL,
      PRIMARY KEY (account, message_id)
    );
    CREATE INDEX IF NOT EXISTS mail_queue_due ON mail_queue (state, next_try_at);
    -- What the important-mail check (mail-alerts.mjs) decided for each new message.
    CREATE TABLE IF NOT EXISTS mail_triage (
      account     TEXT NOT NULL,
      message_id  TEXT NOT NULL,
      thread_id   TEXT,
      from_addr   TEXT,
      from_name   TEXT,
      subject     TEXT,
      received_at TEXT,
      verdict     TEXT NOT NULL,                -- important | skip
      priority    TEXT,
      reason      TEXT,
      summary     TEXT,
      deadline    TEXT,
      action      TEXT,
      company     TEXT,
      role        TEXT,
      context     TEXT,                         -- "Acme · Backend Engineer · applied 3 days ago"
      links       TEXT NOT NULL DEFAULT '[]',
      via         TEXT NOT NULL,                -- rules | ai | rules+ai | none
      reminder_id TEXT,
      created_at  TEXT NOT NULL,
      PRIMARY KEY (account, message_id)
    );
    CREATE INDEX IF NOT EXISTS mail_triage_reminder ON mail_triage (reminder_id);
    -- Reminders made from the job-search log and mail alerts (job-links.mjs), and which
    -- sources were already looked at (kind 'seen'), so nothing is made twice.
    CREATE TABLE IF NOT EXISTS job_links (
      key         TEXT PRIMARY KEY,             -- check:log:<id> | prep1:<source> | prep2:<source> | assess:<source> | seen:<source>
      kind        TEXT NOT NULL,                -- check | prep | assessment | seen
      state       TEXT NOT NULL DEFAULT 'open', -- open | closed
      account     TEXT,
      company     TEXT,
      thread_id   TEXT,
      recipients  TEXT NOT NULL DEFAULT '[]',
      since       TEXT,                         -- check: when you applied
      deadline    TEXT,                         -- assessment: the deadline (ISO)
      reminder_id TEXT,
      note        TEXT,
      created_at  TEXT NOT NULL,
      closed_at   TEXT
    );
    CREATE INDEX IF NOT EXISTS job_links_open ON job_links (kind, state);
    -- Small facts the assistant keeps across restarts (last digest slot, last delivery).
    CREATE TABLE IF NOT EXISTS assistant_state (
      name       TEXT PRIMARY KEY,
      value      TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    -- Senders whose mail never alerts (Mute sender in Discord).
    CREATE TABLE IF NOT EXISTS mail_mutes (
      address    TEXT PRIMARY KEY,
      created_at TEXT NOT NULL
    );
  `);
  // Columns added after a table first shipped: add them to older databases.
  for (const [table, column, type] of [['reminders', 'discord_ping_id', 'TEXT'], ['reminders', 'discord_channel_id', 'TEXT']]) {
    const has = db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column);
    if (!has) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }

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
    accountHistory: db.prepare('UPDATE gmail_accounts SET history_id = ? WHERE email = ?'),

    watchInsert: db.prepare(`
      INSERT INTO watches (id, name, accounts, query, webhook_url, webhook_secret, enabled, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `),
    watchList: db.prepare('SELECT * FROM watches ORDER BY created_at'),
    watchGet: db.prepare('SELECT * FROM watches WHERE id = ?'),
    watchUpdate: db.prepare('UPDATE watches SET name = ?, accounts = ?, query = ?, webhook_url = ?, enabled = ? WHERE id = ?'),
    watchFired: db.prepare('UPDATE watches SET last_fired_at = ? WHERE id = ?'),
    watchDelete: db.prepare('DELETE FROM watches WHERE id = ?'),

    eventInsert: db.prepare(`
      INSERT OR IGNORE INTO mail_events (at, watch_id, watch_name, account, message_id, thread_id, sender, subject, snippet, received_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    eventGet: db.prepare('SELECT * FROM mail_events WHERE id = ?'),
    eventDelivery: db.prepare('UPDATE mail_events SET delivery = ? WHERE id = ?'),
    eventPrune: db.prepare('DELETE FROM mail_events WHERE at < ?'),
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

    sealedGet: db.prepare('SELECT value FROM sealed_values WHERE name = ?'),
    sealedSet: db.prepare('INSERT INTO sealed_values (name, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at'),
    sealedDelete: db.prepare('DELETE FROM sealed_values WHERE name = ?'),

    settingGet: db.prepare('SELECT value FROM settings WHERE name = ?'),
    settingSet: db.prepare('INSERT INTO settings (name, value) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value'),

    scheduledInsert: db.prepare(`
      INSERT INTO scheduled_mail (id, sequence_id, step, kind, key_id, key_name, via, account, to_addrs, cc_addrs, bcc_addrs, recipients, subject, body, attachments,
        reply_to_message_id, thread_id, after_days, stop_if, status, reason, send_at, due_at, sent_message_id, sent_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    scheduledGet: db.prepare('SELECT * FROM scheduled_mail WHERE id = ?'),
    scheduledSequence: db.prepare('SELECT * FROM scheduled_mail WHERE sequence_id = ? ORDER BY step'),
    scheduledDue: db.prepare("SELECT * FROM scheduled_mail WHERE status IN ('scheduled', 'retry') AND due_at <= ? ORDER BY due_at LIMIT ?"),
    scheduledBySent: db.prepare('SELECT * FROM scheduled_mail WHERE account = ? AND sent_message_id = ?'),
    scheduledByStatus: db.prepare('SELECT * FROM scheduled_mail WHERE status = ?'),
    // Sequences with follow-ups still to go whose first mail is out: the ones a reply can stop.
    scheduledActive: db.prepare(`
      SELECT s0.* FROM scheduled_mail s0
      WHERE s0.account = ? AND s0.step = 0 AND s0.status = 'sent'
        AND EXISTS (SELECT 1 FROM scheduled_mail f WHERE f.sequence_id = s0.sequence_id AND f.step > 0 AND f.status IN ('waiting', 'scheduled', 'retry', 'sending'))
    `),
    scheduledOpenDuplicate: db.prepare(`
      SELECT id FROM scheduled_mail WHERE account = ? AND step = 0 AND recipients = ? AND COALESCE(subject, '') = ? AND kind IN ('send', 'reply')
        AND status IN ('scheduled', 'retry', 'sending') LIMIT 1
    `),
    scheduledFollowupDuplicate: db.prepare(`
      SELECT s0.sequence_id FROM scheduled_mail s0 WHERE s0.account = ? AND s0.step = 0 AND s0.sent_message_id = ?
        AND EXISTS (SELECT 1 FROM scheduled_mail f WHERE f.sequence_id = s0.sequence_id AND f.status IN ('waiting', 'scheduled', 'retry', 'sending')) LIMIT 1
    `),
    logInsert: db.prepare('INSERT INTO scheduled_log (at, mail_id, sequence_id, account, event, detail) VALUES (?, ?, ?, ?, ?, ?)'),
    logSequence: db.prepare('SELECT * FROM scheduled_log WHERE sequence_id = ? ORDER BY id'),

    notificationInsert: db.prepare('INSERT INTO notifications (at, channel, account, text, ref) VALUES (?, ?, ?, ?, ?)'),
    notificationDelivery: db.prepare('UPDATE notifications SET delivery = ? WHERE id = ?'),
    notificationPrune: db.prepare('DELETE FROM notifications WHERE at < ?'),

    contactSeen: db.prepare('INSERT OR IGNORE INTO contact_seen (account, message_id) VALUES (?, ?)'),
    // Keeps the earliest first_at and the latest message as "last", whatever order messages arrive in (backfill reads newest first).
    contactUpsert: db.prepare(`
      INSERT INTO contact_index (account, email, direction, first_at, last_at, count, last_message_id, last_thread_id, last_subject)
      VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)
      ON CONFLICT(account, email, direction) DO UPDATE SET
        count = count + 1,
        first_at = MIN(first_at, excluded.first_at),
        last_message_id = CASE WHEN excluded.last_at >= last_at THEN excluded.last_message_id ELSE last_message_id END,
        last_thread_id  = CASE WHEN excluded.last_at >= last_at THEN excluded.last_thread_id ELSE last_thread_id END,
        last_subject    = CASE WHEN excluded.last_at >= last_at THEN excluded.last_subject ELSE last_subject END,
        last_at = MAX(last_at, excluded.last_at)
    `),
    contactRemoveAccount: db.prepare('DELETE FROM contact_index WHERE account = ?'),
    contactSeenRemoveAccount: db.prepare('DELETE FROM contact_seen WHERE account = ?'),
    backfillGet: db.prepare('SELECT * FROM contact_backfill WHERE account = ?'),
    backfillList: db.prepare('SELECT * FROM contact_backfill ORDER BY account'),
    backfillStart: db.prepare(`
      INSERT INTO contact_backfill (account, status, days, next_page_token, messages, started_at, finished_at, error)
      VALUES (?, 'running', ?, NULL, 0, ?, NULL, NULL)
      ON CONFLICT(account) DO UPDATE SET status = 'running', days = excluded.days, next_page_token = NULL, messages = 0,
        started_at = excluded.started_at, finished_at = NULL, error = NULL
    `),
    backfillProgress: db.prepare('UPDATE contact_backfill SET next_page_token = ?, messages = messages + ? WHERE account = ?'),
    backfillFinish: db.prepare('UPDATE contact_backfill SET status = ?, finished_at = ?, error = ?, next_page_token = CASE WHEN ? = \'done\' THEN NULL ELSE next_page_token END WHERE account = ?'),
    backfillRemove: db.prepare('DELETE FROM contact_backfill WHERE account = ?'),
  };

  const toBackfill = (r) =>
    r && { account: r.account, status: r.status, days: r.days, nextPageToken: r.next_page_token, messages: r.messages, startedAt: r.started_at, finishedAt: r.finished_at, error: r.error };

  const toContact = (r) => ({
    account: r.account,
    email: r.email,
    direction: r.direction,
    firstAt: r.first_at,
    lastAt: r.last_at,
    count: r.count,
    lastMessageId: r.last_message_id,
    lastThreadId: r.last_thread_id,
    lastSubject: r.last_subject,
  });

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

  const toWatch = (r) =>
    r && {
      id: r.id,
      name: r.name,
      accounts: parseJson(r.accounts, ['*']),
      query: r.query ?? '',
      webhookUrl: r.webhook_url ?? '',
      webhookSecret: r.webhook_secret,
      enabled: r.enabled === 1,
      createdAt: r.created_at,
      lastFiredAt: r.last_fired_at,
    };

  const toEvent = (r) =>
    r && {
      id: r.id,
      at: r.at,
      watchId: r.watch_id,
      watchName: r.watch_name,
      account: r.account,
      messageId: r.message_id,
      threadId: r.thread_id,
      from: r.sender,
      subject: r.subject,
      snippet: r.snippet,
      receivedAt: r.received_at,
      delivery: r.delivery,
    };

  /** Raw row -> object. `body` stays sealed: schedule.mjs opens it only when it needs it. */
  const toScheduled = (r) =>
    r && {
      id: r.id,
      sequenceId: r.sequence_id,
      step: r.step,
      kind: r.kind,
      keyId: r.key_id,
      keyName: r.key_name,
      via: r.via,
      account: r.account,
      to: parseJson(r.to_addrs, []),
      cc: parseJson(r.cc_addrs, []),
      bcc: parseJson(r.bcc_addrs, []),
      recipients: parseJson(r.recipients, []),
      subject: r.subject,
      sealedBody: r.body,
      attachments: parseJson(r.attachments, []),
      replyToMessageId: r.reply_to_message_id,
      threadId: r.thread_id,
      afterDays: r.after_days,
      stopIf: r.stop_if,
      status: r.status,
      reason: r.reason,
      attempts: r.attempts,
      lastError: r.last_error,
      sendAt: r.send_at,
      dueAt: r.due_at,
      sentMessageId: r.sent_message_id,
      sentAt: r.sent_at,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };

  return {
    path: dbPath,

    /** Scheduled mail rows (schedule.mjs keeps the rules; this only stores). */
    scheduled: {
      /** Insert rows of one sequence in a single transaction. */
      insertMany(rows) {
        const t = iso(now());
        db.exec('BEGIN');
        try {
          for (const r of rows) {
            stmts.scheduledInsert.run(
              r.id, r.sequenceId, r.step, r.kind, r.keyId ?? null, r.keyName ?? null, r.via ?? null, r.account,
              json(r.to ?? []), json(r.cc ?? []), json(r.bcc ?? []), json(r.recipients ?? []), r.subject ?? null, r.sealedBody, json(r.attachments ?? []),
              r.replyToMessageId ?? null, r.threadId ?? null, r.afterDays ?? null, r.stopIf, r.status, r.reason ?? null,
              r.sendAt ?? null, r.dueAt ?? null, r.sentMessageId ?? null, r.sentAt ?? null, t, t,
            );
          }
          db.exec('COMMIT');
        } catch (err) {
          db.exec('ROLLBACK');
          throw err;
        }
      },
      get: (id) => toScheduled(stmts.scheduledGet.get(id)),
      sequence: (sequenceId) => stmts.scheduledSequence.all(sequenceId).map(toScheduled),
      due: (atIso, limit = 20) => stmts.scheduledDue.all(atIso, limit).map(toScheduled),
      bySentMessage: (account, messageId) => toScheduled(stmts.scheduledBySent.get(account, messageId)),
      byStatus: (status) => stmts.scheduledByStatus.all(status).map(toScheduled),
      /** Step-0 rows of sequences that still have follow-ups to send. */
      activeSequences: (account) => stmts.scheduledActive.all(account).map(toScheduled),
      openDuplicate: (account, recipients, subject) => stmts.scheduledOpenDuplicate.get(account, json(recipients), subject ?? '')?.id,
      followupDuplicate: (account, messageId) => stmts.scheduledFollowupDuplicate.get(account, messageId)?.sequence_id,
      /** Change some columns. Only SCHEDULED_COLUMNS; `onlyIfStatus` makes it a compare-and-set (returns false when the row moved on). */
      update(id, patch, { onlyIfStatus } = {}) {
        const cols = Object.keys(patch).filter((k) => SCHEDULED_COLUMNS.includes(k));
        if (!cols.length) return false;
        const set = [...cols.map((c) => `${c} = ?`), 'updated_at = ?'].join(', ');
        const args = [...cols.map((c) => patch[c] ?? null), iso(now()), id];
        let where = 'id = ?';
        if (onlyIfStatus) {
          const list = Array.isArray(onlyIfStatus) ? onlyIfStatus : [onlyIfStatus];
          where += ` AND status IN (${list.map(() => '?').join(',')})`;
          args.push(...list);
        }
        return db.prepare(`UPDATE scheduled_mail SET ${set} WHERE ${where}`).run(...args).changes > 0;
      },
      /** Newest first. */
      /** @param {{ status?: string | string[], account?: string, accounts?: string[], sequenceId?: string, limit?: number }} [filters] */
      list({ status, account, accounts, sequenceId, limit = 100 } = {}) {
        const where = [];
        const args = [];
        const statuses = Array.isArray(status) ? status : status ? [status] : [];
        if (statuses.length) (where.push(`status IN (${statuses.map(() => '?').join(',')})`), args.push(...statuses));
        if (account) (where.push('account = ?'), args.push(account));
        if (accounts && !accounts.includes('*')) (where.push(`account IN (${accounts.map(() => '?').join(',') || "''"})`), args.push(...accounts));
        if (sequenceId) (where.push('sequence_id = ?'), args.push(sequenceId));
        args.push(Math.min(Math.max(Number(limit) || 100, 1), 1000));
        return db
          .prepare(`SELECT * FROM scheduled_mail ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY COALESCE(sent_at, due_at, created_at) DESC, step DESC LIMIT ?`)
          .all(...args)
          .map(toScheduled);
      },
      counts: () => Object.fromEntries(db.prepare('SELECT status, COUNT(*) AS n FROM scheduled_mail GROUP BY status').all().map((r) => [r.status, r.n])),
    },

    /** What happened to scheduled mail. Append-only. */
    scheduledLog: {
      add: ({ mailId, sequenceId, account, event, detail }) => stmts.logInsert.run(iso(now()), mailId ?? null, sequenceId, account ?? null, event, json(detail)),
      sequence: (sequenceId) => stmts.logSequence.all(sequenceId).map((r) => ({ id: r.id, at: r.at, mailId: r.mail_id, account: r.account, event: r.event, detail: parseJson(r.detail, null) })),
      /** Newest first, across sequences. */
      list({ after, account, accounts, event, limit = 100 } = {}) {
        const where = [];
        const args = [];
        if (after) (where.push('id > ?'), args.push(Number(after)));
        if (account) (where.push('account = ?'), args.push(account));
        if (accounts && !accounts.includes('*')) (where.push(`account IN (${accounts.map(() => '?').join(',') || "''"})`), args.push(...accounts));
        if (event) (where.push('event = ?'), args.push(event));
        args.push(Math.min(Math.max(Number(limit) || 100, 1), 1000));
        return db
          .prepare(`SELECT * FROM scheduled_log ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`)
          .all(...args)
          .map((r) => ({ id: r.id, at: r.at, mailId: r.mail_id, sequenceId: r.sequence_id, account: r.account, event: r.event, detail: parseJson(r.detail, null) }));
      },
    },

    /** The job-search log (applog.mjs builds the rows and checks input). */
    appLog: {
      /** Insert one row; returns its id, or undefined when a row with the same `dedupe` exists. */
      add(r) {
        const res = db
          .prepare(
            `INSERT OR IGNORE INTO app_log (at, event, status, company, role, account, recipients, subject, message_id, thread_id, attachments, origin, key_name, via, extra, created_at, dedupe)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(r.at, r.event, r.status ?? null, r.company ?? null, r.role ?? null, r.account ?? null, json(r.recipients ?? []), r.subject ?? null, r.messageId ?? null, r.threadId ?? null, json(r.attachments ?? []), r.origin, r.keyName ?? null, r.via ?? null, json(r.extra && Object.keys(r.extra).length ? r.extra : null), iso(now()), r.dedupe ?? null);
        return res.changes ? Number(res.lastInsertRowid) : undefined;
      },
      /** Company and role of the earliest row in a thread, so replies and follow-ups inherit them. */
      threadInfo(threadId) {
        if (!threadId) return undefined;
        const r = db.prepare(`SELECT company, role FROM app_log WHERE thread_id = ? AND (company IS NOT NULL OR role IS NOT NULL) ORDER BY at LIMIT 1`).get(threadId);
        return r ? { company: r.company ?? undefined, role: r.role ?? undefined } : undefined;
      },
      /**
       * Newest first. Text filters are case-insensitive substrings.
       * @param {{ q?: string, company?: string, to?: string, threadId?: string, event?: string, account?: string, accounts?: string[], after?: string, before?: string, attachment?: string, limit?: number }} [f]
       */
      list({ q, company, to, threadId, event, account, accounts, after, before, attachment, limit = 50 } = {}) {
        const where = [];
        const args = [];
        const like = (col, v) => (where.push(`${col} LIKE ? ESCAPE '\\' COLLATE NOCASE`), args.push(`%${likeEscape(v)}%`));
        if (q) (where.push(`(company LIKE ? ESCAPE '\\' OR role LIKE ? ESCAPE '\\' OR subject LIKE ? ESCAPE '\\' OR recipients LIKE ? ESCAPE '\\' OR extra LIKE ? ESCAPE '\\')`), args.push(...Array(5).fill(`%${likeEscape(q)}%`)));
        if (company) like('company', company);
        if (to) like('recipients', to);
        if (attachment) like('attachments', attachment);
        if (threadId) (where.push('thread_id = ?'), args.push(threadId));
        if (event) (where.push('event = ?'), args.push(event));
        if (account) (where.push('account = ?'), args.push(account));
        if (accounts && !accounts.includes('*')) (where.push(`(account IS NULL OR account IN (${accounts.map(() => '?').join(',') || "''"}))`), args.push(...accounts));
        if (after) (where.push('at >= ?'), args.push(after));
        if (before) (where.push('at < ?'), args.push(before));
        args.push(Math.min(Math.max(Number(limit) || 50, 1), 1000));
        return db
          .prepare(`SELECT * FROM app_log ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY at DESC, id DESC LIMIT ?`)
          .all(...args)
          .map((r) => ({
            id: r.id,
            at: r.at,
            event: r.event,
            status: r.status ?? undefined,
            company: r.company ?? undefined,
            role: r.role ?? undefined,
            account: r.account ?? undefined,
            recipients: parseJson(r.recipients, []),
            subject: r.subject ?? undefined,
            messageId: r.message_id ?? undefined,
            threadId: r.thread_id ?? undefined,
            attachments: parseJson(r.attachments, []),
            origin: r.origin,
            keyName: r.key_name ?? undefined,
            extra: parseJson(r.extra, undefined),
          }));
      },
      /**
       * Per attachment id or file name: how often it was sent, and the last time and company.
       * `accounts` (the key's allow-list) limits it to rows the key may see, as in list().
       */
      attachmentUsage({ accounts } = {}) {
        const out = new Map();
        const limit = accounts && !accounts.includes('*');
        const where = limit ? ` AND (account IS NULL OR account IN (${accounts.map(() => '?').join(',') || "''"}))` : '';
        for (const r of db.prepare(`SELECT at, company, recipients, attachments FROM app_log WHERE attachments IS NOT NULL AND attachments != '[]'${where} ORDER BY at`).all(...(limit ? accounts : []))) {
          for (const a of parseJson(r.attachments, [])) {
            for (const k of [a.id, a.name].filter(Boolean)) {
              const u = out.get(k) ?? { timesSent: 0 };
              u.timesSent += 1;
              u.lastSentAt = r.at;
              u.lastCompany = r.company ?? undefined;
              u.lastTo = parseJson(r.recipients, [])[0];
              out.set(k, u);
            }
          }
        }
        return out;
      },
      count: () => db.prepare('SELECT COUNT(*) AS n FROM app_log').get().n,
    },

    /** Notification history by channel (notify.mjs). */
    notifications: {
      add({ channel, account, text, ref }) {
        const r = stmts.notificationInsert.run(iso(now()), channel, account ?? null, text, ref ?? null);
        return Number(r.lastInsertRowid);
      },
      setDelivery: (id, delivery) => stmts.notificationDelivery.run(delivery, id),
      /** Newest first. `accounts` limits rows to those accounts (rows without an account need `includeGlobal`). */
      list({ channel, after, before, accounts, includeGlobal = true, limit = 100 } = {}) {
        const where = [];
        const args = [];
        if (channel) (where.push('channel = ?'), args.push(channel));
        if (after) (where.push('id > ?'), args.push(Number(after)));
        if (before) (where.push('id < ?'), args.push(Number(before)));
        if (accounts && !accounts.includes('*')) {
          where.push(`(account IN (${accounts.map(() => '?').join(',') || "''"})${includeGlobal ? ' OR account IS NULL' : ''})`);
          args.push(...accounts);
        } else if (!includeGlobal) where.push('account IS NOT NULL');
        args.push(Math.min(Math.max(Number(limit) || 100, 1), 1000));
        return db.prepare(`SELECT * FROM notifications ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`).all(...args);
      },
      prune: () => stmts.notificationPrune.run(iso(new Date(now().getTime() - NOTIFICATION_KEEP_DAYS * 24 * 60 * 60 * 1000))).changes,
    },

    accounts: {
      /** Without refresh tokens: safe to hand to the dashboard. */
      list: () => stmts.accountList.all().map((r) => ({ ...toAccount(r), refreshToken: undefined })),
      get: (email) => toAccount(stmts.accountGet.get(email)),
      /** @param {{ email: string, refreshToken: string, scope?: string, historyId?: string }} account */
      save({ email, refreshToken, scope, historyId }) {
        const t = iso(now());
        stmts.accountUpsert.run(email, refreshToken, scope ?? null, historyId ?? null, t, t);
      },
      /** @type {(email: string, status: string, error?: string | null) => unknown} */
      setStatus: (email, status, error = null) => stmts.accountStatus.run(status, error, iso(now()), email),
      touch: (email) => stmts.accountTouch.run(iso(now()), email),
      /** Where watch.mjs resumes reading Gmail history for this account. */
      setHistoryId: (email, historyId) => stmts.accountHistory.run(String(historyId), email),
      remove: (email) => stmts.accountRemove.run(email).changes,
    },

    /** Who each account wrote to / heard from (contacted.mjs decides what to record). */
    contacts: {
      /**
       * Count one Gmail message once. `people` are the other parties; returns
       * false (and changes nothing) when this message was recorded before.
       * @param {string} account
       * @param {{ messageId: string, threadId?: string, subject?: string, at: string, sent: string[], received: string[] }} m
       */
      record(account, { messageId, threadId, subject, at, sent, received }) {
        db.exec('BEGIN');
        try {
          if (stmts.contactSeen.run(account, messageId).changes === 0) {
            db.exec('COMMIT');
            return false;
          }
          for (const [direction, list] of [['sent', sent], ['received', received]]) {
            for (const email of new Set(list)) stmts.contactUpsert.run(account, email, direction, at, at, messageId, threadId ?? null, subject ?? null);
          }
          db.exec('COMMIT');
          return true;
        } catch (err) {
          db.exec('ROLLBACK');
          throw err;
        }
      },
      /**
       * Rows for these addresses and/or domains ("acme.com" matches its subdomains too).
       * @param {{ emails?: string[], domains?: string[], accounts?: string[], since?: string }} q
       */
      find({ emails = [], domains = [], accounts, since } = {}) {
        const who = [];
        const args = [];
        if (emails.length) (who.push(`email IN (${emails.map(() => '?').join(',')})`), args.push(...emails));
        for (const d of domains) (who.push("(email LIKE ? ESCAPE '\\' OR email LIKE ? ESCAPE '\\')"), args.push(`%@${likeEscape(d)}`, `%.${likeEscape(d)}`));
        if (!who.length) return [];
        const where = [`(${who.join(' OR ')})`];
        if (accounts) (where.push(`account IN (${accounts.map(() => '?').join(',') || "''"})`), args.push(...accounts));
        if (since) (where.push('last_at >= ?'), args.push(since));
        return db.prepare(`SELECT * FROM contact_index WHERE ${where.join(' AND ')} ORDER BY last_at DESC`).all(...args).map(toContact);
      },
      /** Forget an account (on disconnect). */
      removeAccount(account) {
        stmts.contactRemoveAccount.run(account);
        stmts.contactSeenRemoveAccount.run(account);
        stmts.backfillRemove.run(account);
      },
      /** Was this message recorded already? Saves a Gmail read for mail the server sent itself. */
      seen: (account, messageId) => Boolean(db.prepare('SELECT 1 FROM contact_seen WHERE account = ? AND message_id = ?').get(account, messageId)),
      counts: () => Object.fromEntries(db.prepare('SELECT account, COUNT(*) AS n FROM contact_index GROUP BY account').all().map((r) => [r.account, r.n])),
      backfill: {
        get: (account) => toBackfill(stmts.backfillGet.get(account)),
        list: () => stmts.backfillList.all().map(toBackfill),
        start: (account, days) => stmts.backfillStart.run(account, days, iso(now())),
        progress: (account, nextPageToken, messages) => stmts.backfillProgress.run(nextPageToken ?? null, messages, account),
        /** @type {(account: string, status: 'done' | 'failed', error?: string | null) => unknown} */
        finish: (account, status, error = null) => stmts.backfillFinish.run(status, iso(now()), error, status, account),
      },
    },

    watches: {
      insert({ id, name, accounts, query, webhookUrl, webhookSecret, enabled = true }) {
        stmts.watchInsert.run(id, name, json(accounts), query || null, webhookUrl || null, webhookSecret, enabled ? 1 : 0, iso(now()));
        return toWatch(stmts.watchGet.get(id));
      },
      list: () => stmts.watchList.all().map(toWatch),
      get: (id) => toWatch(stmts.watchGet.get(id)),
      update(id, { name, accounts, query, webhookUrl, enabled }) {
        stmts.watchUpdate.run(name, json(accounts), query || null, webhookUrl || null, enabled ? 1 : 0, id);
        return toWatch(stmts.watchGet.get(id));
      },
      fired: (id) => stmts.watchFired.run(iso(now()), id),
      remove: (id) => stmts.watchDelete.run(id).changes,
    },

    events: {
      /** Returns the new event, or undefined when this watch already reported this message. */
      add({ watchId, watchName, account, messageId, threadId, from, subject, snippet, receivedAt }) {
        const r = stmts.eventInsert.run(iso(now()), watchId, watchName, account, messageId, threadId ?? null, from ?? null, subject ?? null, snippet ?? null, receivedAt ?? null);
        return r.changes ? toEvent(stmts.eventGet.get(Number(r.lastInsertRowid))) : undefined;
      },
      setDelivery: (id, delivery) => stmts.eventDelivery.run(delivery, id),
      /** Oldest first after `after` (an event id), so a poller can resume where it stopped. */
      list({ after = 0, limit = 50, account, watchId } = {}) {
        const where = ['id > ?'];
        const args = [Number(after) || 0];
        if (account) (where.push('account = ?'), args.push(account));
        if (watchId) (where.push('watch_id = ?'), args.push(watchId));
        args.push(Math.min(Math.max(Number(limit) || 50, 1), 500));
        return db
          .prepare(`SELECT * FROM mail_events WHERE ${where.join(' AND ')} ORDER BY id ASC LIMIT ?`)
          .all(...args)
          .map(toEvent);
      },
      /** Newest first, for the dashboard. */
      recent: (limit = 50) => db.prepare('SELECT * FROM mail_events ORDER BY id DESC LIMIT ?').all(Math.min(Math.max(Number(limit) || 50, 1), 500)).map(toEvent),
      prune: () => stmts.eventPrune.run(iso(new Date(now().getTime() - EVENT_KEEP_DAYS * 24 * 60 * 60 * 1000))).changes,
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
      /** @param {{ limit?: number, keyId?: string, account?: string, action?: string, before?: string | number, okOnly?: boolean }} [filters] */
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

    /** Reminders that nag until you act (reminders.mjs). */
    reminders: {
      /** @param {Record<string, unknown>} r camelCase fields of a new reminder (see reminders.mjs) */
      add(r) {
        const at = iso(now());
        db.prepare(
          `INSERT INTO reminders (id, text, priority, state, due_at, repeat, nag_minutes, next_nag_at, snoozed_until, links, source, source_ref, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(r.id, r.text, r.priority, r.state, r.dueAt, json(r.repeat), r.nagMinutes ?? null, r.nextNagAt ?? null, r.snoozedUntil ?? null, json(r.links?.length ? r.links : null), r.source, r.sourceRef ?? null, at, at);
        return this.get(r.id);
      },
      get: (id) => toReminder(db.prepare('SELECT * FROM reminders WHERE id = ?').get(id)),
      /** The newest reminder made from this source (e.g. 'mail', '<account>:<message id>'). */
      bySource: (source, sourceRef) => toReminder(db.prepare('SELECT * FROM reminders WHERE source = ? AND source_ref = ? ORDER BY created_at DESC LIMIT 1').get(source, sourceRef)),
      /** Reminders whose next nag time has come, oldest first. */
      due: (nowIso, limit = 50) => db.prepare('SELECT * FROM reminders WHERE next_nag_at IS NOT NULL AND next_nag_at <= ? ORDER BY next_nag_at LIMIT ?').all(nowIso, limit).map(toReminder),
      /**
       * @param {{ states?: string[], limit?: number }} [f] newest due last; default: every open reminder
       */
      list({ states = REMINDER_OPEN_STATES, limit = 200 } = {}) {
        const marks = states.map(() => '?').join(', ');
        return db.prepare(`SELECT * FROM reminders WHERE state IN (${marks}) ORDER BY due_at LIMIT ?`).all(...states, limit).map(toReminder);
      },
      /**
       * Change a reminder only if nobody changed it since `version` was read.
       * Returns the new row, or undefined when the version moved on (the caller lost the race).
       * @param {string} id
       * @param {number} version
       * @param {Record<string, unknown>} fields camelCase, from REMINDER_COLUMNS
       */
      update(id, version, fields) {
        const cols = Object.keys(fields).map((k) => {
          if (!(k in REMINDER_COLUMNS)) throw new Error(`reminders.update: unknown field ${k}`);
          return REMINDER_COLUMNS[k];
        });
        const values = Object.entries(fields).map(([k, v]) => (k === 'repeat' || k === 'links' ? json(v) : v ?? null));
        const sets = cols.map((c) => `${c} = ?`).join(', ');
        const res = db.prepare(`UPDATE reminders SET ${sets}${sets ? ', ' : ''}version = version + 1, updated_at = ? WHERE id = ? AND version = ?`).run(...values, iso(now()), id, version);
        return res.changes ? this.get(id) : undefined;
      },
      /**
       * Record how a nag went (Discord message id, last error). Not part of the
       * reminder's state, so no version check and no version bump: a button
       * pressed while the nag was sending stays valid.
       */
      note(id, fields) {
        const cols = { discordMessageId: 'discord_message_id', discordPingId: 'discord_ping_id', discordChannelId: 'discord_channel_id', lastError: 'last_error' };
        for (const [k, col] of Object.entries(cols)) {
          if (fields[k] !== undefined) db.prepare(`UPDATE reminders SET ${col} = ? WHERE id = ?`).run(fields[k], id);
        }
      },
      counts() {
        const out = {};
        for (const r of db.prepare('SELECT state, COUNT(*) AS n FROM reminders GROUP BY state').all()) out[r.state] = r.n;
        return out;
      },
    },

    /** AI calls per India-time day (ai.mjs). */
    aiUsage: {
      add(day, purpose, { calls = 0, errors = 0, inputTokens = 0, outputTokens = 0 }) {
        db.prepare(
          `INSERT INTO ai_usage (day, purpose, calls, errors, input_tokens, output_tokens) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(day, purpose) DO UPDATE SET calls = calls + excluded.calls, errors = errors + excluded.errors,
             input_tokens = input_tokens + excluded.input_tokens, output_tokens = output_tokens + excluded.output_tokens`,
        ).run(day, purpose, calls, errors, inputTokens, outputTokens);
      },
      /** Rows of one day, by purpose. */
      day: (day) => db.prepare('SELECT purpose, calls, errors, input_tokens AS inputTokens, output_tokens AS outputTokens FROM ai_usage WHERE day = ? ORDER BY purpose').all(day),
    },

    /** New mail waiting for its consumers (watch.mjs). */
    mailQueue: {
      /**
       * Queue the messages Gmail added and move the history position, in one
       * transaction: either both happen or neither. Returns how many were new.
       * @param {string} account
       * @param {{ id: string, threadId?: string, labelIds?: string[] }[]} added
       * @param {string[]} consumers
       * @param {string} historyId
       */
      enqueueAndAdvance(account, added, consumers, historyId) {
        const at = iso(now());
        const ins = db.prepare(`INSERT OR IGNORE INTO mail_queue (account, message_id, thread_id, label_ids, pending, next_try_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
        db.exec('BEGIN');
        try {
          let n = 0;
          if (consumers.length) for (const m of added) n += Number(ins.run(account, m.id, m.threadId ?? null, JSON.stringify(m.labelIds ?? []), JSON.stringify(consumers), at, at, at).changes);
          stmts.accountHistory.run(String(historyId), account);
          db.exec('COMMIT');
          return n;
        } catch (err) {
          db.exec('ROLLBACK');
          throw err;
        }
      },
      /** Queued rows whose time has come, oldest first. */
      due: (account, nowIso, limit = 200) =>
        db
          .prepare(`SELECT * FROM mail_queue WHERE account = ? AND state = 'queued' AND next_try_at <= ? ORDER BY created_at, message_id LIMIT ?`)
          .all(account, nowIso, limit)
          .map(toQueued),
      /** @param {string} account @param {string} messageId @param {{ pending: string[], attempts: number, nextTryAt: string, lastError: string | null, state?: string }} f */
      progress(account, messageId, { pending, attempts, nextTryAt, lastError, state = 'queued' }) {
        db.prepare('UPDATE mail_queue SET pending = ?, attempts = ?, next_try_at = ?, last_error = ?, state = ?, updated_at = ? WHERE account = ? AND message_id = ?').run(
          JSON.stringify(pending), attempts, nextTryAt, lastError, state, iso(now()), account, messageId,
        );
      },
      remove: (account, messageId) => db.prepare('DELETE FROM mail_queue WHERE account = ? AND message_id = ?').run(account, messageId).changes,
      list: ({ state, limit = 100 } = {}) =>
        (state ? db.prepare('SELECT * FROM mail_queue WHERE state = ? ORDER BY created_at DESC LIMIT ?').all(state, limit) : db.prepare('SELECT * FROM mail_queue ORDER BY created_at DESC LIMIT ?').all(limit)).map(toQueued),
      counts: () => Object.fromEntries(db.prepare('SELECT state, COUNT(*) AS n FROM mail_queue GROUP BY state').all().map((r) => [r.state, r.n])),
      /** Put rows that gave up back in the queue (after fixing the cause). Returns how many. */
      retryFailed: () => db.prepare(`UPDATE mail_queue SET state = 'queued', attempts = 0, next_try_at = ?, updated_at = ? WHERE state = 'failed'`).run(iso(now()), iso(now())).changes,
    },

    /** The important-mail decision per message (mail-alerts.mjs); one row per message, so a retry never alerts twice. */
    mailTriage: {
      get: (account, messageId) => toTriage(db.prepare('SELECT * FROM mail_triage WHERE account = ? AND message_id = ?').get(account, messageId)),
      /** Insert once; returns false when the message was decided before. */
      add(t) {
        return (
          db
            .prepare(
              `INSERT OR IGNORE INTO mail_triage (account, message_id, thread_id, from_addr, from_name, subject, received_at, verdict, priority, reason, summary, deadline, action, company, role, context, links, via, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(t.account, t.messageId, t.threadId ?? null, t.fromAddr ?? null, t.fromName ?? null, t.subject ?? null, t.receivedAt ?? null, t.verdict, t.priority ?? null, t.reason ?? null, t.summary ?? null, t.deadline ?? null, t.action ?? null, t.company ?? null, t.role ?? null, t.context ?? null, JSON.stringify(t.links ?? []), t.via, iso(now())).changes > 0
        );
      },
      setReminder: (account, messageId, reminderId) => db.prepare('UPDATE mail_triage SET reminder_id = ? WHERE account = ? AND message_id = ?').run(reminderId, account, messageId),
      byReminder: (reminderId) => toTriage(db.prepare('SELECT * FROM mail_triage WHERE reminder_id = ?').get(reminderId)),
      list: ({ verdict, limit = 100 } = {}) =>
        (verdict ? db.prepare('SELECT * FROM mail_triage WHERE verdict = ? ORDER BY created_at DESC LIMIT ?').all(verdict, limit) : db.prepare('SELECT * FROM mail_triage ORDER BY created_at DESC LIMIT ?').all(limit)).map(toTriage),
      prune: (beforeIso) => db.prepare('DELETE FROM mail_triage WHERE created_at < ? AND reminder_id IS NULL').run(beforeIso).changes,
    },

    /** Reminders made from the job-search log and mail alerts (job-links.mjs). */
    jobLinks: {
      has: (key) => Boolean(db.prepare('SELECT 1 FROM job_links WHERE key = ?').get(key)),
      /** Insert once; false when the key exists. */
      add(l) {
        return (
          db
            .prepare(`INSERT OR IGNORE INTO job_links (key, kind, state, account, company, thread_id, recipients, since, deadline, reminder_id, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(l.key, l.kind, l.state ?? (l.kind === 'seen' ? 'closed' : 'open'), l.account ?? null, l.company ?? null, l.threadId ?? null, JSON.stringify(l.recipients ?? []), l.since ?? null, l.deadline ?? null, l.reminderId ?? null, l.note ?? null, iso(now())).changes > 0
        );
      },
      open: (kind) => db.prepare(`SELECT * FROM job_links WHERE kind = ? AND state = 'open' ORDER BY created_at`).all(kind).map(toJobLink),
      close: (key, note) => db.prepare(`UPDATE job_links SET state = 'closed', closed_at = ?, note = COALESCE(?, note) WHERE key = ?`).run(iso(now()), note ?? null, key).changes > 0,
      list: ({ limit = 100 } = {}) => db.prepare(`SELECT * FROM job_links WHERE kind != 'seen' ORDER BY created_at DESC LIMIT ?`).all(limit).map(toJobLink),
    },

    /** Small JSON values the assistant keeps across restarts (delivery.mjs). */
    state: {
      get: (name) => {
        const r = db.prepare('SELECT value FROM assistant_state WHERE name = ?').get(name);
        return r ? JSON.parse(r.value) : undefined;
      },
      set: (name, value) =>
        db.prepare('INSERT INTO assistant_state (name, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at').run(name, JSON.stringify(value), iso(now())),
    },

    /** Senders muted from mail alerts (lower-case address). */
    mailMutes: {
      add: (address) => db.prepare('INSERT OR IGNORE INTO mail_mutes (address, created_at) VALUES (?, ?)').run(String(address).toLowerCase(), iso(now())).changes > 0,
      remove: (address) => db.prepare('DELETE FROM mail_mutes WHERE address = ?').run(String(address).toLowerCase()).changes > 0,
      has: (address) => Boolean(db.prepare('SELECT 1 FROM mail_mutes WHERE address = ?').get(String(address ?? '').toLowerCase())),
      list: () => db.prepare('SELECT address, created_at AS createdAt FROM mail_mutes ORDER BY address').all(),
    },

    /** Sealed values by name. Callers seal and open (this store never sees the master key). */
    sealed: {
      get: (name) => stmts.sealedGet.get(name)?.value,
      set: (name, sealedValue) => stmts.sealedSet.run(name, sealedValue, iso(now())),
      remove: (name) => stmts.sealedDelete.run(name).changes,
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
