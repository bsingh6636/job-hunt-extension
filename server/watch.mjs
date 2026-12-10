import { createHmac } from 'node:crypto';

/**
 * New-mail notifications.
 *
 * Every `pollSeconds` (dashboard setting, default 60) each connected account is
 * asked for its Gmail history since the last check: one cheap call that lists
 * the messages added since then. New INBOX messages are tested against every
 * enabled watch (a name, the accounts it covers, an optional Gmail search
 * query, an optional webhook URL). Each match becomes one row in mail_events,
 * and is then:
 *
 *   - pushed to live subscribers (GET /api/mail/events/stream, the dashboard)
 *   - POSTed to the watch's webhook, signed with HMAC-SHA256, shaped so Slack
 *     and Discord incoming webhooks show it as-is (`text` / `content`)
 *   - readable later via GET /api/mail/events?after=<id> and the MCP tool
 *
 * Polling, not Gmail push (Pub/Sub), because push needs a public HTTPS
 * endpoint and a Google Cloud topic; this server sits on 127.0.0.1.
 *
 * The history position only moves forward after a check succeeds, and
 * (watch, account, message) is unique, so a failed check is retried without
 * duplicate notifications.
 */

const WEBHOOK_TIMEOUT_MS = 10_000;

export const gmailLink = (account, messageId) => `https://mail.google.com/mail/u/${encodeURIComponent(account)}/#all/${encodeURIComponent(messageId)}`;

export function webhookPayload(event, { test = false } = {}) {
  const line = `${test ? '[test] ' : ''}New mail for ${event.account} (${event.watchName}) from ${event.from ?? 'unknown'}: ${event.subject || '(no subject)'}`;
  return {
    type: test ? 'mail.test' : 'mail.received',
    event: { ...event, link: gmailLink(event.account, event.messageId) },
    text: line, // Slack incoming webhooks
    content: line.slice(0, 2000), // Discord webhooks
  };
}

