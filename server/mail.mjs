import { readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { cleanSendLog, createAppLog } from './applog.mjs';
import { ATTACHMENT_ID, createAttachmentStore, sha256Hex } from './attachments.mjs';
import { canUseAccount, requireScope } from './auth.mjs';
import { MAX_DOWNLOAD_BYTES, saveDownload } from './downloads.mjs';
import { HttpError } from './http.mjs';
import { htmlToText } from './gmail/client.mjs';
import { humanizeHtml, humanizeText, quoteHtml, quoteText, textToHtml } from './gmail/humanize.mjs';
import { addressEmail, buildMime, parseAddressList, toBase64Url } from './gmail/mime.mjs';

/**
 * Every mail action an agent, a workflow or the dashboard can take, with the
 * rules applied in one place so REST (/api/mail/*) and MCP (/mcp) behave the
 * same:
 *
 *   1. the API key has the scope (mail:read / mail:draft / mail:send / mail:organize)
 *   2. the key may use that Gmail account (its `accounts` list)
 *   3. sends: not paused, under the key's daily cap, recipients pass the key's allow/block rules
 *   4. every call, allowed or not, lands in the audit log
 *
 * `principal` comes from auth.mjs; `via` is "rest", "mcp" or "dashboard".
 */

const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024; // Gmail's own limit is 25 MB after base64
const SYSTEM_LABELS = new Set(['INBOX', 'UNREAD', 'STARRED', 'IMPORTANT', 'SPAM', 'TRASH', 'SENT', 'DRAFT', 'CATEGORY_PERSONAL', 'CATEGORY_SOCIAL', 'CATEGORY_PROMOTIONS', 'CATEGORY_UPDATES', 'CATEGORY_FORUMS']);
const CONTENT_TYPES = {
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.csv': 'text/csv',
  '.zip': 'application/zip',
};

/** Does `email` match one rule? "@acme.com" / "acme.com" match the domain and its subdomains; anything with a local part matches exactly. */
export function matchesRule(email, rule) {
  const r = rule.toLowerCase();
  if (r.includes('@') && !r.startsWith('@')) return email === r;
  const domain = r.replace(/^@/, '');
  const host = email.split('@')[1] ?? '';
  return host === domain || host.endsWith(`.${domain}`);
}

/** Throws 403 naming the first recipient the key's rules refuse. */
export function checkRecipients(recipients, rules) {
  for (const email of recipients) {
    if (rules.block.some((r) => matchesRule(email, r))) throw new HttpError(403, `recipient ${email} is blocked for this API key`);
    if (rules.allow.length && !rules.allow.some((r) => matchesRule(email, r))) throw new HttpError(403, `recipient ${email} is not in this API key's allow list`);
  }
}

/**
 * The body as a person would send it from Gmail: agent text cleaned up
 * (humanize.mjs: no dashes, markdown, smart quotes, hard wraps) unless
 * `exact`, and always both a plain-text and an HTML part.
 */
/** @param {{ text?: string, html?: string, exact?: boolean }} m */
export function mailBody({ text, html, exact = false }) {
  let t = exact ? String(text ?? '') : humanizeText(text ?? '');
  let hh = html ? (exact ? String(html) : humanizeHtml(html)) : '';
  if (!t.trim() && hh) t = htmlToText(hh);
  if (!hh && t.trim()) hh = textToHtml(t);
  return { text: t, html: hh || undefined };
}

/** A reply body with the original quoted under it, the way Gmail does it. */
/**
 * @param {{ text?: string, html?: string, exact?: boolean, quote?: boolean }} m
 * @param {{ from?: string, receivedAt?: string, date?: string, text?: string, html?: string }} [orig] `html` (untrusted) is quoted when present, see quoteHtml
 */
export function replyBody({ text, html, exact, quote = true }, orig) {
  const b = mailBody({ text, html, exact });
  if (!quote || !orig) return b;
  return {
    text: `${b.text}\n\n${quoteText(orig)}`,
    html: `${b.html ?? ''}<br>${quoteHtml(orig)}`,
  };
}

const withRe = (subject) => (/^\s*re:/i.test(subject ?? '') ? subject : `Re: ${subject ?? ''}`.trim());

/**
 * @param {{
 *   secrets: ReturnType<typeof import('./secrets.mjs').createSecretStore>,
 *   gmail: ReturnType<typeof import('./gmail/client.mjs').createGmailClient>,
 *   attachmentsDir?: string,
 *   contacts?: { recordSent: (account: string, m: { messageId: string, threadId?: string, subject?: string, recipients: string[] }) => void },
 * }} deps
 *
 * `contacts` (contacted.mjs) learns every successful send at once, so a
 * "have I mailed them?" check right after a send already knows.
 */
/**
 * One attachment of a message, by file name (exact, then ignoring case) or by attachmentId.
 * A name that is missing or matches several throws; an attachmentId that is not in the
 * list returns undefined, because Gmail can hand out a new id for the same file on each read.
 */
export function pickAttachment(list, { attachmentId, filename }, messageId) {
  const names = list.map((a) => `"${a.filename}"`).join(', ') || 'no attachments';
  if (filename) {
    let hits = list.filter((a) => a.filename === filename);
    if (!hits.length) hits = list.filter((a) => a.filename.toLowerCase() === String(filename).toLowerCase());
    if (hits.length > 1) throw new HttpError(409, `message ${messageId} has ${hits.length} attachments named "${filename}": pass attachmentId instead`);
    if (!hits.length) throw new HttpError(404, `message ${messageId} has no attachment named "${filename}"; it has ${names}`);
    return hits[0];
  }
  return list.find((a) => a.attachmentId === attachmentId);
}

/** @param {{ secrets: any, gmail: any, attachmentsDir?: string, contacts?: any, downloadsDir?: string }} deps */
export function createMail({ secrets, gmail, attachmentsDir, contacts, downloadsDir }) {
  const uploads = createAttachmentStore(attachmentsDir);
  const appLog = createAppLog({ secrets });
  const recordSent = (email, sent, subject, recipients) => contacts?.recordSent(email, { messageId: sent.id, threadId: sent.threadId, subject, recipients });

  /** Pick and check the account. With no `account` given, a key that can see exactly one connected account uses it. */
  function resolveAccount(principal, account) {
    if (!account) {
      const usable = secrets.accounts.list().filter((a) => canUseAccount(principal, a.email));
      if (usable.length === 1) return usable[0].email;
      if (usable.length === 0) throw new HttpError(404, 'no Gmail account is connected (or this key may use none): connect one in the dashboard at /app');
      throw new HttpError(400, `say which account: ${usable.map((a) => a.email).join(', ')}`);
    }
    const email = String(account).trim().toLowerCase();
    if (!canUseAccount(principal, email)) throw new HttpError(403, `this API key may not use ${email}`);
    if (!secrets.accounts.get(email)) throw new HttpError(404, `Gmail account ${email} is not connected`);
    return email;
  }

  /** Run one action: scope check, account check, audit row whatever happens. `resultDetail(result)` adds to the success row's detail. */
  async function act(principal, via, { action, scope, account, target, detail, resultDetail }, fn) {
    let email = account;
    try {
      requireScope(principal, scope);
      email = resolveAccount(principal, account);
      const result = await fn(email);
      secrets.accounts.touch(email);
      secrets.audit.add({ keyId: principal.keyId, keyName: principal.name, via, account: email, action, target: target?.(result) ?? null, ok: true, detail: resultDetail ? { ...detail, ...resultDetail(result) } : detail });
      return result;
    } catch (err) {
      secrets.audit.add({ keyId: principal.keyId, keyName: principal.name, via, account: email ?? null, action, target: null, ok: false, error: err.message, detail });
      throw err;
    }
  }

  function checkSend(principal, email, recipients) {
    requireScope(principal, 'mail:send');
    const settings = secrets.settings.get();
    if (settings.sendPaused) throw new HttpError(403, 'sending is paused in the dashboard (Settings > Pause all sending)');
    const cap = principal.sendDailyCap ?? settings.defaultSendCap;
    if (cap === 0) throw new HttpError(403, 'this API key may not send (daily cap 0); create a draft instead');
    const used = secrets.audit.sendsSince(principal.keyId, email);
    if (used >= cap) throw new HttpError(429, `daily send cap reached for this key on ${email} (${used}/${cap} in the last 24 hours)`);
    checkRecipients(recipients, principal.recipientRules ?? { allow: [], block: [] });
  }

  /** "AI/<key name>" on what an agent sent, so Gmail shows who sent it. Never fails the send. */
  async function labelSent(principal, email, messageId) {
    if (!messageId || !secrets.settings.get().labelSent) return;
    try {
      const labelId = await gmail.ensureLabel(email, `AI/${principal.name}`);
      await gmail.batchModify(email, [messageId], [labelId], []);
    } catch {
      // label is a convenience; the mail is already sent
    }
  }

  /**
   * Files an agent may attach: only from JOBHUNT_ATTACHMENTS_DIR, so a key cannot mail out arbitrary files.
   * Each item is an uploaded attachment id (`att_...`, attachments.mjs) or a file name inside that folder.
   */
  function loadAttachments(list) {
    if (!list?.length) return [];
    if (!attachmentsDir) throw new HttpError(400, 'attachments are off: set JOBHUNT_ATTACHMENTS_DIR to the folder they may come from');
    let total = 0;
    const root = realpathSync(attachmentsDir);
    return list.map((item) => {
      const rel = typeof item === 'string' ? item : item?.path;
      if (typeof rel !== 'string' || !rel) throw new HttpError(400, 'each attachment is an attachment id (att_...), a file name (or { path }) inside the attachments folder');
      let full;
      if (ATTACHMENT_ID.test(rel)) {
        full = realpathSync(uploads.resolve(rel));
      } else {
        try {
          full = realpathSync(path.resolve(root, rel));
        } catch {
          throw new HttpError(404, `attachment "${rel}" not found in the attachments folder`);
        }
      }
      if (full !== root && !full.startsWith(root + path.sep)) throw new HttpError(403, `attachment "${rel}" is outside the attachments folder`);
      const stat = statSync(full);
      if (!stat.isFile()) throw new HttpError(400, `attachment "${rel}" is not a file`);
      total += stat.size;
      if (total > MAX_ATTACHMENT_BYTES) throw new HttpError(413, `attachments larger than ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB together`);
      const filename = (typeof item === 'object' && item.filename) || path.basename(full);
      const data = readFileSync(full);
      // `info` is what the job-search log records about the file (buildMime ignores it).
      const info = { ...(ATTACHMENT_ID.test(rel) ? { id: rel } : {}), name: filename, size: data.length, sha256: sha256Hex(data) };
      return { filename, contentType: CONTENT_TYPES[path.extname(full).toLowerCase()] ?? 'application/octet-stream', data, info };
    });
  }

  /**
   * The bytes of one attachment of `messageId`, picked by `filename` or `attachmentId`
   * (see pickAttachment), refused above MAX_DOWNLOAD_BYTES before and after fetching.
   * Returns { filename, mimeType, size, sha256, data }; the name and type are the sender's.
   */
  async function fetchAttachment(email, { messageId, attachmentId, filename }) {
    if (typeof messageId !== 'string' || !messageId) throw new HttpError(400, 'messageId is required');
    if (!attachmentId && !filename) throw new HttpError(400, 'pass attachmentId or filename (read_message lists both)');
    const { attachments: list = [] } = await gmail.getMessage(email, messageId);
    let entry = pickAttachment(list, { attachmentId, filename }, messageId);
    const tooBig = (size) => new HttpError(413, `attachment is ${(size / 1024 / 1024).toFixed(1)} MB; the limit is ${MAX_DOWNLOAD_BYTES / 1024 / 1024} MB`);
    if (entry && entry.size > MAX_DOWNLOAD_BYTES) throw tooBig(entry.size);
    if (entry && !entry.attachmentId) throw new HttpError(400, `"${entry.filename}" has no attachmentId in Gmail, so it cannot be downloaded`);
    const unknown = () =>
      new HttpError(404, `attachmentId not found in message ${messageId} (Gmail can change these ids between reads): pass filename, or an attachmentId from a fresh read_message when two files share a name; it has ${list.map((a) => `"${a.filename}"`).join(', ') || 'no attachments'}`);
    let got;
    try {
      got = await gmail.getAttachment(email, messageId, entry?.attachmentId ?? attachmentId);
    } catch (err) {
      if (!entry && (err.status === 400 || err.status === 404)) throw unknown();
      throw err;
    }
    if (got.data.length > MAX_DOWNLOAD_BYTES) throw tooBig(got.data.length);
    if (!entry) {
      // A valid id that is not in this read's list: the same file under its new id has the same size.
      const same = list.filter((a) => a.size === got.data.length);
      if (same.length !== 1) throw unknown();
      entry = same[0];
    }
    return { filename: entry.filename, mimeType: entry.mimeType || 'application/octet-stream', size: got.data.length, sha256: sha256Hex(got.data), data: got.data };
  }

  /** From as Gmail writes it: "Name <you@gmail.com>", or the bare address when no name is known (gmail.senderName). */
  async function fromOf(email) {
    const name = gmail.senderName ? await gmail.senderName(email) : '';
    return name ? `${name} <${email}>` : email;
  }

  /** Normalise to/cc/bcc and return the bare addresses for the recipient rules. */
  function recipientsOf(m) {
    const to = parseAddressList(m.to);
    const cc = parseAddressList(m.cc);
    const bcc = parseAddressList(m.bcc);
    return { to, cc, bcc, emails: [...to, ...cc, ...bcc].map(addressEmail) };
  }

  /** Build the reply's headers from the original message. */
  async function replyParts(email, messageId, { replyAll = false, cc } = {}) {
    const orig = await gmail.getMessage(email, messageId, { forReply: true });
    const self = email.toLowerCase();
    const notSelf = (a) => {
      try {
        return addressEmail(a) !== self;
      } catch {
        return false;
      }
    };
    let to = parseAddressList(orig.replyTo || orig.from).filter(notSelf);
    // Replying to your own sent message: answer the people you wrote to.
    if (to.length === 0) to = parseAddressList(orig.to).filter(notSelf);
    let ccList = parseAddressList(cc);
    if (replyAll) {
      const seen = new Set(to.map(addressEmail));
      for (const a of [...parseAddressList(orig.to), ...parseAddressList(orig.cc)].filter(notSelf)) {
        const e = addressEmail(a);
        if (!seen.has(e)) (seen.add(e), ccList.push(a));
      }
    }
    if (to.length === 0 && ccList.length === 0) throw new HttpError(400, 'could not work out who to reply to');
    const refs = [orig.references, orig.messageIdHeader].filter(Boolean).join(' ');
    return { orig, to, cc: ccList, subject: withRe(orig.subject), inReplyTo: orig.messageIdHeader, references: refs || undefined, threadId: orig.threadId };
  }

  return {
    resolveAccount,

    /** Throws (400/404) when an attachment in `list` cannot be sent, so a scheduled mail fails when it is made, not when it is due. */
    checkAttachments(list) {
      loadAttachments(list);
    },

    /**
     * Store an uploaded file (a resume) under its content id. The same file again writes
     * nothing and returns the stored copy with `existed: true`, so clients never check first.
     */
    uploadAttachment(principal, via, { name, data, details }) {
      requireScope(principal, 'mail:draft');
      try {
        const r = uploads.put(name, data, { details, by: principal.name });
        secrets.audit.add({ keyId: principal.keyId, keyName: principal.name, via, account: null, action: 'attachment_upload', target: r.id, ok: true, detail: `${r.name}${r.existed ? ' (already there)' : ''}` });
        return r;
      } catch (err) {
        secrets.audit.add({ keyId: principal.keyId, keyName: principal.name, via, account: null, action: 'attachment_upload', target: null, ok: false, error: err.message });
        throw err;
      }
    },

    /** Uploaded attachments, newest first, with details and how often each was sent (from the log). */
    listAttachments(principal) {
      requireScope(principal, 'mail:read');
      const usage = secrets.appLog.attachmentUsage({ accounts: principal.accounts }); // only rows of accounts this key may use
      return uploads.list().map((a) => ({ ...a, usage: usage.get(a.id) ?? usage.get(a.name) ?? { timesSent: 0 } }));
    },

    /** The job-search log (applog.mjs). */
    logList: (principal, filters) => appLog.list(principal, filters),
    logAdd: (principal, via, input) => appLog.add(principal, via, input),
    logImport: (principal, via, rows) => appLog.importRows(principal, via, rows),
    /** For app.mjs: an application the extension saved (new, or its status changed). */
    logApplication: (item, prev) => appLog.recordApplication(item, prev),

    /** For the watcher: new mail in a thread the log knows is logged as recruiter_reply (one Gmail call per such mail only). */
    async logIncoming(email, added) {
      for (const m of added ?? []) {
        if (m.labelIds?.includes('SENT') || m.labelIds?.includes('DRAFT')) continue;
        if (!m.threadId || !secrets.appLog.list({ threadId: m.threadId, limit: 1 }).length) continue;
        const meta = await gmail.getParties(email, m.id);
        appLog.recordReceived({ account: email, messageId: m.id, threadId: m.threadId, from: meta.from, subject: meta.subject, receivedAt: meta.internalDate });
      }
    },

    /** Accounts this key may use, with their status (never tokens). */
    accounts(principal) {
      return secrets.accounts
        .list()
        .filter((a) => canUseAccount(principal, a.email))
        .map(({ email, status, lastError, lastUsedAt, createdAt }) => ({ email, status, lastError, lastUsedAt, connectedAt: createdAt }));
    },

    search: (p, via, { account, query, maxResults, pageToken, labelIds, includeSpamTrash }) =>
      act(p, via, { action: 'search', scope: 'mail:read', account, detail: { query } }, (email) =>
        gmail.search(email, { q: query, maxResults, pageToken, labelIds, includeSpamTrash }),
      ),

    getMessage: (p, via, { account, id }) =>
      act(p, via, { action: 'read', scope: 'mail:read', account, target: () => id }, (email) => gmail.getMessage(email, id)),

    /**
     * Save one attachment into the downloads folder (downloads.mjs: clean name, never overwrite).
     * Returns { path, filename, mimeType, size, sha256 }, never the content.
     * @param {any} p
     * @param {string} via
     * @param {{ account?: string, messageId: string, attachmentId?: string, filename?: string }} input
     */
    downloadAttachment: (p, via, { account, messageId, attachmentId, filename }) =>
      act(
        p,
        via,
        { action: 'attachment_download', scope: 'mail:read', account, target: () => messageId, detail: { messageId, filename }, resultDetail: (r) => ({ saved: r.filename, size: r.size, sha256: r.sha256 }) },
        async (email) => {
          if (!downloadsDir) throw new HttpError(400, 'downloads are off on this server (no downloads folder set)');
          const a = await fetchAttachment(email, { messageId, attachmentId, filename });
          const saved = saveDownload(downloadsDir, a.filename, a.data);
          return { path: saved.path, filename: saved.filename, mimeType: a.mimeType, size: saved.size, sha256: saved.sha256 };
        },
      ),

    getThread: (p, via, { account, id }) =>
      act(p, via, { action: 'read_thread', scope: 'mail:read', account, target: () => id }, (email) => gmail.getThread(email, id)),

    listLabels: (p, via, { account }) => act(p, via, { action: 'labels', scope: 'mail:read', account }, (email) => gmail.listLabels(email)),

    createDraft: (p, via, m) =>
      act(p, via, { action: 'draft', scope: 'mail:draft', account: m.account, target: (r) => r.draftId, detail: { subject: m.subject } }, async (email) => {
        const r = recipientsOf(m);
        const raw = toBase64Url(buildMime({ from: await fromOf(email), to: r.to, cc: r.cc, bcc: r.bcc, subject: m.subject, ...mailBody(m), attachments: loadAttachments(m.attachments) }));
        const d = await gmail.createDraft(email, raw, m.threadId);
        return { draftId: d.id, messageId: d.message?.id, threadId: d.message?.threadId };
      }),

    send: (p, via, m) =>
      act(p, via, { action: 'send', scope: 'mail:send', account: m.account, target: (r) => r.messageId, detail: { subject: m.subject, to: m.to } }, async (email) => {
        const r = recipientsOf(m);
        checkSend(p, email, r.emails);
        cleanSendLog(m.log); // a bad or non-standard `log` is a 400 before anything is sent
        const files = loadAttachments(m.attachments);
        const raw = toBase64Url(buildMime({ from: await fromOf(email), to: r.to, cc: r.cc, bcc: r.bcc, subject: m.subject, ...mailBody(m), attachments: files }));
        const sent = await gmail.send(email, raw, m.threadId);
        recordSent(email, sent, m.subject, r.emails);
        appLog.recordSent({ principal: p, via, account: email, kind: 'send', sent, subject: m.subject, recipients: r.emails, attachments: files.map((f) => f.info), log: m.log });
        await labelSent(p, email, sent.id);
        return { messageId: sent.id, threadId: sent.threadId };
      }),

    /**
     * Reply in the same thread. `send: false` (the default) leaves a draft for a human to check.
     * The original is quoted under the reply like Gmail does (`quote: false` to leave it out).
     */
    reply: (p, via, { account, messageId, text, html, replyAll, cc, send = false, attachments, quote = true, exact = false, log }) =>
      act(
        p,
        via,
        { action: send ? 'reply_send' : 'reply_draft', scope: send ? 'mail:send' : 'mail:draft', account, target: (r) => r.messageId ?? r.draftId, detail: { inReplyTo: messageId } },
        async (email) => {
          const parts = await replyParts(email, messageId, { replyAll, cc });
          const from = await fromOf(email);
          // Our own earlier mail sent with a bare address: name it in the "wrote:" line, as Gmail would have.
          const quoted = String(parts.orig.from ?? '').trim().toLowerCase() === email ? { ...parts.orig, from } : parts.orig;
          cleanSendLog(log);
          const files = loadAttachments(attachments);
          const mime = { from, to: parts.to, cc: parts.cc, subject: parts.subject, ...replyBody({ text, html, exact, quote }, quoted), inReplyTo: parts.inReplyTo, references: parts.references, attachments: files };
          if (send) {
            const rcpt = [...parts.to, ...parts.cc].map(addressEmail);
            checkSend(p, email, rcpt);
            const sent = await gmail.send(email, toBase64Url(buildMime(mime)), parts.threadId);
            recordSent(email, sent, parts.subject, rcpt);
            appLog.recordSent({ principal: p, via, account: email, kind: 'reply', sent, subject: parts.subject, recipients: rcpt, attachments: files.map((f) => f.info), log });
            await labelSent(p, email, sent.id);
            return { sent: true, messageId: sent.id, threadId: sent.threadId, to: parts.to, cc: parts.cc, subject: parts.subject };
          }
          const d = await gmail.createDraft(email, toBase64Url(buildMime(mime)), parts.threadId);
          return { sent: false, draftId: d.id, messageId: d.message?.id, threadId: parts.threadId, to: parts.to, cc: parts.cc, subject: parts.subject };
        },
      ),

    sendDraft: (p, via, { account, draftId, log }) =>
      act(p, via, { action: 'send_draft', scope: 'mail:send', account, target: (r) => r.messageId, detail: { draftId } }, async (email) => {
        cleanSendLog(log);
        const draft = await gmail.getDraft(email, draftId);
        const r = recipientsOf({ to: draft.message.to, cc: draft.message.cc });
        checkSend(p, email, r.emails);
        const sent = await gmail.sendDraft(email, draftId);
        recordSent(email, sent, draft.message.subject, r.emails); // draft Bcc is not read here; rare, and a later live check finds it
        appLog.recordSent({ principal: p, via, account: email, kind: 'send', sent, subject: draft.message.subject, recipients: r.emails, attachments: (draft.message.attachments ?? []).map((a) => ({ name: a.filename, size: a.size })), log });
        await labelSent(p, email, sent.id);
        return { messageId: sent.id, threadId: sent.threadId };
      }),

    /** Labels by name (created when missing) or system id; markRead/markUnread/archive/star are shortcuts. */
    modify: (p, via, { account, ids, addLabels = [], removeLabels = [], markRead, markUnread, archive, star, unstar }) =>
      act(p, via, { action: 'modify', scope: 'mail:organize', account, target: () => (ids ?? []).join(','), detail: { addLabels, removeLabels, markRead, markUnread, archive } }, async (email) => {
        if (!Array.isArray(ids) || ids.length === 0) throw new HttpError(400, 'ids: one or more message ids');
        if (ids.length > 1000) throw new HttpError(400, 'at most 1000 ids at once');
        const add = new Set();
        const remove = new Set();
        const resolve = async (name, create) => {
          const upper = String(name).toUpperCase();
          if (SYSTEM_LABELS.has(upper)) return upper;
          if (create) return gmail.ensureLabel(email, String(name));
          const found = (await gmail.listLabels(email)).find((l) => l.name.toLowerCase() === String(name).toLowerCase() || l.id === name);
          if (!found) throw new HttpError(404, `no label "${name}"`);
          return found.id;
        };
        for (const n of addLabels) add.add(await resolve(n, true));
        for (const n of removeLabels) remove.add(await resolve(n, false));
        if (markRead) remove.add('UNREAD');
        if (markUnread) add.add('UNREAD');
        if (archive) remove.add('INBOX');
        if (star) add.add('STARRED');
        if (unstar) remove.add('STARRED');
        if (add.size + remove.size === 0) throw new HttpError(400, 'nothing to change: give addLabels, removeLabels, markRead, markUnread, archive, star or unstar');
        await gmail.batchModify(email, ids, [...add], [...remove]);
        return { modified: ids.length, added: [...add], removed: [...remove] };
      }),

    trash: (p, via, { account, id }) =>
      act(p, via, { action: 'trash', scope: 'mail:organize', account, target: () => id }, async (email) => {
        await gmail.trash(email, id);
        return { trashed: id };
      }),

    /** New-mail notifications this key may see (see watch.mjs). Oldest first after `after`. */
    events(principal, { after, limit, account } = {}) {
      requireScope(principal, 'mail:read');
      if (account && !canUseAccount(principal, account)) throw new HttpError(403, `this API key may not use ${account}`);
      return secrets.events.list({ after, limit, account: account?.toLowerCase() }).filter((e) => canUseAccount(principal, e.account));
    },
  };
}
