import { canUseAccount, requireScope } from './auth.mjs';
import { randomToken } from './crypto.mjs';
import { humanizeHtml, humanizeText } from './gmail/humanize.mjs';
import { addressEmail, assertHeaderSafe, parseAddressList } from './gmail/mime.mjs';
import { cleanSendLog, createAppLog } from './applog.mjs';
import { HttpError } from './http.mjs';
import { checkRecipients } from './mail.mjs';
import { gmailLink } from './watch.mjs';

/**
 * Scheduled mail and follow-ups that stop when the other side answers.
 *
 * A sequence is step 0 plus follow-ups 1..n:
 *   - step 0 is a new mail (`send`), a reply to a message (`reply`), or a mail
 *     you already sent yourself from Gmail (`external`, nothing to send)
 *   - follow-up n is sent `afterDays` after step n-1 actually went out, as a
 *     reply in the same thread, only if nobody answered in the meantime
 *
 * Rows live in secrets.sqlite (`scheduled_mail`, bodies sealed with the master
 * key); every state change is appended to `scheduled_log`. A timer checks for
 * due rows every 30 s. A mail is sent as the API key that scheduled it, so its
 * scopes, accounts, daily cap, recipient rules and the global pause all apply
 * again at send time, and the send is in the audit log (via "scheduler").
 *
 * "Did they answer?" (three layers, cheapest first):
 *   1. onNewMail(): watch.mjs hands over every message Gmail added since its
 *      last poll (no extra Gmail call). A message in the sequence's thread, or
 *      (stop rule sender/domain) from that person / anyone at their company,
 *      stops the sequence within a minute.
 *   2. Right before a follow-up is sent: read the thread once.
 *   3. Same moment, stop rule sender/domain: one Gmail search for mail from
 *      them since step 0 went out (catches answers in a new thread).
 * Auto-replies (out of office) do not count. A bounce stops the sequence. You
 * writing in the thread yourself (from Gmail) stops it too.
 *
 * Failure handling: Gmail/network errors, 409 (reconnect needed), 429 (rate or
 * daily cap) and "sending paused" retry after 1, 5, 15, 60, 180, 360, 720 and
 * 1440 minutes; anything else (bad address, recipient rule) fails at once. A
 * failed step cancels its later follow-ups. A row found in "sending" at start
 * (the server died mid-send) becomes "unknown" and is never resent on its own.
 * A mail that was due while the server was off is sent when it starts again.
 */

export const OPEN_STATUSES = ['waiting', 'scheduled', 'retry'];
export const STOP_RULES = ['thread', 'sender', 'domain'];
export const RETRY_MINUTES = [1, 5, 15, 60, 180, 360, 720, 1440];
const MAX_FOLLOWUPS = 5;
const MAX_AFTER_DAYS = 90;
const MAX_AHEAD_DAYS = 366;
const MAX_BODY = 200_000;
const TICK_MS = 30_000;
const DUE_BATCH = 20;
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const VIA = 'scheduler';

/** Free mail providers: "anyone at their domain" would mean anyone at gmail.com, so these fall back to the exact sender. */
export const PUBLIC_DOMAINS = new Set([
  'gmail.com', 'googlemail.com', 'yahoo.com', 'yahoo.co.in', 'yahoo.co.uk', 'ymail.com', 'rocketmail.com', 'outlook.com', 'outlook.in', 'hotmail.com', 'live.com', 'msn.com',
  'icloud.com', 'me.com', 'mac.com', 'aol.com', 'proton.me', 'protonmail.com', 'pm.me', 'zoho.com', 'zohomail.com', 'zohomail.in', 'yandex.com', 'yandex.ru', 'gmx.com',
  'gmx.net', 'gmx.de', 'mail.com', 'rediffmail.com', 'fastmail.com', 'hey.com', 'tutanota.com', 'tuta.io', 'qq.com', '163.com', '126.com',
]);

const domainOf = (email) => email.split('@')[1] ?? '';
const iso = (d) => new Date(d).toISOString();
const short = (text, n = 300) => String(text ?? '').replace(/\s+/g, ' ').slice(0, n);

function safeEmail(addr) {
  try {
    return addressEmail(String(addr ?? ''));
  } catch {
    return null;
  }
}

/**
 * Who counts as "them" for a stop rule. `terms` are Gmail `from:` terms for
 * the search in layer 3; `matches(email)` tests one sender.
 */
export function stopMatcher(rule, recipients) {
  const emails = [...new Set(recipients.map((e) => e.toLowerCase()))];
  if (rule === 'thread') return { terms: [], matches: () => false };
  const domains = rule === 'domain' ? [...new Set(emails.map(domainOf).filter((d) => d && !PUBLIC_DOMAINS.has(d)))] : [];
  const exact = rule === 'domain' ? emails.filter((e) => PUBLIC_DOMAINS.has(domainOf(e))) : emails;
  return {
    terms: [...exact, ...domains.map((d) => `@${d}`)],
    matches(email) {
      const e = String(email).toLowerCase();
      const host = domainOf(e);
      return exact.includes(e) || domains.some((d) => host === d || host.endsWith(`.${d}`));
    },
  };
}