export const signBody = (secret, body) => `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;

/**
 * @param {{
 *   secrets: ReturnType<typeof import('./secrets.mjs').createSecretStore>,
 *   gmail: ReturnType<typeof import('./gmail/client.mjs').createGmailClient>,
 *   fetch?: typeof fetch,
 *   log?: (line: string) => void,
 *   onRun?: (result: { at: string, events: number, ok: string[], errors: Record<string, string>, skipped?: boolean }) => unknown,
 *   onNewMail?: (email: string, added: { id: string, threadId: string, labelIds: string[] }[]) => Promise<unknown>,
 * }} deps
 *
 * `onNewMail` gets every message Gmail added since the last check (inbox and
 * sent), before the watches run; schedule.mjs uses it to stop follow-ups the
 * moment someone replies. Its errors are logged, never fatal to the check.
 */
export function createWatcher({ secrets, gmail, fetch: fetchImpl = fetch, log = () => {}, onRun, onNewMail }) {
  const subscribers = new Set();
  let timer;
  let running = false;
  let lastRun = null;

  async function deliver(watch, event, { test = false } = {}) {
    if (!watch.webhookUrl) return null;
    const body = JSON.stringify(webhookPayload(event, { test }));
    try {
      const res = await fetchImpl(watch.webhookUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'user-agent': 'jobhunt-mail-watch', 'x-jobhunt-signature': signBody(watch.webhookSecret, body), 'x-jobhunt-event': test ? 'mail.test' : 'mail.received' },
        body,
        signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
      });
      return res.ok ? 'ok' : `failed: HTTP ${res.status}`;
    } catch (err) {
      return `failed: ${err.message}`;
    }
  }

  function publish(event) {
    for (const fn of subscribers) {
      try {
        fn(event);
      } catch {
        // a broken stream must not stop the others
      }
    }
  }

  /** Check one account. Returns how many events it produced. */
  async function checkAccount(email) {
    const account = secrets.accounts.get(email);
    if (!account || account.status !== 'connected') return 0;
    const watches = secrets.watches.list().filter((w) => w.enabled && (w.accounts.includes('*') || w.accounts.includes(email)));

    if (!account.historyId) {
      // First check: start from now; older mail is not "new".
      secrets.accounts.setHistoryId(email, (await gmail.profile(email)).historyId);
      return 0;
    }
    let changes;
    try {
      changes = await gmail.history(email, account.historyId);
    } catch (err) {
      if (err.status !== 404) throw err;
      log(`watch: ${email} history too old, restarting from now`);
      secrets.accounts.setHistoryId(email, (await gmail.profile(email)).historyId);
      return 0;
    }
    if (onNewMail && changes.added.length) {
      try {
        await onNewMail(email, changes.added);
      } catch (err) {
        log(`watch: ${email}: new-mail hook: ${err.message}`);
      }
    }
    const fresh = changes.added.filter((m) => m.labelIds.includes('INBOX'));
    let produced = 0;
    if (fresh.length && watches.length) {
      const freshIds = new Set(fresh.map((m) => m.id));
      const summaries = new Map();
      const summary = async (id) => {
        if (!summaries.has(id)) summaries.set(id, await gmail.getSummary(email, id));
        return summaries.get(id);
      };
      for (const watch of watches) {
        let matched = [...freshIds];
        if (watch.query) {
          // Gmail evaluates the query; newest first, so new mail is in the first page.
          const hits = new Set(await gmail.listIds(email, watch.query, 100));
          matched = matched.filter((id) => hits.has(id));
        }
        for (const id of matched) {
          const s = await summary(id);
          const event = secrets.events.add({ watchId: watch.id, watchName: watch.name, account: email, messageId: id, threadId: s.threadId, from: s.from, subject: s.subject, snippet: s.snippet, receivedAt: s.receivedAt });
          if (!event) continue; // already reported
          produced++;
          secrets.watches.fired(watch.id);
          publish(event);
          const delivery = await deliver(watch, event);
          if (delivery) {
            secrets.events.setDelivery(event.id, delivery);
            if (delivery !== 'ok') log(`watch "${watch.name}": webhook ${delivery}`);
          }
        }
      }
    }
    secrets.accounts.setHistoryId(email, changes.historyId);
    return produced;
  }

  async function checkAll() {
    /** `ok`: accounts checked without error (alerts.mjs uses it to see recovery). */
    /** @type {{ at: string, events: number, ok: string[], errors: Record<string, string>, skipped?: boolean }} */
    const result = { at: new Date().toISOString(), events: 0, ok: [], errors: {} };
    if (running) return { ...result, skipped: true };
    running = true;
    try {
      for (const a of secrets.accounts.list()) {
        try {
          result.events += await checkAccount(a.email);
          if (secrets.accounts.get(a.email)?.status === 'connected') result.ok.push(a.email);
        } catch (err) {
          // ReauthRequired has already marked the account; the dashboard shows it.
          result.errors[a.email] = err.message;
          log(`watch: ${a.email}: ${err.message}`);
        }
      }
      secrets.events.prune();
    } finally {
      running = false;
      lastRun = result;
    }
    // Health alerts (alerts.mjs). Awaited so a test or "Check now" sees them; it never throws.
    if (onRun) await Promise.resolve(onRun(result)).catch((err) => log(`watch: alert hook: ${err.message}`));
    return result;
  }

  function schedule() {
    const seconds = secrets.settings.get().pollSeconds;
    // Re-read each round so a dashboard change applies without a restart; 0 = paused, look again in a minute.
    const delay = seconds > 0 ? Math.max(seconds, 15) * 1000 : 60_000;
    timer = setTimeout(async () => {
      if (secrets.settings.get().pollSeconds > 0) await checkAll().catch((err) => log(`watch: ${err.message}`));
      schedule();
    }, delay);
    timer.unref?.();
  }

  return {
    checkAll,
    checkAccount,
    status: () => ({ running, lastRun, subscribers: subscribers.size }),
    /** Live events; returns the unsubscribe function. */
    subscribe(fn) {
      subscribers.add(fn);
      return () => subscribers.delete(fn);
    },
    /** POST a sample event to a watch's webhook so the user can see it arrive. */
    async test(watch) {
      const sample = { id: 0, at: new Date().toISOString(), watchId: watch.id, watchName: watch.name, account: watch.accounts[0] === '*' ? 'you@example.com' : watch.accounts[0], messageId: 'test', threadId: 'test', from: 'Sender <sender@example.com>', subject: 'Test notification', snippet: 'This is a test from the Job Hunt mail dashboard.', receivedAt: new Date().toISOString(), delivery: null };
      publish({ ...sample, test: true });
      return { delivery: (await deliver(watch, sample, { test: true })) ?? 'no webhook set: shown in the dashboard and event stream only' };
    },
    start() {
      if (!timer) schedule();
    },
    stop() {
      clearTimeout(timer);
      timer = undefined;
    },
  };
}
