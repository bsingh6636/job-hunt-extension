import { mapLimit } from './gmail/client.mjs';
import { addressEmail, parseAddressList } from './gmail/mime.mjs';

/**
 * The "contacted" index: who each connected Gmail account wrote to, and who
 * wrote back, kept in `contact_index` (secrets.sqlite) so "have I already
 * mailed this person?" is answered from the DB for all accounts at once
 * instead of one Gmail search per account. Plan: docs/plans/contacted-check.
 *
 * Filled from three places, all idempotent (contact_seen counts each message once):
 *   1. mail.mjs, right after the server sends (recordSent): no Gmail call.
 *   2. watch.mjs's history poll (onNewMail): every new SENT message, also mail
 *      you send by hand in Gmail, and every new personal INBOX message.
 *   3. a one-time backfill of each account's Sent folder (backfill), resumable.
 */

export const DEFAULT_BACKFILL_DAYS = 365;

/** Never indexed: not real mail between people. */
const SKIP_LABELS = ['DRAFT', 'SPAM', 'TRASH', 'CHAT'];
/** Inbox mail in these tabs is newsletters and notifications, not a person writing back. */
const BULK_LABELS = ['CATEGORY_PROMOTIONS', 'CATEGORY_SOCIAL', 'CATEGORY_UPDATES', 'CATEGORY_FORUMS'];
/** Senders that are machines, not people. */
const MACHINE_SENDER = /^(no-?reply|do-?not-?reply|mailer-daemon|postmaster|bounces?|notifications?)([+.-][^@]*)?@/i;

/** Bare lower-case addresses from header values; unparseable entries are dropped. */
export function emailsOf(...headers) {
  const out = [];
  for (const a of parseAddressList(headers.filter(Boolean))) {
    try {
      out.push(addressEmail(a));
    } catch {
      // "undisclosed-recipients:;" and the like
    }
  }
  return out;
}

/** Should this message be read at all? Decided from labels only, before any Gmail call. */
export function worthIndexing(labelIds = []) {
  if (SKIP_LABELS.some((l) => labelIds.includes(l))) return false;
  if (labelIds.includes('SENT')) return true;
  return labelIds.includes('INBOX') && !BULK_LABELS.some((l) => labelIds.includes(l));
}

/**
 * The other people on one message, by direction. `self` is every connected
 * account: mail between your own accounts is not "contacting" anyone.
 * @param {{ labelIds: string[], from?: string, to?: string, cc?: string, bcc?: string }} msg
 * @param {Set<string>} self
 */
export function partiesOf(msg, self) {
  const others = (list) => [...new Set(list)].filter((e) => !self.has(e));
  if (msg.labelIds.includes('SENT')) return { sent: others(emailsOf(msg.to, msg.cc, msg.bcc)), received: [] };
  const from = others(emailsOf(msg.from)).filter((e) => !MACHINE_SENDER.test(e));
  return { sent: [], received: from };
}

/**
 * @param {{
 *   secrets: ReturnType<typeof import('./secrets.mjs').createSecretStore>,
 *   gmail: ReturnType<typeof import('./gmail/client.mjs').createGmailClient>,
 *   log?: (line: string) => void,
 *   now?: () => Date,
 * }} deps
 */
