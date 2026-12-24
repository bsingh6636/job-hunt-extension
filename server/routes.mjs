import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { SCOPE_HELP, hasScope, requireScope } from './auth.mjs';
import { randomToken } from './crypto.mjs';
import { MAX_UPLOAD_BYTES } from './attachments.mjs';
import { HttpError, readBody, readJson, redirect, send, sendText } from './http.mjs';
import { CHANNELS } from './notify.mjs';
import { DiscordError } from './discord.mjs';
import { TelegramError } from './telegram.mjs';

/**
 * Routes of the Gmail broker. app.mjs calls handle() before its job-data
 * routes; it returns false for paths it does not own.
 *
 *   Dashboard (web page, admin key login, then a cookie)
 *     GET  /app                                  the dashboard (server/web/)
 *     POST /api/admin/login {key}  /logout       GET /api/admin/me
 *     GET  /api/admin/overview                   accounts, keys, watches, settings, OAuth status
 *     GET  /auth/google/start?login_hint=        -> Google consent (connect or reconnect)
 *     GET  /auth/google/callback                 <- Google; stores the account, back to /app
 *     POST /api/admin/accounts/:email/check      refresh the token now, report status
 *     POST /api/admin/accounts/:email/disconnect revoke at Google and forget
 *     POST /api/admin/accounts/:email/backfill {days}  (re)read the Sent folder into the contacted index (runs in the background)
 *     GET  /api/admin/contacted                  contacted index per account: people indexed, backfill state
 *     GET/POST /api/admin/keys, PATCH/DELETE /api/admin/keys/:id
 *     GET/POST /api/admin/watches, PATCH/DELETE /api/admin/watches/:id, POST /api/admin/watches/:id/test
 *     POST /api/admin/watch/run                  check for new mail now
 *     GET/PATCH /api/admin/settings, GET /api/admin/audit, GET /api/admin/events
 *     GET/PUT/DELETE /api/admin/telegram          {botToken?, chatId?, routes?}; the token is never returned
 *     POST /api/admin/telegram/chats              chats, groups and forum topics that messaged the bot
 *     POST /api/admin/alerts/test                 send a test alert
 *     GET/PUT/DELETE /api/admin/discord           {webhookUrl}; the URL is never returned
 *     POST /api/admin/discord/test                post a test message
 *     POST /api/admin/notify/test {channel}       test message on one channel (health, sent, replies, failures)
 *     GET  /api/admin/notifications?channel&limit&before   notification history, all accounts
 *     GET  /api/admin/backups, POST /api/admin/backups/run
 *
 *   Agents, workflows, scripts (Authorization: Bearer jh_...)
 *     GET  /api/mail/accounts
 *     GET  /api/mail/messages?account&q&max&pageToken     search
 *     GET  /api/mail/messages/:id?account                 read
 *     GET  /api/mail/threads/:id?account
 *     GET  /api/mail/labels?account
 *     POST /api/mail/send            {account,to,cc,bcc,subject,text,html,attachments}
 *     POST /api/mail/attachments?name=Resume.pdf&details={json}   raw file body -> {id: att_..., name, size, existed, ...}; GET lists them
 *     GET  /api/mail/log?q&company&to&event&threadId&attachment&after&before&account&limit   the job-search log
 *     POST /api/mail/log {event,company,role,at,...}   POST /api/mail/log/import {rows:[...]}
 *     POST /api/mail/drafts          same body, creates a draft
 *     POST /api/mail/drafts/:id/send {account}
 *     POST /api/mail/messages/:id/reply {account,text,html,replyAll,cc,send}
 *     POST /api/mail/modify          {account,ids,addLabels,removeLabels,markRead,markUnread,archive,star,unstar}
 *     POST /api/mail/messages/:id/trash {account}
 *     GET  /api/mail/events?after&limit&account           new-mail notifications
 *     GET  /api/mail/events/stream?after                  same, as Server-Sent Events
 *     POST /api/mail/scheduled       {account,to,cc,bcc,subject,text,html,attachments,sendAt,replyToMessageId?,replyAll?,followUps:[{afterDays,text}],stopIf,allowDuplicate?}
 *     POST /api/mail/scheduled/followup {account,messageId,followUps,stopIf}   follow up a mail you already sent
 *     GET  /api/mail/scheduled?status&account&sequenceId&limit            status: open | sent | cancelled | failed | ...
 *     GET  /api/mail/scheduled/log?after&account&event&limit              what happened, newest first
 *     GET  /api/mail/scheduled/:id                        one sequence (seq_ or sm_ id) with bodies and log
 *     POST /api/mail/scheduled/:id/cancel                 cancel it (a follow-up id: that one and later ones)
 *     POST /api/mail/scheduled/:id/send-now
 *     GET  /api/mail/notifications?channel&after&before&limit             notification history (schedule.mjs, alerts)
 *     POST /api/discord/send         {content,username?,silent?}   post to your Discord channel (scope discord:send)
 *     GET  /api/discord/status                            set up or not, webhook name (never the URL)
 *     GET  /api/reminders?state&q&dueBefore&limit         reminders (scope reminders; state: open | closed | all | list)
 *     POST /api/reminders            {text,dueAt?,priority?,nagMinutes?,repeat?,links?}   dueAt: ISO or words; or the time inside text
 *     GET  /api/reminders/:id        PATCH /api/reminders/:id {text?,dueAt?,priority?,nagMinutes?,repeat?,links?}
 *     POST /api/reminders/:id/snooze {minutes|until}   POST /api/reminders/:id/done {seen?}   POST /api/reminders/:id/cancel
 *     POST /mcp                                           MCP (see mcp.mjs)
 */