/** Out-of-office and other automatic answers: they do not stop follow-ups. */
export function isAutoReply({ subject = '', headers = {} }) {
  const submitted = String(headers['auto-submitted'] ?? '').trim().toLowerCase();
  if (submitted && submitted !== 'no') return true;
  if (headers['x-autoreply'] !== undefined || headers['x-autorespond'] !== undefined) return true;
  if (/auto[_-]?reply/i.test(headers.precedence ?? '')) return true;
  return /^\s*(automatic reply|auto[- ]?reply|autoreply|out of (the )?office|ooo\b|on leave|on vacation)/i.test(subject ?? '');
}

/** A delivery failure report for our mail. */
export function isBounce({ from = '', subject = '', headers = {} }) {
  if (/(^|[<\s])(mailer-daemon|postmaster)@/i.test(from ?? '')) return true;
  if (/multipart\/report/i.test(headers['content-type'] ?? '') && /delivery-status/i.test(headers['content-type'] ?? '')) return true;
  return /^\s*(delivery status notification \(failure\)|undeliverable|undelivered mail|mail delivery (failed|subsystem)|returned mail|delivery (has )?failed|failure notice)/i.test(subject ?? '');
}

/** reply | auto | bounce */
export function classify(message) {
  if (isBounce(message)) return 'bounce';
  if (isAutoReply(message)) return 'auto';
  return 'reply';
}

/**
 * Move a time that falls on a weekend or outside working hours (server local
 * time) to the next working hour, plus 0-19 random minutes so follow-ups do
 * not all land on the hour. Times inside working hours stay as they are.
 */
export function snapToWorkingHours(date, { startHour = 10, endHour = 18 } = {}, random = Math.random) {
  const d = new Date(date);
  let moved = false;
  for (let i = 0; i < 10; i++) {
    const day = d.getDay();
    if (day === 0 || day === 6 || d.getHours() >= endHour) {
      d.setDate(d.getDate() + 1);
      d.setHours(startHour, 0, 0, 0);
      moved = true;
    } else if (d.getHours() < startHour) {
      d.setHours(startHour, 0, 0, 0);
      moved = true;
    } else break;
  }
  if (moved) d.setTime(d.getTime() + Math.floor(random() * 20) * MIN);
  return d;
}

/** Worth trying again later: network, Gmail 5xx, reconnect needed, rate/daily cap, sending paused. */
export function isRetryable(err) {
  const s = err?.status;
  if (s === undefined) return true;
  if ([409, 429, 500, 502, 503, 504].includes(s)) return true;
  return s === 403 && /paused/i.test(err.message ?? '');
}

const withRe = (subject) => (/^\s*re:/i.test(subject ?? '') ? subject : `Re: ${subject ?? ''}`.trim());

export function stepLabel(row) {
  if (row.step > 0) return `Follow-up ${row.step}`;
  if (row.kind === 'external') return 'Your mail';
  return row.kind === 'reply' ? 'Scheduled reply' : 'Scheduled mail';
}

const fmt = (d) => new Date(d).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

/**
 * @param {{
 *   secrets: ReturnType<typeof import('./secrets.mjs').createSecretStore>,
 *   gmail: ReturnType<typeof import('./gmail/client.mjs').createGmailClient>,
 *   mail: ReturnType<typeof import('./mail.mjs').createMail>,
 *   sealer: ReturnType<typeof import('./crypto.mjs').createSealer>,
 *   notify?: (channel: string, text: string, meta?: { account?: string, ref?: string }) => Promise<unknown>,
 *   now?: () => Date,
 *   random?: () => number,
 *   log?: (line: string) => void,
 * }} deps
 */