export function createContactIndex({ secrets, gmail, log = () => {}, now = () => new Date() }) {
  const running = new Set();
  const self = () => new Set(secrets.accounts.list().map((a) => a.email.toLowerCase()));

  /** Read one message's parties from Gmail and record it. Returns true when it was new. */
  async function indexMessage(account, id, selfSet = self()) {
    const p = await gmail.getParties(account, id);
    if (!worthIndexing(p.labelIds)) return secrets.contacts.record(account, { messageId: p.id, at: p.internalDate ?? now().toISOString(), sent: [], received: [] });
    const { sent, received } = partiesOf(p, selfSet);
    return secrets.contacts.record(account, { messageId: p.id, threadId: p.threadId, subject: p.subject, at: p.internalDate ?? now().toISOString(), sent, received });
  }

  return {
    indexMessage,

    /**
     * mail.mjs calls this after a send succeeds, so the index knows at once (before the next poll). Never throws.
     * @param {string} account
     * @param {{ messageId: string, threadId?: string, subject?: string, recipients: string[] }} m
     */
    recordSent(account, { messageId, threadId, subject, recipients }) {
      try {
        const selfSet = self();
        const sent = [...new Set(recipients.map((e) => String(e).toLowerCase()))].filter((e) => !selfSet.has(e));
        secrets.contacts.record(account, { messageId, threadId, subject, at: now().toISOString(), sent, received: [] });
      } catch (err) {
        log(`contacted: ${account}: could not record sent ${messageId}: ${err.message}`);
      }
    },

    /** watch.mjs hook: every message Gmail added for `account` since the last poll. */
    async onNewMail(account, added) {
      const todo = added.filter((m) => worthIndexing(m.labelIds) && !secrets.contacts.seen(account, m.id));
      if (!todo.length) return;
      const selfSet = self();
      let failure;
      await mapLimit(todo, 3, async (m) => {
        try {
          await indexMessage(account, m.id, selfSet);
        } catch (err) {
          // Finish every worker before the queue retries individually. Seen IDs are skipped.
          failure ??= err;
          log(`contacted: ${account}: ${m.id}: ${err.message}`);
        }
      });
      if (failure) throw failure;
    },

    /**
     * Read the Sent folder of the last `days` days into the index, a page of
     * 100 at a time; the page token is saved after each page so a restart
     * resumes where it stopped. `restart` starts over (new window).
     * @param {string} account
     * @param {{ days?: number, restart?: boolean }} [o]
     */
    async backfill(account, { days, restart = false } = {}) {
      if (running.has(account)) return { account, status: 'running', alreadyRunning: true };
      running.add(account);
      try {
        let row = secrets.contacts.backfill.get(account);
        if (!row || restart || row.status !== 'running' || (days && days !== row.days)) {
          secrets.contacts.backfill.start(account, Math.max(1, Math.round(days ?? row?.days ?? DEFAULT_BACKFILL_DAYS)));
          row = secrets.contacts.backfill.get(account);
        }
        const q = `in:sent newer_than:${row.days}d`;
        let pageToken = row.nextPageToken ?? undefined;
        const selfSet = self();
        for (;;) {
          const page = await gmail.listPage(account, q, { pageToken, maxResults: 100 });
          const ids = page.ids.filter((id) => !secrets.contacts.seen(account, id));
          await mapLimit(ids, 5, (id) => indexMessage(account, id, selfSet));
          secrets.contacts.backfill.progress(account, page.nextPageToken, ids.length);
          if (!page.nextPageToken) break;
          pageToken = page.nextPageToken;
        }
        secrets.contacts.backfill.finish(account, 'done');
        log(`contacted: ${account}: Sent-folder backfill done`);
      } catch (err) {
        secrets.contacts.backfill.finish(account, 'failed', err.message);
        log(`contacted: ${account}: backfill failed: ${err.message}`);
      } finally {
        running.delete(account);
      }
      return secrets.contacts.backfill.get(account);
    },

    /**
     * Server start: backfill accounts never backfilled, and resume ones a
     * restart interrupted. Failed ones wait for the admin route. One account
     * at a time, in the background.
     */
    async backfillPending() {
      for (const a of secrets.accounts.list()) {
        if (a.status !== 'connected') continue;
        const row = secrets.contacts.backfill.get(a.email);
        if (!row || row.status === 'running') await this.backfill(a.email);
      }
    },

    /** Per account: backfill state and how many people are indexed. */
    status() {
      const counts = secrets.contacts.counts();
      const rows = new Map(secrets.contacts.backfill.list().map((r) => [r.account, r]));
      return secrets.accounts.list().map((a) => {
        const r = rows.get(a.email);
        return { account: a.email, people: counts[a.email] ?? 0, backfill: r ? { status: running.has(a.email) ? 'running' : r.status, days: r.days, messages: r.messages, startedAt: r.startedAt, finishedAt: r.finishedAt, error: r.error } : { status: 'not started' } };
      });
    },
  };
}