const WEB_FILES = { '/app': 'index.html', '/app/': 'index.html', '/app/app.js': 'app.js' };
const WEB_TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8' };
const DASHBOARD_CSP = "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; form-action 'self'";
const BODY_LIMIT = 2 * 1024 * 1024;
const WATCH_NAME = /^.{1,60}$/;

const num = (v) => (v === undefined || v === null || v === '' ? undefined : Number(v));
const bool = (v) => v === true || v === 'true' || v === '1';

/** Gmail search syntax can contain anything except line breaks. */
function cleanWatch(input, existing) {
  const w = { ...existing, ...input };
  if (typeof w.name !== 'string' || !WATCH_NAME.test(w.name.trim())) throw new HttpError(400, 'name: 1-60 characters');
  const accounts = (Array.isArray(w.accounts) && w.accounts.length ? w.accounts : ['*']).map((a) => String(a).trim().toLowerCase()).filter(Boolean);
  const query = String(w.query ?? '').trim();
  if (/[\r\n]/.test(query)) throw new HttpError(400, 'query must be one line');
  const webhookUrl = String(w.webhookUrl ?? '').trim();
  if (webhookUrl) {
    let u;
    try {
      u = new URL(webhookUrl);
    } catch {
      throw new HttpError(400, 'webhookUrl is not a URL');
    }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new HttpError(400, 'webhookUrl must be http(s)');
  }
  return { name: w.name.trim(), accounts: accounts.includes('*') ? ['*'] : [...new Set(accounts)], query, webhookUrl, enabled: w.enabled === undefined ? true : Boolean(w.enabled) };
}

/** Watches as the dashboard sees them: the signing secret only on request. */
const publicWatch = (w, withSecret = false) => w && { ...w, webhookSecret: withSecret ? w.webhookSecret : undefined };

/**
 * @param {{
 *   config: ReturnType<typeof import('./config.mjs').loadConfig>,
 *   secrets: ReturnType<typeof import('./secrets.mjs').createSecretStore>,
 *   auth: ReturnType<typeof import('./auth.mjs').createAuth>,
 *   oauth: ReturnType<typeof import('./gmail/oauth.mjs').createOAuth>,
 *   gmail: ReturnType<typeof import('./gmail/client.mjs').createGmailClient>,
 *   mail: ReturnType<typeof import('./mail.mjs').createMail>,
 *   watcher: ReturnType<typeof import('./watch.mjs').createWatcher>,
 *   mcp: (req: any, res: any, principal: any, body: any) => Promise<void>,
 *   telegram?: ReturnType<typeof import('./telegram.mjs').createTelegram>,
 *   alerts?: ReturnType<typeof import('./alerts.mjs').createAlerts>,
 *   backups?: ReturnType<typeof import('./backup.mjs').createBackups>,
 *   scheduler?: ReturnType<typeof import('./schedule.mjs').createScheduler>,
 *   notifier?: ReturnType<typeof import('./notify.mjs').createNotifier>,
 *   discord?: ReturnType<typeof import('./discord.mjs').createDiscord>,
 *   discordBot?: ReturnType<typeof import('./discord-bot.mjs').createDiscordBot>,
 *   ai?: ReturnType<typeof import('./ai.mjs').createAi>,
 *   reminderApi?: ReturnType<typeof import('./reminder-api.mjs').createReminderApi>,
 *   assistant?: { delivery: any, digests: any, reminders: any, jobLinks?: any },
 *   log?: (line: string) => void,
 * }} deps
 */
