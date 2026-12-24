import { createHash } from 'node:crypto';
import { canUseAccount, requireScope } from './auth.mjs';
import { HttpError } from './http.mjs';

/**
 * The one job-search log, kept on the server (table app_log in secrets.sqlite).
 *
 *   - mail.mjs writes a row for every mail it sends (send, reply, draft sent, scheduled
 *     mail and follow-ups), so nobody has to log a send separately.
 *   - Agents pass `log: { event, company, role, note, ... }` in the same send/reply/schedule
 *     call. Replies and follow-ups take company and role from the thread when not given.
 *   - Mail that arrives in a logged thread is written as `recruiter_reply` (index.mjs, watcher).
 *   - Anything else (a mail sent from Gmail by hand, a call, a rejection) goes in with
 *     POST /api/mail/log; older logs (the resume library's JSONL) with POST /api/mail/log/import.
 */

/**
 * THE STANDARD. Every row has one of these events and one of these statuses; nothing else
 * is stored. Writers: S = server, automatically; A = agent `log` on a send; M = by hand
 * (add_log_entry / POST /api/mail/log); X = extension; I = import.
 */
export const LOG_EVENTS = {
  application: 'first mail (or form) for a role (S/A/M/I)',
  follow_up: 'follow-up mail, scheduled or by hand (S/A/M/I)',
  reply: 'our reply in a thread (S/A/M/I)',
  mail: 'other mail sent through the server (S)',
  recruiter_reply: 'mail from them in a logged thread (S/M/I)',
  scheduled: 'a mail or follow-up was queued; extra.sendAt (S)',
  cancelled: 'queued mail stopped; extra.reason: replied | bounced | you-wrote | by-you | key-revoked (S/M)',
  delivery_failure: 'bounce or send failure; extra.error (S/M/I)',
  portal_application: 'applied on a job site / ATS (X/M/I)',
  interview: 'interview scheduled or done (X/M/I)',
  offer: 'offer (X/M/I)',
  rejection: 'rejection (X/M/I)',
  call: 'phone or video call (M/I)',
  note: 'anything else; extra.kind says what (M/I)',
};
export const LOG_STATUSES = ['sent', 'received', 'scheduled', 'cancelled', 'failed', 'done'];
/** Events an agent may name in `log.event` on a send (the server fills reply/mail itself). */
export const SEND_EVENTS = ['application', 'follow_up', 'reply', 'mail'];
export const LOG_EVENTS_HINT = Object.keys(LOG_EVENTS).join(' | ');

/** Other spellings seen in older logs and from agents, mapped onto the standard. */
const SYNONYMS = {
  applied: 'application', apply: 'application', application_sent: 'application', cold_email: 'application', outreach: 'application',
  eligibility_inquiry: 'application', referral_request: 'application', application_outreach: 'application', opportunity_inquiry: 'application',
  walk_in_eligibility_inquiry: 'application', inquiry: 'application', application_additional_recipient: 'application', application_resend: 'application',
  schedule_cancelled: 'cancelled', portal_application_receipt: 'recruiter_reply', screening_details_sent: 'reply',
  followup: 'follow_up', follow: 'follow_up', reminder: 'follow_up', nudge: 'follow_up',
  reply_with_details: 'reply', manual_message_sent: 'reply', response: 'reply',
  recruiter_inquiry: 'recruiter_reply', recruiter_response: 'recruiter_reply', application_receipt: 'recruiter_reply', received: 'recruiter_reply', inbound: 'recruiter_reply',
  bounce: 'delivery_failure', bounced: 'delivery_failure', delivery_failed: 'delivery_failure', failed: 'delivery_failure',
  portal: 'portal_application', ats_application: 'portal_application', form_submitted: 'portal_application',
  interview_scheduled: 'interview', screening: 'interview', rejected: 'rejection', declined: 'rejection', offered: 'offer',
  phone_call: 'call', canceled: 'cancelled', queued: 'scheduled',
};
const STATUS_SYNONYMS = { gmail_sent_verified: 'sent', verified: 'sent', delivered: 'sent', replied: 'received', bounced: 'failed', error: 'failed', completed: 'done', applied: 'done', canceled: 'cancelled' };

const slug = (v) => String(v).trim().toLowerCase().replace(/[\s-]+/g, '_');

/** A standard event name, or undefined. */
export function standardEvent(v) {
  if (v === undefined || v === null || v === '') return undefined;
  const e = slug(v);
  return LOG_EVENTS[e] ? e : SYNONYMS[e];
}