export function createScheduler({ secrets, gmail, mail, sealer, notify = async () => {}, now = () => new Date(), random = Math.random, log = () => {} }) {
  let timer;
  let running = false;
  let ticks = 0;

  const seal = (body) => sealer.seal(JSON.stringify(body));
  const openBody = (row) => JSON.parse(sealer.open(row.sealedBody));
  const tell = (channel, text, row) => Promise.resolve(notify(channel, text, { account: row.account, ref: row.sequenceId })).catch(() => {});
  const appLog = createAppLog({ secrets });
  /**
   * Every scheduler event goes to its own log (scheduled_log) and, mapped onto the standard,
   * to the job-search log (applog.mjs recordScheduled: scheduled / cancelled / delivery_failure).
   */
  function recordLog(e) {
    secrets.scheduledLog.add(e);
    try {
      const row = e.mailId ? secrets.scheduled.get(e.mailId) : secrets.scheduled.sequence(e.sequenceId)[0];
      if (!row) return;
      const logOf = (r) => {
        try {
          return r && openBody(r).log;
        } catch {
          return undefined;
        }
      };
      const log = logOf(row) ?? logOf(secrets.scheduled.sequence(row.sequenceId)[0]);
      appLog.recordScheduled({ entry: e, row, log });
    } catch {
      // the job-search log must never break scheduling
    }
  }
  const addLog = (row, event, detail) => recordLog({ mailId: row.id, sequenceId: row.sequenceId, account: row.account, event, detail });
  const who = (row) => short(row.recipients.join(', '), 120) || '(no recipient)';

  function view(row, { withBody = false } = {}) {
    const { sealedBody, ...rest } = row;
    const out = { ...rest, label: stepLabel(row) };
    if (withBody) {
      try {
        const b = openBody(row);
        out.text = b.text ?? '';
        out.html = b.html ?? '';
      } catch {
        out.text = null;
      }
    }
    return out;
  }

  function sequenceView(sequenceId, { withBody = false, withLog = false } = {}) {
    const rows = secrets.scheduled.sequence(sequenceId);
    if (!rows.length) throw new HttpError(404, `no scheduled mail ${sequenceId}`);
    return {
      sequenceId,
      account: rows[0].account,
      stopIf: rows[0].stopIf,
      recipients: rows[0].recipients,
      steps: rows.map((r) => view(r, { withBody })),
      ...(withLog ? { log: secrets.scheduledLog.sequence(sequenceId) } : {}),
    };
  }

  /** The key that scheduled the row, as it is now (revoked = null). */
  function principalFor(row) {
    const key = row.keyId ? secrets.keys.get(row.keyId) : undefined;
    if (!key || key.revokedAt) return null;
    return { kind: 'scheduler', keyId: key.id, name: key.name, scopes: key.scopes, accounts: key.accounts, sendDailyCap: key.sendDailyCap, recipientRules: key.recipientRules };
  }

  function audit(p, via, account, action, target, ok, error, detail) {
    secrets.audit.add({ keyId: p.keyId, keyName: p.name, via, account: account ?? null, action, target: target ?? null, ok, error: error ?? null, detail });
  }

  // ---------- validation ----------
  function parseWhen(value) {
    if (value === undefined || value === null || value === '') return now();
    const d = typeof value === 'number' ? new Date(value) : new Date(String(value));
    if (Number.isNaN(d.getTime())) throw new HttpError(400, 'sendAt: an ISO date-time such as 2026-12-01T10:00:00+05:30');
    if (d.getTime() > now().getTime() + MAX_AHEAD_DAYS * DAY) throw new HttpError(400, `sendAt: at most ${MAX_AHEAD_DAYS} days ahead`);
    return d;
  }

  function cleanText(v, label) {
    if (v === undefined || v === null) return '';
    if (typeof v !== 'string') throw new HttpError(400, `${label} must be a string`);
    if (v.length > MAX_BODY) throw new HttpError(400, `${label}: at most ${MAX_BODY} characters`);
    return v;
  }

  function cleanAttachments(list) {
    if (list === undefined || list === null) return [];
    if (!Array.isArray(list) || list.some((a) => typeof a !== 'string' || !a)) throw new HttpError(400, 'attachments: attachment ids (att_...) or file names inside the attachments folder');
    // Fail now (attachments off, unknown id, missing file), not days later when the mail is due.
    if (list.length) mail.checkAttachments?.(list);
    return list;
  }

  function cleanStop(v) {
    const rule = v === undefined || v === null || v === '' ? 'domain' : String(v);
    if (!STOP_RULES.includes(rule)) throw new HttpError(400, `stopIf: ${STOP_RULES.join(' | ')}`);
    return rule;
  }

  /** Agent text cleaned up once, at schedule time, so what get_scheduled shows is what is sent. */
  const human = (text, html, exact) => (exact ? { text, html } : { text: humanizeText(text), html: humanizeHtml(html) });

  function cleanFollowUps(list, { min = 0, exact = false } = {}) {
    if (list === undefined || list === null) list = [];
    if (!Array.isArray(list)) throw new HttpError(400, 'followUps: an array of { afterDays, text }');
    if (list.length < min) throw new HttpError(400, 'followUps: give at least one { afterDays, text }');
    if (list.length > MAX_FOLLOWUPS) throw new HttpError(400, `followUps: at most ${MAX_FOLLOWUPS}`);
    return list.map((f, i) => {
      const afterDays = Number(f?.afterDays);
      if (!Number.isFinite(afterDays) || afterDays <= 0 || afterDays > MAX_AFTER_DAYS) throw new HttpError(400, `followUps[${i}].afterDays: more than 0, at most ${MAX_AFTER_DAYS}`);
      const { text, html } = human(cleanText(f.text, `followUps[${i}].text`), cleanText(f.html, `followUps[${i}].html`), exact);
      if (!text.trim() && !html.trim()) throw new HttpError(400, `followUps[${i}]: text or html is required`);
      return { afterDays, text, html, attachments: cleanAttachments(f.attachments) };
    });
  }

  /** When a follow-up is due: `afterDays` after `base`, moved into working hours if that setting is on, never in the past. */
  function followupDue(base, afterDays) {
    const s = secrets.settings.get();
    let d = new Date(new Date(base).getTime() + afterDays * DAY);
    if (s.followupSnap) d = snapToWorkingHours(d, { startHour: s.workStartHour, endHour: s.workEndHour }, random);
    return d.getTime() < now().getTime() ? now() : d;
  }

  function followupRows(followUps, ctx) {
    return followUps.map((f, i) => ({
      id: `sm_${randomToken(9)}`,
      sequenceId: ctx.sequenceId,
      step: i + 1,
      kind: 'followup',
      keyId: ctx.keyId,
      keyName: ctx.keyName,
      via: ctx.via,
      account: ctx.account,
      to: ctx.to,
      cc: ctx.cc,
      recipients: ctx.recipients,
      subject: withRe(ctx.subject),
      // Follow-ups are logged as follow_up; company and role come with them (or from the thread).
      sealedBody: seal({ text: f.text, html: f.html, log: { ...(ctx.log ?? {}), event: 'follow_up' } }),
      attachments: f.attachments,
      afterDays: f.afterDays,
      stopIf: ctx.stopIf,
      status: 'waiting',
    }));
  }

  // ---------- stopping a sequence ----------
  /** Cancel every open row of a sequence. Returns how many were cancelled. */
  function cancelOpen(rows, reason) {
    let n = 0;
    for (const r of rows) if (OPEN_STATUSES.includes(r.status) && secrets.scheduled.update(r.id, { status: 'cancelled', reason, due_at: null }, { onlyIfStatus: OPEN_STATUSES })) n++;
    return n;
  }

  /** They answered (or bounced, or you wrote yourself): stop what is left, log it, tell the right channel. */
  async function stopSequence(first, found) {
    const rows = secrets.scheduled.sequence(first.sequenceId);
    const reason = { replied: 'replied', bounced: 'bounced', you_wrote: 'you-wrote' }[found.kind];
    const n = cancelOpen(rows, reason);
    if (!n) return 0;
    recordLog({ sequenceId: first.sequenceId, account: first.account, event: found.kind, detail: { messageId: found.messageId, from: found.from, subject: found.subject, otherThread: Boolean(found.otherThread), cancelled: n } });
    const link = found.messageId ? ` ${gmailLink(first.account, found.messageId)}` : '';
    const subject = short(first.subject, 100);
    if (found.kind === 'replied') {
      const viaOther = found.from && !first.recipients.includes(found.from) ? ` (you wrote to ${who(first)})` : '';
      await tell('replies', `${found.from}${viaOther} replied${found.otherThread ? ' in a new thread' : ''} ("${short(found.subject, 100)}") on ${first.account}. Stopped ${n} follow-up(s) of "${subject}".${link}`, first);
    } else if (found.kind === 'you_wrote') {
      await tell('replies', `You wrote in the thread "${subject}" yourself (${first.account}), so ${n} scheduled follow-up(s) to ${who(first)} were stopped.${link}`, first);
    } else {
      await tell('failures', `Bounce: mail to ${who(first)} ("${subject}") could not be delivered. Stopped ${n} follow-up(s). Check the address.${link}`, first);
    }
    return n;
  }

  /** Layers 2 and 3: read the thread, then (sender/domain rule) search for mail from them since step 0 went out. */
  async function checkAnswered(first, rows) {
    const account = first.account;
    const ours = new Set(rows.map((r) => r.sentMessageId).filter(Boolean));
    if (first.threadId) {
      const thread = await gmail.getThread(account, first.threadId);
      const msgs = thread.messages ?? [];
      const at = msgs.findIndex((m) => m.id === first.sentMessageId);
      const later = at >= 0 ? msgs.slice(at + 1) : msgs.filter((m) => m.receivedAt && first.sentAt && m.receivedAt >= first.sentAt);
      for (const m of later) {
        if (ours.has(m.id) || m.labelIds?.includes('DRAFT')) continue;
        const from = safeEmail(m.from);
        if (!from) continue;
        if (from === account) return { kind: 'you_wrote', messageId: m.id, from, subject: m.subject };
        const c = classify(m);
        if (c === 'auto') continue;
        return { kind: c === 'bounce' ? 'bounced' : 'replied', messageId: m.id, from, subject: m.subject };
      }
    }
    const matcher = stopMatcher(first.stopIf, first.recipients);
    if (matcher.terms.length && first.sentAt) {
      const after = Math.floor((new Date(first.sentAt).getTime() - MIN) / 1000);
      const ids = await gmail.listIds(account, `from:(${matcher.terms.join(' OR ')}) after:${after} -in:sent -in:drafts -in:chats`, 10);
      for (const id of ids) {
        if (ours.has(id)) continue;
        const m = await gmail.getMeta(account, id);
        if (m.threadId && m.threadId === first.threadId) continue; // judged above
        if (m.receivedAt && m.receivedAt < first.sentAt) continue;
        const from = safeEmail(m.from);
        if (!from || from === account || !matcher.matches(from)) continue;
        if (classify(m) !== 'reply') continue;
        return { kind: 'replied', messageId: id, from, subject: m.subject, otherThread: true };
      }
    }
    return null;
  }

  // ---------- sending ----------
  async function failAttempt(row, err, attempts, stage) {
    const message = short(err?.message ?? err);
    const label = stepLabel(row);
    if (isRetryable(err) && attempts < RETRY_MINUTES.length) {
      const next = new Date(now().getTime() + RETRY_MINUTES[attempts - 1] * MIN);
      secrets.scheduled.update(row.id, { status: 'retry', attempts, last_error: message, due_at: iso(next) });
      addLog(row, 'retry', { stage, attempt: attempts, error: message, nextAt: iso(next) });
      if (attempts === 1) await tell('failures', `${label} to ${who(row)} ("${short(row.subject, 80)}") from ${row.account} not sent yet: ${message}. Retrying (next ${fmt(next)}, up to ${RETRY_MINUTES.length} tries over about 2 days).`, row);
      return;
    }
    secrets.scheduled.update(row.id, { status: 'failed', attempts, last_error: message, reason: message, due_at: null });
    const later = secrets.scheduled.sequence(row.sequenceId).filter((r) => r.step > row.step);
    const n = cancelOpen(later, 'previous-failed');
    addLog(row, 'failed', { stage, attempt: attempts, error: message, cancelledLater: n });
    await tell('failures', `${label} to ${who(row)} ("${short(row.subject, 80)}") from ${row.account} FAILED after ${attempts} tr${attempts === 1 ? 'y' : 'ies'}: ${message}.${n ? ` ${n} later follow-up(s) cancelled.` : ''} Fix it and schedule again.`, row);
  }

  async function processRow(row) {
    const p = principalFor(row);
    if (!p) {
      const n = cancelOpen(secrets.scheduled.sequence(row.sequenceId).filter((r) => r.step >= row.step), 'key-revoked');
      addLog(row, 'cancelled', { reason: 'key-revoked', cancelled: n });
      await tell('failures', `${stepLabel(row)} to ${who(row)} cancelled: the API key "${row.keyName}" that scheduled it was revoked.`, row);
      return;
    }
    const rows = secrets.scheduled.sequence(row.sequenceId);
    const first = rows[0];
    if (row.step > 0) {
      let found;
      try {
        found = await checkAnswered(first, rows);
      } catch (err) {
        // Never send a follow-up without knowing whether they answered.
        return failAttempt(row, err, row.attempts + 1, 'reply-check');
      }
      if (found) return void (await stopSequence(first, found));
    }
    if (!secrets.scheduled.update(row.id, { status: 'sending', attempts: row.attempts + 1 }, { onlyIfStatus: ['scheduled', 'retry', 'unknown'] })) return;
    let result;
    try {
      const body = openBody(row);
      // Already cleaned when scheduled: send as stored (mail.mjs still adds the HTML part and the quote).
      const common = { account: row.account, text: body.text || undefined, html: body.html || undefined, exact: true, attachments: row.attachments.length ? row.attachments : undefined, log: body.log };
      if (row.kind === 'send') {
        result = await mail.send(p, VIA, { ...common, to: row.to, cc: row.cc, bcc: row.bcc, subject: row.subject });
      } else if (row.kind === 'reply') {
        result = await mail.reply(p, VIA, { ...common, messageId: row.replyToMessageId, replyAll: Boolean(body.replyAll), send: true });
      } else {
        const prev = [...rows].reverse().find((r) => r.step < row.step && r.sentMessageId);
        if (!prev) throw new HttpError(400, 'no earlier mail of this sequence was sent');
        result = await mail.reply(p, VIA, { ...common, messageId: prev.sentMessageId, replyAll: true, send: true });
      }
    } catch (err) {
      return failAttempt(row, err, row.attempts + 1, 'send');
    }
    const sentAt = now();
    secrets.scheduled.update(row.id, { status: 'sent', sent_message_id: result.messageId, sent_at: iso(sentAt), thread_id: result.threadId ?? row.threadId, last_error: null, due_at: null });
    addLog(row, 'sent', { messageId: result.messageId, threadId: result.threadId, attempt: row.attempts + 1, late: row.sendAt ? Math.max(0, Math.round((sentAt.getTime() - new Date(row.sendAt).getTime()) / MIN)) : 0 });
    let nextText = '';
    const next = rows.find((r) => r.step === row.step + 1 && r.status === 'waiting');
    if (next) {
      const due = followupDue(sentAt, next.afterDays);
      if (secrets.scheduled.update(next.id, { status: 'scheduled', send_at: iso(due), due_at: iso(due) }, { onlyIfStatus: 'waiting' })) {
        addLog(next, 'scheduled', { dueAt: iso(due), afterDays: next.afterDays });
        nextText = ` Follow-up ${next.step} on ${fmt(due)} unless they reply.`;
      }
    }
    await tell('sent', `${stepLabel(row)} sent from ${row.account} to ${who(row)}: "${short(row.subject, 100)}".${nextText}`, row);
  }

  async function tick() {
    if (running) return { skipped: true };
    running = true;
    try {
      if (secrets.settings.get().sendPaused) return { paused: true, processed: 0 };
      const due = secrets.scheduled.due(iso(now()), DUE_BATCH);
      for (const row of due) {
        try {
          await processRow(row);
        } catch (err) {
          log(`schedule: ${row.id}: ${err.message}`);
        }
      }
      if (++ticks % 720 === 1) secrets.notifications.prune();
      return { processed: due.length };
    } finally {
      running = false;
    }
  }

  /** Rows the server was sending when it stopped: we cannot know whether Gmail got them. */
  async function recover() {
    for (const r of secrets.scheduled.byStatus('sending')) {
      secrets.scheduled.update(r.id, { status: 'unknown', reason: 'server stopped while sending', due_at: null });
      addLog(r, 'unknown', { reason: 'server stopped while sending' });
      await tell('failures', `${stepLabel(r)} to ${who(r)} ("${short(r.subject, 80)}") may or may not have been sent: the server stopped while sending. Look in Gmail > Sent, then press Send now or Cancel in the dashboard (Scheduled).`, r);
    }
  }

  const kick = () => {
    if (timer) setTimeout(() => tick().catch((err) => log(`schedule: ${err.message}`)), 0).unref?.();
  };

  function ownRows(p, id) {
    const rows = id.startsWith('seq_') ? secrets.scheduled.sequence(id) : (() => {
      const r = secrets.scheduled.get(id);
      return r ? secrets.scheduled.sequence(r.sequenceId) : [];
    })();
    if (!rows.length) throw new HttpError(404, `no scheduled mail ${id}`);
    if (!canUseAccount(p, rows[0].account)) throw new HttpError(403, `this API key may not use ${rows[0].account}`);
    return rows;
  }

  return {
    /** Schedule a new mail (or a reply) and its follow-ups. */
    async create(p, via, input = {}) {
      requireScope(p, 'mail:send');
      const account = mail.resolveAccount(p, input.account);
      try {
        const stopIf = cleanStop(input.stopIf);
        const sendAt = parseWhen(input.sendAt);
        const followUps = cleanFollowUps(input.followUps, { exact: Boolean(input.exact) });
        const { text, html } = human(cleanText(input.text, 'text'), cleanText(input.html, 'html'), Boolean(input.exact));
        if (!text.trim() && !html.trim()) throw new HttpError(400, 'text or html is required');
        const attachments = cleanAttachments(input.attachments);
        cleanSendLog(input.log); // 400 now, not when the mail is due
        const log = input.log ?? undefined;
        const rules = p.recipientRules ?? { allow: [], block: [] };
        let first;
        if (input.replyToMessageId) {
          const orig = await gmail.getMessage(account, String(input.replyToMessageId));
          const notSelf = (e) => e && e !== account;
          let rcpt = parseAddressList(orig.replyTo || orig.from).map(safeEmail).filter(notSelf);
          if (!rcpt.length) rcpt = parseAddressList(orig.to).map(safeEmail).filter(notSelf);
          if (input.replyAll) rcpt = [...rcpt, ...[...parseAddressList(orig.to), ...parseAddressList(orig.cc)].map(safeEmail).filter(notSelf)];
          rcpt = [...new Set(rcpt)].sort();
          if (!rcpt.length) throw new HttpError(400, 'could not work out who to reply to');
          checkRecipients(rcpt, rules);
          first = { kind: 'reply', to: [], cc: [], bcc: [], recipients: rcpt, subject: withRe(orig.subject), replyToMessageId: String(input.replyToMessageId), threadId: orig.threadId, replyAll: Boolean(input.replyAll) };
        } else {
          const to = parseAddressList(input.to);
          const cc = parseAddressList(input.cc);
          const bcc = parseAddressList(input.bcc);
          const all = [...to, ...cc, ...bcc].map(addressEmail);
          if (!all.length) throw new HttpError(400, 'at least one recipient (to, cc or bcc) is required');
          const subject = String(input.subject ?? '');
          assertHeaderSafe('subject', subject);
          if (!subject.trim()) throw new HttpError(400, 'subject is required');
          checkRecipients(all, rules);
          first = { kind: 'send', to, cc, bcc, recipients: [...new Set(all)].sort(), subject };
        }
        if (!input.allowDuplicate) {
          const dup = secrets.scheduled.openDuplicate(account, first.recipients, first.subject);
          if (dup) throw new HttpError(409, `already scheduled to the same people with the same subject: ${dup} (pass allowDuplicate: true to schedule it again)`);
        }
        const sequenceId = `seq_${randomToken(9)}`;
        const ctx = { sequenceId, keyId: p.keyId, keyName: p.name, via, account, to: first.to, cc: first.cc, recipients: first.recipients, subject: first.subject, stopIf, log: log && { company: log.company, role: log.role } };
        const step0 = {
          id: `sm_${randomToken(9)}`,
          sequenceId,
          step: 0,
          kind: first.kind,
          keyId: p.keyId,
          keyName: p.name,
          via,
          account,
          to: first.to,
          cc: first.cc,
          bcc: first.bcc,
          recipients: first.recipients,
          subject: first.subject,
          sealedBody: seal({ text, html, replyAll: first.replyAll, log }),
          attachments,
          replyToMessageId: first.replyToMessageId,
          threadId: first.threadId,
          stopIf,
          status: 'scheduled',
          sendAt: iso(sendAt),
          dueAt: iso(sendAt),
        };
        secrets.scheduled.insertMany([step0, ...followupRows(followUps, ctx)]);
        recordLog({ mailId: step0.id, sequenceId, account, event: 'created', detail: { by: p.name, via, kind: first.kind, sendAt: step0.sendAt, followUps: followUps.map((f) => f.afterDays), stopIf } });
        audit(p, via, account, 'schedule', sequenceId, true, null, { sendAt: step0.sendAt, followUps: followUps.length, to: first.recipients });
        kick();
        return sequenceView(sequenceId);
      } catch (err) {
        audit(p, via, account, 'schedule', null, false, err.message);
        throw err;
      }
    },

    /** Follow-ups for a mail you already sent (from Gmail or anywhere): `messageId` must carry the SENT label. */
    async followUp(p, via, input = {}) {
      requireScope(p, 'mail:send');
      const account = mail.resolveAccount(p, input.account);
      try {
        if (!input.messageId) throw new HttpError(400, 'messageId: the mail you sent (from search_mail with "in:sent")');
        const stopIf = cleanStop(input.stopIf);
        const followUps = cleanFollowUps(input.followUps, { min: 1, exact: Boolean(input.exact) });
        const msg = await gmail.getMessage(account, String(input.messageId));
        if (!msg.labelIds?.includes('SENT')) throw new HttpError(400, 'messageId must be a mail you sent (it has no SENT label)');
        const to = parseAddressList(msg.to);
        const cc = parseAddressList(msg.cc);
        const recipients = [...new Set([...to, ...cc].map(safeEmail).filter((e) => e && e !== account))].sort();
        if (!recipients.length) throw new HttpError(400, 'that mail has no recipient other than you');
        checkRecipients(recipients, p.recipientRules ?? { allow: [], block: [] });
        if (!input.allowDuplicate) {
          const dup = secrets.scheduled.followupDuplicate(account, String(input.messageId));
          if (dup) throw new HttpError(409, `follow-ups for this mail are already scheduled: ${dup} (pass allowDuplicate: true to add more)`);
        }
        const anchor = msg.receivedAt ? new Date(msg.receivedAt) : now();
        const sequenceId = `seq_${randomToken(9)}`;
        const ctx = { sequenceId, keyId: p.keyId, keyName: p.name, via, account, to, cc, recipients, subject: msg.subject ?? '', stopIf };
        const step0 = { id: `sm_${randomToken(9)}`, sequenceId, step: 0, kind: 'external', keyId: p.keyId, keyName: p.name, via, account, to, cc, recipients, subject: msg.subject ?? '', sealedBody: seal({}), threadId: msg.threadId, stopIf, status: 'sent', sentMessageId: String(input.messageId), sentAt: iso(anchor), sendAt: iso(anchor) };
        const rows = followupRows(followUps, ctx);
        const due = followupDue(anchor, rows[0].afterDays);
        Object.assign(rows[0], { status: 'scheduled', sendAt: iso(due), dueAt: iso(due) });
        secrets.scheduled.insertMany([step0, ...rows]);
        recordLog({ mailId: step0.id, sequenceId, account, event: 'created', detail: { by: p.name, via, kind: 'external', messageId: step0.sentMessageId, firstFollowUp: iso(due), followUps: followUps.map((f) => f.afterDays), stopIf } });
        audit(p, via, account, 'schedule_followup', sequenceId, true, null, { messageId: step0.sentMessageId, followUps: followUps.length, to: recipients });
        kick();
        return sequenceView(sequenceId);
      } catch (err) {
        audit(p, via, account, 'schedule_followup', null, false, err.message);
        throw err;
      }
    },

    /** Rows newest first. `status`: one status, a list, or "open" (not yet sent or given up). */
    list(p, { status, account, sequenceId, limit } = {}) {
      requireScope(p, 'mail:read');
      if (account && !canUseAccount(p, account)) throw new HttpError(403, `this API key may not use ${account}`);
      const statuses = status === 'open' ? [...OPEN_STATUSES, 'sending', 'unknown'] : typeof status === 'string' && status ? status.split(',') : status;
      return secrets.scheduled.list({ status: statuses, account: account?.toLowerCase(), accounts: p.accounts, sequenceId, limit }).map((r) => view(r));
    },

    /** One sequence (by its id or any of its mail ids) with bodies and its full log. */
    get(p, id) {
      requireScope(p, 'mail:read');
      const rows = ownRows(p, String(id));
      return sequenceView(rows[0].sequenceId, { withBody: true, withLog: true });
    },

    /** The log across sequences, newest first (for agents: "what happened since id N?"). */
    history(p, { after, account, event, limit } = {}) {
      requireScope(p, 'mail:read');
      if (account && !canUseAccount(p, account)) throw new HttpError(403, `this API key may not use ${account}`);
      return secrets.scheduledLog.list({ after, account: account?.toLowerCase(), accounts: p.accounts, event, limit });
    },

    /** Cancel a sequence (its id or its step-0 id) or one follow-up and the ones after it. */
    cancel(p, via, id) {
      requireScope(p, 'mail:send');
      const rows = ownRows(p, String(id));
      const target = rows.find((r) => r.id === id);
      const from = target ? target.step : 0;
      const n = cancelOpen(rows.filter((r) => r.step >= from), 'by-you');
      if (!n && !rows.some((r) => r.step >= from && r.status === 'unknown')) throw new HttpError(409, 'nothing left to cancel: already sent, cancelled or failed');
      for (const r of rows) if (r.step >= from && r.status === 'unknown') secrets.scheduled.update(r.id, { status: 'cancelled', reason: 'by-you' }, { onlyIfStatus: 'unknown' });
      recordLog({ mailId: target?.id ?? null, sequenceId: rows[0].sequenceId, account: rows[0].account, event: 'cancelled', detail: { by: p.name, via, fromStep: from } });
      audit(p, via, rows[0].account, 'schedule_cancel', rows[0].sequenceId, true);
      return sequenceView(rows[0].sequenceId);
    },

    /** Send one row now instead of at its time (also: retry a failed-for-now or "unknown" row). */
    async sendNow(p, via, id) {
      requireScope(p, 'mail:send');
      const rows = ownRows(p, String(id));
      const row = rows.find((r) => r.id === id) ?? rows.find((r) => ['scheduled', 'retry', 'unknown'].includes(r.status));
      if (!row) throw new HttpError(409, 'nothing to send now in this sequence');
      if (row.status === 'waiting') throw new HttpError(409, `waiting for step ${row.step - 1} to be sent first`);
      if (!['scheduled', 'retry', 'unknown'].includes(row.status)) throw new HttpError(409, `already ${row.status}`);
      recordLog({ mailId: row.id, sequenceId: row.sequenceId, account: row.account, event: 'send_now', detail: { by: p.name, via, was: row.status } });
      secrets.scheduled.update(row.id, { due_at: iso(now()) });
      await processRow({ ...secrets.scheduled.get(row.id) });
      return sequenceView(row.sequenceId, { withLog: true });
    },

    tick,
    recover,

    /**
     * Layer 1, called by watch.mjs with every message Gmail added for `email`.
     * Costs Gmail calls only while that account has follow-ups pending.
     */
    async onNewMail(email, added) {
      const active = secrets.scheduled.activeSequences(email);
      if (!active.length) return;
      const needSender = active.some((s) => s.stopIf !== 'thread');
      const metas = new Map();
      const meta = async (id) => {
        if (!metas.has(id)) metas.set(id, await gmail.getMeta(email, id));
        return metas.get(id);
      };
      for (const m of added) {
        const labels = m.labelIds ?? [];
        if (['DRAFT', 'SPAM', 'TRASH', 'CHAT'].some((l) => labels.includes(l))) continue;
        if (secrets.scheduled.bySentMessage(email, m.id)) continue; // a mail this scheduler sent
        const inThread = active.filter((s) => s.threadId && s.threadId === m.threadId);
        if (labels.includes('SENT')) {
          for (const s of inThread) {
            const rows = secrets.scheduled.sequence(s.sequenceId);
            if (rows.some((r) => r.status === 'sending' || r.sentMessageId === m.id)) continue; // our own send in flight
            await stopSequence(s, { kind: 'you_wrote', messageId: m.id, from: email, subject: (await meta(m.id)).subject });
          }
          continue;
        }
        if (!inThread.length && !needSender) continue;
        const mm = await meta(m.id);
        const from = safeEmail(mm.from);
        if (!from || from === email) continue;
        const kind = classify(mm);
        const targets = active.filter((s) => (s.threadId && s.threadId === m.threadId) || stopMatcher(s.stopIf, s.recipients).matches(from));
        for (const s of targets) {
          const sameThread = s.threadId === m.threadId;
          if (kind === 'bounce') {
            if (sameThread) await stopSequence(s, { kind: 'bounced', messageId: m.id, from, subject: mm.subject });
          } else if (kind === 'auto') {
            recordLog({ sequenceId: s.sequenceId, account: email, event: 'auto_reply_ignored', detail: { messageId: m.id, from, subject: mm.subject } });
            await tell('replies', `Auto-reply from ${from} ("${short(mm.subject, 80)}") ignored: follow-ups of "${short(s.subject, 80)}" stay scheduled.`, s);
          } else {
            await stopSequence(s, { kind: 'replied', messageId: m.id, from, subject: mm.subject, otherThread: !sameThread });
          }
        }
      }
    },

    status: () => ({ running, counts: secrets.scheduled.counts() }),

    async start() {
      if (timer) return;
      await recover();
      timer = setInterval(() => tick().catch((err) => log(`schedule: ${err.message}`)), TICK_MS);
      timer.unref?.();
      setTimeout(() => tick().catch((err) => log(`schedule: ${err.message}`)), 5_000).unref?.();
    },
    stop() {
      clearInterval(timer);
      timer = undefined;
    },
  };
}