export function createRoutes({ config, secrets, auth, oauth, gmail, mail, contacts, watcher, mcp, telegram, alerts, backups, scheduler, notifier, discord, discordBot, ai, reminderApi, assistant, log = () => {} }) {
  const needPrincipal = (req) => {
    const p = auth.authenticate(req);
    if (!p) throw new HttpError(401, 'missing or unknown API key: send "Authorization: Bearer jh_..." (create keys in the dashboard at /app)');
    return p;
  };
  const needAdmin = (req) => {
    const p = needPrincipal(req);
    requireScope(p, 'admin');
    return p;
  };
  const viaOf = (p) => (p.kind === 'session' ? 'dashboard' : 'rest');
  const adminAudit = (p, action, target, ok = true, error = null) => secrets.audit.add({ keyId: p.keyId, keyName: p.name, via: 'dashboard', account: action.startsWith('account') ? target : null, action, target, ok, error });

  function serveWeb(res, pathname) {
    const file = path.join(config.webDir, WEB_FILES[pathname]);
    if (!existsSync(file)) return send(res, 404, { error: 'dashboard files missing' });
    return sendText(res, 200, readFileSync(file), WEB_TYPES[path.extname(file)], { 'content-security-policy': DASHBOARD_CSP, 'cache-control': 'no-store', 'x-frame-options': 'DENY' });
  }

  /** SSE: backlog after `after`, then live events, filtered to the key's accounts. */
  function stream(req, res, principal, after) {
    const backlog = mail.events(principal, { after, limit: 500 });
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', connection: 'keep-alive' });
    const write = (e) => res.write(`id: ${e.id}\nevent: ${e.test ? 'test' : 'mail'}\ndata: ${JSON.stringify(e)}\n\n`);
    backlog.forEach(write);
    const unsubscribe = watcher.subscribe((e) => {
      if (principal.accounts.includes('*') || principal.accounts.includes(e.account)) write(e);
    });
    const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
    req.on('close', () => {
      clearInterval(ping);
      unsubscribe();
    });
  }

  async function handleAdmin(req, res, method, parts, url) {
    // parts: ['api','admin', ...]
    const [, , section, id, action] = parts;

    if (section === 'login' && method === 'POST') {
      const body = (await readJson(req, { limit: 4096 })) ?? {};
      const { principal, cookie } = auth.login(String(body.key ?? '').trim());
      secrets.audit.add({ keyId: principal.keyId, keyName: principal.name, via: 'dashboard', action: 'login', ok: true });
      res.setHeader('set-cookie', cookie);
      return send(res, 200, { name: principal.name });
    }
    if (section === 'logout' && method === 'POST') {
      res.setHeader('set-cookie', auth.logout(req));
      return send(res, 204);
    }
    if (section === 'me' && method === 'GET') {
      const p = needAdmin(req);
      return send(res, 200, { name: p.name, kind: p.kind });
    }

    const p = needAdmin(req);

    if (section === 'overview' && method === 'GET') {
      return send(res, 200, {
        oauth: { configured: oauth.configured(), redirectUri: oauth.redirectUri, setupDoc: 'docs/GMAIL_SETUP.md' },
        publicUrl: config.publicUrl,
        attachmentsDir: config.attachmentsDir ?? null,
        accounts: secrets.accounts.list().map(({ refreshToken, ...a }) => a),
        keys: auth.listKeys(),
        scopes: SCOPE_HELP,
        watches: secrets.watches.list().map((w) => publicWatch(w)),
        settings: secrets.settings.get(),
        watcher: watcher.status(),
        telegram: telegram?.status() ?? null,
        alerts: alerts?.status() ?? null,
        backups: backups?.status() ?? null,
        channels: CHANNELS,
        scheduler: scheduler?.status() ?? null,
        discord: discord?.status() ?? null,
        assistant: assistant
          ? {
              delivery: assistant.delivery.status(),
              bot: discordBot?.status() ?? null,
              reminders: secrets.reminders.counts(),
              mailQueue: secrets.mailQueue.counts(),
              mutes: secrets.mailMutes.list().length,
              digest: assistant.digests.status(),
              ai: ai?.status() ?? null,
            }
          : null,
      });
    }

    if (section === 'telegram' && telegram) {
      // Telegram errors are the user's input or Telegram's answer: show them as 400, not 500.
      const tg = async (fn) => {
        try {
          return await fn();
        } catch (err) {
          if (err instanceof TelegramError) throw new HttpError(400, err.message);
          throw err;
        }
      };
      if (method === 'GET' && !id) return send(res, 200, telegram.status());
      if (method === 'PUT' && !id) {
        const body = (await readJson(req, { limit: 4096 })) ?? {};
        const status = await tg(() => telegram.save({ botToken: body.botToken, chatId: body.chatId, routes: body.routes }));
        adminAudit(p, 'telegram_save', status.botUsername ?? null);
        return send(res, 200, status);
      }
      if (method === 'DELETE' && !id) {
        telegram.clear();
        adminAudit(p, 'telegram_remove', null);
        return send(res, 204);
      }
      if (method === 'POST' && id === 'chats') return send(res, 200, await tg(() => telegram.findChats()));
    }

    if (section === 'discord' && discord) {
      if (method === 'GET' && !id) return send(res, 200, discord.status());
      if (method === 'PUT' && !id) {
        const body = (await readJson(req, { limit: 4096 })) ?? {};
        let status;
        try {
          status = await discord.save({ webhookUrl: body.webhookUrl });
        } catch (err) {
          if (err instanceof DiscordError) throw new HttpError(400, err.message);
          throw err;
        }
        adminAudit(p, 'discord_save', status.name ?? null);
        return send(res, 200, status);
      }
      if (method === 'DELETE' && !id) {
        discord.clear();
        adminAudit(p, 'discord_remove', null);
        return send(res, 204);
      }
      if (method === 'POST' && id === 'test') return send(res, 200, await discord.sendAs(p, 'dashboard', { content: 'Test message from the Job Hunt server.', username: 'Job Hunt' }));
    }

    if (section === 'discordbot' && method === 'GET' && !id && discordBot) return send(res, 200, discordBot.status());
    if (section === 'ai' && method === 'GET' && !id && ai) return send(res, 200, ai.status());

    if (section === 'notify' && id === 'test' && method === 'POST' && notifier) {
      const body = (await readJson(req, { limit: 4096 })) ?? {};
      if (!CHANNELS[body.channel]) throw new HttpError(400, `channel: ${Object.keys(CHANNELS).join(' | ')}`);
      const delivery = await notifier.send(body.channel, `test message for the "${CHANNELS[body.channel].label}" channel.`);
      return send(res, 200, { delivery });
    }
    if (section === 'notifications' && method === 'GET') {
      const q = url.searchParams;
      return send(res, 200, notifier ? notifier.list({ channel: q.get('channel') || undefined, before: num(q.get('before')), limit: num(q.get('limit')) }) : []);
    }

    if (section === 'alerts' && id === 'test' && method === 'POST' && alerts) {
      const delivery = await alerts.test();
      return send(res, 200, { delivery });
    }

    if (section === 'backups' && backups) {
      if (method === 'GET' && !id) return send(res, 200, backups.status());
      if (method === 'POST' && id === 'run') {
        const r = await backups.runNow();
        adminAudit(p, 'backup', r.files.join(','), r.ok, r.error ?? null);
        return send(res, r.ok ? 200 : 500, r);
      }
    }

    if (section === 'contacted' && method === 'GET' && !id && contacts) return send(res, 200, contacts.status());

    if (section === 'accounts' && id) {
      const email = decodeURIComponent(id).toLowerCase();
      if (method === 'POST' && action === 'disconnect') {
        try {
          const r = await oauth.disconnect(email);
          adminAudit(p, 'account_disconnect', email);
          return send(res, 200, r);
        } catch (err) {
          adminAudit(p, 'account_disconnect', email, false, err.message);
          throw err;
        }
      }
      if (method === 'POST' && action === 'backfill' && contacts) {
        const body = (await readJson(req, { limit: BODY_LIMIT })) ?? {};
        const days = body.days === undefined ? undefined : Number(body.days);
        if (days !== undefined && !(Number.isFinite(days) && days >= 1 && days <= 3650)) throw new HttpError(400, 'days: 1 to 3650');
        if (!secrets.accounts.get(email)) throw new HttpError(404, `Gmail account ${email} is not connected`);
        // Can take minutes for a big Sent folder: answer now, progress shows in GET /api/admin/contacted.
        contacts.backfill(email, { days, restart: true }).catch((err) => log(`contacted: ${email}: ${err.message}`));
        adminAudit(p, 'account_backfill', email);
        return send(res, 202, { started: true, account: email, days: days ?? null });
      }
      if (method === 'POST' && action === 'check') {
        try {
          await oauth.accessToken(email, { force: true });
          const profile = await gmail.profile(email);
          return send(res, 200, { ok: true, email, messagesTotal: profile.messagesTotal, threadsTotal: profile.threadsTotal });
        } catch (err) {
          return send(res, 200, { ok: false, email, error: err.message, status: secrets.accounts.get(email)?.status ?? 'missing' });
        }
      }
    }

    if (section === 'keys') {
      if (method === 'GET' && !id) return send(res, 200, auth.listKeys());
      if (method === 'POST' && !id) {
        const { key, record } = auth.createKey((await readJson(req, { limit: BODY_LIMIT })) ?? {});
        adminAudit(p, 'key_create', record.name);
        return send(res, 201, { key, record });
      }
      if (method === 'PATCH' && id) {
        const record = auth.updateKey(id, (await readJson(req, { limit: BODY_LIMIT })) ?? {});
        adminAudit(p, 'key_update', record.name);
        return send(res, 200, record);
      }
      if (method === 'DELETE' && id) {
        auth.revokeKey(id);
        adminAudit(p, 'key_revoke', id);
        return send(res, 204);
      }
    }

    if (section === 'watches') {
      if (method === 'GET' && !id) return send(res, 200, secrets.watches.list().map((w) => publicWatch(w)));
      if (method === 'POST' && !id) {
        const clean = cleanWatch((await readJson(req, { limit: BODY_LIMIT })) ?? {});
        const w = secrets.watches.insert({ id: `w_${randomToken(6)}`, webhookSecret: randomToken(24), ...clean });
        adminAudit(p, 'watch_create', w.name);
        return send(res, 201, publicWatch(w, true));
      }
      const existing = id ? secrets.watches.get(id) : undefined;
      if (id && !existing) throw new HttpError(404, 'no such watch');
      if (method === 'GET' && action === 'secret') return send(res, 200, { webhookSecret: existing.webhookSecret });
      if (method === 'PATCH') {
        const w = secrets.watches.update(id, cleanWatch((await readJson(req, { limit: BODY_LIMIT })) ?? {}, existing));
        adminAudit(p, 'watch_update', w.name);
        return send(res, 200, publicWatch(w));
      }
      if (method === 'DELETE') {
        secrets.watches.remove(id);
        adminAudit(p, 'watch_delete', existing.name);
        return send(res, 204);
      }
      if (method === 'POST' && action === 'test') return send(res, 200, await watcher.test(existing));
    }

    if (section === 'watch' && id === 'run' && method === 'POST') return send(res, 200, await watcher.checkAll());

    if (section === 'settings') {
      if (method === 'GET') return send(res, 200, secrets.settings.get());
      if (method === 'PATCH') {
        const patch = (await readJson(req, { limit: 4096 })) ?? {};
        if (patch.assistantWebhookTarget && patch.assistantWebhookTarget !== discord?.status().assistantTarget) {
          throw new HttpError(400, 'The Discord webhook changed. Refresh Settings and check the channel before enabling assistant delivery.');
        }
        if (patch.defaultSendCap !== undefined && !(Number.isInteger(patch.defaultSendCap) && patch.defaultSendCap >= 0)) throw new HttpError(400, 'defaultSendCap must be a whole number');
        if (patch.pollSeconds !== undefined && !(Number.isInteger(patch.pollSeconds) && (patch.pollSeconds === 0 || patch.pollSeconds >= 15))) throw new HttpError(400, 'pollSeconds: 0 (off) or at least 15');
        for (const [name, max] of [['alertAfterFailures', 1000], ['alertStaleHours', 24 * 30], ['backupKeep', 365], ['aiDailyCap', 10000]]) {
          if (patch[name] !== undefined && !(Number.isInteger(patch[name]) && patch[name] >= 0 && patch[name] <= max)) throw new HttpError(400, `${name}: a whole number from 0 (off) to ${max}`);
        }
        for (const name of ['reminderQuietStart', 'reminderQuietEnd', 'digestMorningHour', 'digestEveningHour']) {
          if (patch[name] !== undefined && !(Number.isInteger(patch[name]) && patch[name] >= 0 && patch[name] <= 23)) throw new HttpError(400, `${name}: a whole hour from 0 to 23 (India time)`);
        }
        const hours = { ...secrets.settings.get(), ...patch };
        if (patch.workStartHour !== undefined || patch.workEndHour !== undefined) {
          if (!(Number.isInteger(hours.workStartHour) && Number.isInteger(hours.workEndHour) && hours.workStartHour >= 0 && hours.workEndHour <= 24 && hours.workStartHour < hours.workEndHour)) {
            throw new HttpError(400, 'working hours: whole hours, 0 <= start < end <= 24');
          }
        }
        let next;
        try {
          next = secrets.settings.set(patch);
        } catch (err) {
          throw new HttpError(400, err.message);
        }
        adminAudit(p, 'settings', JSON.stringify(patch));
        return send(res, 200, next);
      }
    }

    if (section === 'audit' && method === 'GET') {
      const q = url.searchParams;
      return send(res, 200, secrets.audit.list({ limit: num(q.get('limit')), keyId: q.get('keyId') || undefined, account: q.get('account') || undefined, action: q.get('action') || undefined, before: q.get('before') || undefined }));
    }
    if (section === 'events' && method === 'GET') return send(res, 200, secrets.events.recent(num(url.searchParams.get('limit')) ?? 50));

    throw new HttpError(404, 'not found');
  }

  async function handleMail(req, res, method, parts, url) {
    const p = needPrincipal(req);
    const via = viaOf(p);
    const q = url.searchParams;
    const account = q.get('account') || undefined;
    const [, , section, id, action] = parts; // ['api','mail', section, id?, action?]
    if (section === 'attachments' && !id) {
      if (method === 'GET') return send(res, 200, mail.listAttachments(p));
      if (method === 'POST') {
        // Raw file bytes as the body, ?name=Resume.pdf&details={json}. Same name + bytes again: stored copy returned, no file written.
        requireScope(p, 'mail:draft'); // before reading 20 MB from a key that may not upload
        const data = await readBody(req, { limit: MAX_UPLOAD_BYTES + 1 });
        const r = mail.uploadAttachment(p, via, { name: q.get('name') ?? '', data, details: q.get('details') ?? undefined });
        return send(res, r.existed ? 200 : 201, r);
      }
    }
    const body = method === 'POST' ? ((await readJson(req, { limit: BODY_LIMIT })) ?? {}) : {};

    if (section === 'accounts' && method === 'GET') return send(res, 200, mail.accounts(p));
    if (section === 'log' && method === 'GET' && !id) {
      const f = Object.fromEntries(['q', 'company', 'to', 'event', 'threadId', 'attachment', 'after', 'before', 'account'].map((k) => [k, q.get(k) || undefined]));
      return send(res, 200, mail.logList(p, { ...f, limit: num(q.get('limit')) }));
    }
    if (section === 'log' && method === 'POST' && !id) return send(res, 201, mail.logAdd(p, via, body));
    if (section === 'log' && method === 'POST' && id === 'import') {
      const rows = Array.isArray(body) ? body : body.rows;
      return send(res, 200, mail.logImport(p, via, rows));
    }
    if (section === 'labels' && method === 'GET') return send(res, 200, await mail.listLabels(p, via, { account }));
    if (section === 'messages' && method === 'GET' && !id) {
      return send(res, 200, await mail.search(p, via, { account, query: q.get('q') ?? undefined, maxResults: num(q.get('max')), pageToken: q.get('pageToken') ?? undefined, labelIds: q.getAll('labelIds'), includeSpamTrash: bool(q.get('includeSpamTrash')) }));
    }
    if (section === 'messages' && method === 'GET' && id && !action) return send(res, 200, await mail.getMessage(p, via, { account, id }));
    if (section === 'threads' && method === 'GET' && id) return send(res, 200, await mail.getThread(p, via, { account, id }));
    if (section === 'send' && method === 'POST') return send(res, 200, await mail.send(p, via, body));
    if (section === 'drafts' && method === 'POST' && !id) return send(res, 201, await mail.createDraft(p, via, body));
    if (section === 'drafts' && method === 'POST' && id && action === 'send') return send(res, 200, await mail.sendDraft(p, via, { ...body, draftId: id }));
    if (section === 'messages' && method === 'POST' && id && action === 'reply') return send(res, 200, await mail.reply(p, via, { ...body, messageId: id }));
    if (section === 'messages' && method === 'POST' && id && action === 'trash') return send(res, 200, await mail.trash(p, via, { ...body, id }));
    if (section === 'modify' && method === 'POST') return send(res, 200, await mail.modify(p, via, body));
    if (section === 'events' && method === 'GET' && id === 'stream') return stream(req, res, p, num(q.get('after') ?? req.headers['last-event-id']));
    if (section === 'events' && method === 'GET' && !id) return send(res, 200, mail.events(p, { after: num(q.get('after')), limit: num(q.get('limit')), account }));
    if (section === 'scheduled') {
      if (!scheduler) throw new HttpError(404, 'scheduling is not available on this server');
      if (method === 'GET' && !id) return send(res, 200, scheduler.list(p, { status: q.get('status') || undefined, account, sequenceId: q.get('sequenceId') || undefined, limit: num(q.get('limit')) }));
      if (method === 'GET' && id === 'log') return send(res, 200, scheduler.history(p, { after: num(q.get('after')), account, event: q.get('event') || undefined, limit: num(q.get('limit')) }));
      if (method === 'POST' && !id) return send(res, 201, await scheduler.create(p, via, body));
      if (method === 'POST' && id === 'followup' && !action) return send(res, 201, await scheduler.followUp(p, via, body));
      if (method === 'GET' && id && !action) return send(res, 200, scheduler.get(p, id));
      if (method === 'POST' && id && action === 'cancel') return send(res, 200, scheduler.cancel(p, via, id));
      if (method === 'POST' && id && action === 'send-now') return send(res, 200, await scheduler.sendNow(p, via, id));
    }
    if (section === 'notifications' && method === 'GET' && !id) {
      requireScope(p, 'mail:read');
      const channel = q.get('channel') || undefined;
      if (channel && !CHANNELS[channel]) throw new HttpError(400, `channel: ${Object.keys(CHANNELS).join(' | ')}`);
      // Health notifications are about the server, not one account: admin keys only.
      const list = notifier ? notifier.list({ channel, after: num(q.get('after')), before: num(q.get('before')), limit: num(q.get('limit')), accounts: p.accounts, includeGlobal: hasScope(p, 'admin') }) : [];
      return send(res, 200, list);
    }
    throw new HttpError(404, 'not found');
  }

  return {
    /** Returns true when this module answered the request. */
    async handle(req, res, url, method) {
      const { pathname } = url;
      if (pathname in WEB_FILES && method === 'GET') {
        serveWeb(res, pathname);
        return true;
      }
      if (pathname === '/auth/google/start' && method === 'GET') {
        needAdmin(req);
        redirect(res, oauth.start({ loginHint: url.searchParams.get('login_hint') || undefined }));
        return true;
      }
      if (pathname === '/auth/google/callback' && method === 'GET') {
        // No cookie here (Google navigates cross-site); the single-use `state` proves an admin started it.
        try {
          const email = await oauth.finish({ code: url.searchParams.get('code'), state: url.searchParams.get('state'), error: url.searchParams.get('error') });
          secrets.audit.add({ via: 'dashboard', account: email, action: 'account_connect', target: email, ok: true });
          log(`gmail: connected ${email}`);
          // Index its Sent folder in the background (does nothing if it was done before).
          contacts?.backfillPending().catch((err) => log(`contacted: ${err.message}`));
          redirect(res, `${config.publicUrl}/app?connected=${encodeURIComponent(email)}`);
        } catch (err) {
          secrets.audit.add({ via: 'dashboard', action: 'account_connect', ok: false, error: err.message });
          redirect(res, `${config.publicUrl}/app?error=${encodeURIComponent(err.message)}`);
        }
        return true;
      }
      if (pathname === '/discord/interactions' && method === 'POST' && discordBot) {
        // Discord itself calls this (no API key): every request is signature-checked in discord-bot.mjs.
        const raw = await readBody(req, { limit: 64 * 1024 });
        const out = await discordBot.handleInteraction(raw, req.headers);
        send(res, out.status, out.body);
        out.after?.().catch((err) => log(`discord bot: ${err.message}`));
        return true;
      }
      if (pathname === '/mcp') {
        const p = needPrincipal(req);
        const body = method === 'POST' ? await readJson(req, { limit: BODY_LIMIT }) : undefined;
        await mcp(req, res, p, body);
        return true;
      }
      const parts = pathname.split('/').filter(Boolean);
      if (parts[0] === 'api' && parts[1] === 'admin') {
        await handleAdmin(req, res, method, parts, url);
        return true;
      }
      if (parts[0] === 'api' && parts[1] === 'discord') {
        const p = needPrincipal(req);
        if (!discord) throw new HttpError(404, 'Discord is not available on this server');
        if (method === 'POST' && parts[2] === 'send' && parts.length === 3) {
          const body = (await readJson(req, { limit: 64 * 1024 })) ?? {};
          send(res, 200, await discord.sendAs(p, viaOf(p), { content: body.content, username: body.username, silent: body.silent }));
          return true;
        }
        if (method === 'GET' && parts[2] === 'status' && parts.length === 3) {
          requireScope(p, 'discord:send');
          send(res, 200, discord.status());
          return true;
        }
        throw new HttpError(404, 'not found');
      }
      if (parts[0] === 'api' && parts[1] === 'reminders') {
        const p = needPrincipal(req);
        if (!reminderApi) throw new HttpError(404, 'reminders are not available on this server');
        const via = viaOf(p);
        const [, , id, action] = parts;
        const body = async () => (await readJson(req, { limit: 64 * 1024 })) ?? {};
        if (!id && method === 'GET') {
          const q = url.searchParams;
          send(res, 200, await reminderApi.list(p, { state: q.get('state') ?? undefined, q: q.get('q') ?? undefined, dueBefore: q.get('dueBefore') ?? undefined, limit: num(q.get('limit')) }));
        } else if (!id && method === 'POST') send(res, 201, await reminderApi.create(p, via, await body()));
        else if (id && !action && method === 'GET') send(res, 200, reminderApi.get(p, id));
        else if (id && !action && method === 'PATCH') send(res, 200, await reminderApi.update(p, via, { ...(await body()), id }));
        else if (id && parts.length === 4 && method === 'POST' && action === 'snooze') send(res, 200, await reminderApi.snooze(p, via, { ...(await body()), id }));
        else if (id && parts.length === 4 && method === 'POST' && action === 'done') send(res, 200, await reminderApi.complete(p, via, { ...(await body()), id }));
        else if (id && parts.length === 4 && method === 'POST' && action === 'cancel') send(res, 200, await reminderApi.cancel(p, via, { id }));
        else throw new HttpError(404, 'not found');
        return true;
      }
      if (parts[0] === 'api' && parts[1] === 'mail') {
        await handleMail(req, res, method, parts, url);
        return true;
      }
      return false;
    },
  };
}