/** A standard status: known spelling, or by prefix (gmail_sent_* -> sent), else undefined. */
export function standardStatus(v) {
  if (v === undefined || v === null || v === '') return undefined;
  const s = slug(v);
  if (LOG_STATUSES.includes(s)) return s;
  if (STATUS_SYNONYMS[s]) return STATUS_SYNONYMS[s];
  const hit = LOG_STATUSES.find((x) => s.includes(x)) ?? Object.keys(STATUS_SYNONYMS).find((x) => s.includes(x));
  return hit ? (STATUS_SYNONYMS[hit] ?? hit) : undefined;
}

const NAMED = ['event', 'company', 'role', 'status'];
const MAX_EXTRA_KEYS = 30;
const MAX_VALUE = 4000;

const str = (v) => (v === undefined || v === null || v === '' ? undefined : String(v).trim() || undefined);
const isoOrNull = (v) => {
  if (v === undefined || v === null || v === '') return undefined;
  const d = typeof v === 'number' || /^\d{12,}$/.test(String(v)) ? new Date(Number(v)) : new Date(String(v));
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
};
const emailsOf = (v) =>
  (Array.isArray(v) ? v : String(v ?? '').split(','))
    .map((x) => {
      const s = String(x).trim();
      const m = /<([^>]+)>/.exec(s);
      return (m ? m[1] : s).trim().toLowerCase();
    })
    .filter((x) => x.includes('@'));

/** The agent's `log` object: named fields plus anything else (kept in extra, size-limited). */
export function cleanLogInput(input) {
  if (input === undefined || input === null) return {};
  if (typeof input !== 'object' || Array.isArray(input)) throw new HttpError(400, 'log: an object like { "event": "application", "company": "Acme", "role": "Backend Engineer" }');
  const out = { extra: {} };
  for (const k of NAMED) {
    const v = str(input[k]);
    if (v && v.length > 200) throw new HttpError(400, `log.${k}: at most 200 characters`);
    if (!v) continue;
    if (k === 'event') {
      out.event = standardEvent(v);
      if (!out.event) throw new HttpError(400, `log.event "${v}" is not standard: use ${LOG_EVENTS_HINT}`);
    } else if (k === 'status') {
      out.status = standardStatus(v);
      if (!out.status) throw new HttpError(400, `log.status "${v}" is not standard: use ${LOG_STATUSES.join(' | ')}`);
    } else out[k] = v;
  }
  const rest = Object.entries(input).filter(([k, v]) => !NAMED.includes(k) && v !== undefined && v !== null && v !== '');
  if (rest.length > MAX_EXTRA_KEYS) throw new HttpError(400, `log: at most ${MAX_EXTRA_KEYS} extra fields`);
  for (const [k, v] of rest) {
    const s = typeof v === 'string' ? v : JSON.stringify(v);
    if (s.length > MAX_VALUE) throw new HttpError(400, `log.${k}: at most ${MAX_VALUE} characters`);
    out.extra[k] = v;
  }
  return out;
}

/** `log` on a send or schedule: standard, and an event a sent mail can be. */
export function cleanSendLog(input) {
  const l = cleanLogInput(input);
  if (l.event && !SEND_EVENTS.includes(l.event)) throw new HttpError(400, `log.event on a mail is one of ${SEND_EVENTS.join(' | ')} (log "${l.event}" with add_log_entry)`);
  return l;
}

/** The status a row of this event has when nobody says otherwise. */
export function defaultStatus(event) {
  return { recruiter_reply: 'received', scheduled: 'scheduled', cancelled: 'cancelled', delivery_failure: 'failed', application: 'sent', follow_up: 'sent', reply: 'sent', mail: 'sent' }[event] ?? 'done';
}

/** Extension application status -> standard event (only these are logged). */
const APPLICATION_EVENTS = { applied: 'portal_application', interview: 'interview', offer: 'offer', rejected: 'rejection', withdrawn: 'note', screening: 'note' };

/** @param {{ secrets: ReturnType<typeof import('./secrets.mjs').createSecretStore> }} deps */
export function createAppLog({ secrets }) {
  const store = secrets.appLog;

  return {
    /**
     * A mail the server just sent. Never throws: the mail is already out, and a log
     * failure must not turn a sent mail into an error the agent retries.
     */
    recordSent({ principal, via, account, kind, sent, subject, recipients, attachments, log }) {
      try {
        const l = cleanSendLog(log);
        const fromThread = store.threadInfo(sent.threadId) ?? {};
        return store.add({
          at: new Date().toISOString(),
          event: l.event ?? (kind === 'reply' ? 'reply' : 'mail'),
          status: 'sent',
          company: l.company ?? fromThread.company,
          role: l.role ?? fromThread.role,
          account,
          recipients: emailsOf(recipients),
          subject,
          messageId: sent.id,
          threadId: sent.threadId,
          attachments: attachments ?? [],
          origin: 'server',
          keyName: principal?.name,
          via,
          extra: l.extra,
          dedupe: sent.id ? `${account}|${sent.id}|sent` : undefined,
        });
      } catch {
        return undefined;
      }
    },

    /** Mail that arrived in a thread we logged: a recruiter answered. */
    recordReceived({ account, messageId, threadId, from, subject, receivedAt }) {
      const t = store.threadInfo(threadId);
      if (!t && !store.list({ threadId, limit: 1 }).length) return undefined;
      return store.add({
        at: isoOrNull(receivedAt) ?? new Date().toISOString(),
        event: 'recruiter_reply',
        status: 'received',
        company: t?.company,
        role: t?.role,
        account,
        recipients: emailsOf(from),
        subject,
        messageId,
        threadId,
        origin: 'server',
        via: 'watcher',
        dedupe: `${account}|${messageId}|received`,
      });
    },

    /**
     * Mirror of the scheduler's own log (schedule.mjs scheduled_log) into the standard log:
     * created / a follow-up got its time -> scheduled; cancelled, replied, you_wrote -> cancelled;
     * failed / bounced -> delivery_failure. Sends are logged by mail.mjs; other events are skipped.
     * `row` is the scheduled_mail row, `log` the agent's log details sealed with it.
     */
    recordScheduled({ entry, row, log }) {
      const map = { created: 'scheduled', scheduled: 'scheduled', cancelled: 'cancelled', replied: 'cancelled', you_wrote: 'cancelled', failed: 'delivery_failure', bounced: 'delivery_failure' };
      const event = map[entry.event];
      if (!event || !row) return undefined;
      try {
        const d = entry.detail ?? {};
        const fromThread = store.threadInfo(row.threadId) ?? {};
        const reason = { replied: 'replied', you_wrote: 'you-wrote', bounced: 'bounced' }[entry.event] ?? d.reason ?? (entry.event === 'cancelled' ? 'by-you' : undefined);
        const extra = {
          sequenceId: entry.sequenceId,
          // A follow-up of a mail sent outside the scheduler is created on its step-0 anchor row: it is step 1.
          step: entry.event === 'created' && d.kind === 'external' ? 1 : row.step,
          ...(event === 'scheduled' ? { sendAt: d.sendAt ?? d.dueAt ?? d.firstFollowUp ?? row.sendAt, kind: row.kind === 'followup' || d.kind === 'external' ? 'follow_up' : row.kind } : {}),
          ...(d.followUps?.length ? { followUps: d.followUps } : {}),
          ...(reason ? { reason } : {}),
          ...(d.cancelled ? { stopped: d.cancelled } : {}),
          ...(d.error ? { error: d.error } : {}),
          ...(d.from ? { from: d.from } : {}),
          ...(log?.note ? { note: log.note } : {}),
        };
        return store.add({
          at: new Date().toISOString(),
          event,
          status: defaultStatus(event),
          company: log?.company ?? fromThread.company,
          role: log?.role ?? fromThread.role,
          account: row.account,
          recipients: row.recipients,
          subject: row.subject,
          messageId: d.messageId,
          threadId: row.threadId,
          attachments: (row.attachments ?? []).map((a) => ({ ...(/^att_/.test(a) ? { id: a } : {}), name: a })),
          origin: 'server',
          keyName: row.keyName,
          via: 'scheduler',
          extra,
          dedupe: `sched|${entry.mailId ?? entry.sequenceId}|${entry.event}|${row.step ?? 0}`,
        });
      } catch {
        return undefined;
      }
    },

    /**
     * An application saved by the extension (job-data collection `applications`): a new row or a
     * status change becomes portal_application / interview / offer / rejection / note. Never throws.
     */
    recordApplication(item, prev) {
      try {
        if (!item?.id || !item.status || prev?.status === item.status) return undefined;
        const event = APPLICATION_EVENTS[item.status];
        if (!event) return undefined;
        const extra = { applicationId: item.id, url: item.url, ats: item.ats, source: item.source, notes: item.notes, ...(event === 'note' ? { kind: item.status } : {}) };
        return store.add({
          at: isoOrNull(item.updatedAt) ?? new Date().toISOString(),
          event,
          status: 'done',
          company: str(item.company),
          role: str(item.title),
          origin: 'server',
          via: 'extension',
          extra: Object.fromEntries(Object.entries(extra).filter(([, v]) => v !== undefined && v !== null && v !== '')),
          dedupe: `app|${item.id}|${item.status}`,
        });
      } catch {
        return undefined;
      }
    },

    /** Search the log (mail:read). A key limited to some accounts sees their rows and rows with no account. */
    list(principal, filters = {}) {
      requireScope(principal, 'mail:read');
      return store.list({ ...filters, accounts: principal.accounts });
    },

    /** Add one event by hand (mail:draft): `{ event, at?, company?, role?, account?, to?, subject?, messageId?, threadId?, note?, ... }`. */
    add(principal, via, input = {}) {
      requireScope(principal, 'mail:draft');
      const { at, account, to, subject, messageId, threadId, attachments, log, ...rest } = input;
      const l = cleanLogInput({ ...rest, ...(log ?? {}) });
      if (!l.event) throw new HttpError(400, `event is required (${LOG_EVENTS_HINT})`);
      const email = str(account)?.toLowerCase();
      if (email && !canUseAccount(principal, email)) throw new HttpError(403, `this API key may not use ${email}`);
      const id = store.add({
        at: isoOrNull(at) ?? new Date().toISOString(),
        event: l.event,
        status: l.status ?? defaultStatus(l.event),
        company: l.company,
        role: l.role,
        account: email,
        recipients: emailsOf(to),
        subject: str(subject),
        messageId: str(messageId),
        threadId: str(threadId),
        attachments: Array.isArray(attachments) ? attachments.map((a) => (typeof a === 'string' ? { name: a } : a)) : [],
        origin: 'manual',
        keyName: principal.name,
        via,
        extra: l.extra,
        dedupe: messageId && email ? `${email}|${messageId}|${l.event}` : undefined,
      });
      return { id: id ?? null, duplicate: id === undefined };
    },

    /**
     * Bring in an older log (the resume library's Job_Application_Email_Log.jsonl rows, as objects).
     * Safe to run again: a row already imported (same account + message + event, or the same row) is skipped.
     */
    importRows(principal, via, rows) {
      requireScope(principal, 'mail:draft');
      if (!Array.isArray(rows)) throw new HttpError(400, 'rows: an array of log objects');
      if (rows.length > 2000) throw new HttpError(400, 'at most 2000 rows per call');
      let added = 0;
      let skipped = 0;
      const problems = [];
      rows.forEach((row, i) => {
        if (!row || typeof row !== 'object' || Array.isArray(row)) return void problems.push(`row ${i}: not an object`);
        const original = str(row.event);
        const event = standardEvent(original) ?? 'note';
        const account = str(row.account ?? row.from)?.toLowerCase();
        const messageId = str(row.message_id ?? row.messageId ?? row.reply_message_id);
        const at =
          isoOrNull(row.sent_epoch_ms) ?? isoOrNull(row.sent_ist) ?? isoOrNull(row.received_ist) ?? isoOrNull(row.sent_at) ?? isoOrNull(row.at) ?? isoOrNull(row.date) ?? isoOrNull(row.created_at);
        const attachments = Array.isArray(row.attachments)
          ? row.attachments.map((a) => (typeof a === 'string' ? { name: a } : { name: a.name ?? a.filename, size: a.bytes ?? a.size, sha256: a.sha256 }))
          : row.attachment_filename
            ? [{ name: row.attachment_filename, size: row.attachment_size, sha256: row.attachment_sha256 }]
            : [];
        const used = new Set(['event', 'status', 'company', 'role', 'account', 'to', 'cc', 'bcc', 'subject', 'message_id', 'thread_id', 'attachments', 'sent_ist', 'sent_epoch_ms']);
        const extra = Object.fromEntries(Object.entries(row).filter(([k, v]) => !used.has(k) && v !== undefined && v !== null && v !== ''));
        if (!at) extra.time_unknown = true;
        if (original && slug(original) !== event) extra.original_event = original;
        const status = standardStatus(row.status) ?? defaultStatus(event);
        if (row.status && slug(row.status) !== status) extra.original_status = row.status;
        if (event === 'note' && original) extra.kind = slug(original);
        const dedupe = messageId && account ? `${account}|${messageId}|${event}` : `import|${createHash('sha256').update(JSON.stringify(row)).digest('hex').slice(0, 32)}`;
        const id = store.add({
          at: at ?? '1970-01-01T00:00:00.000Z',
          event,
          status,
          company: str(row.company),
          role: str(row.role),
          account,
          recipients: [...emailsOf(row.to), ...emailsOf(row.cc), ...emailsOf(row.bcc)],
          subject: str(row.subject),
          messageId,
          threadId: str(row.thread_id ?? row.threadId),
          attachments,
          origin: 'import',
          keyName: principal.name,
          via,
          extra,
          dedupe,
        });
        if (id === undefined) skipped++;
        else added++;
      });
      return { added, skipped, problems, total: store.count() };
    },
  };
}
