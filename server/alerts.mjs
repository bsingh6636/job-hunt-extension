/**
 * Health alerts: tell you when the server stops doing its job, instead of it
 * failing quietly. Checks:
 *
 *   - a Gmail account failed `alertAfterFailures` checks in a row (default 3)
 *   - an account had no successful check for `alertStaleHours` (default 24)
 *     while polling is on; also caught if the poll loop itself hangs, because
 *     `tick()` runs on its own hourly timer
 *   - an account needs reconnecting (Google revoked or expired the token)
 *   - a backup failed
 *
 * Each problem alerts once, then once more when it clears ("recovered"), so a
 * long outage is two messages, not one per poll. State is in memory: after a
 * restart, an ongoing problem alerts again once.
 *
 * Alerts go to Telegram when it is set up, and always to the server log and the
 * dashboard (last 50). They carry account names and error text, never mail.
 *
 * Not covered: the server being down or the machine off. Nothing inside a
 * stopped process can report that; see Known limits in the README.
 */

const HOUR = 60 * 60 * 1000;
const KEEP_RECENT = 50;
const MAX_ERROR = 300;

/**
 * @param {{
 *   secrets: ReturnType<typeof import('./secrets.mjs').createSecretStore>,
 *   telegram?: { send: (text: string) => Promise<string> },
 *   now?: () => Date,
 *   log?: (line: string) => void,
 * }} deps
 */
export function createAlerts({ secrets, telegram, now = () => new Date(), log = () => {} }) {
  const startedAt = now().getTime();
  /** @type {Map<string, { failures: number, lastOkAt: number | null, lastError: string | null, open: Set<string> }>} */
  const accounts = new Map();
  /** Open problems that are not about one account (backup). */
  const open = new Set();
  /** @type {{ at: string, kind: string, text: string, delivery: string }[]} */
  const recent = [];
  let timer;

  const short = (text) => String(text ?? '').replace(/\s+/g, ' ').slice(0, MAX_ERROR);

  function entry(email) {
    if (!accounts.has(email)) accounts.set(email, { failures: 0, lastOkAt: null, lastError: null, open: new Set() });
    return accounts.get(email);
  }

  async function notify(kind, text) {
    const line = `Job Hunt server: ${text}`;
    log(`alert ${kind}: ${text}`);
    const delivery = telegram ? await telegram.send(line) : 'not configured';
    recent.unshift({ at: now().toISOString(), kind, text, delivery });
    recent.length = Math.min(recent.length, KEEP_RECENT);
    return delivery;
  }

  /** Raise a problem once. */
  async function raise(set, key, kind, text) {
    if (set.has(key)) return;
    set.add(key);
    await notify(kind, text);
  }

  /** Clear a problem, with a recovery message if it had been raised. */
  async function clear(set, key, text) {
    if (!set.delete(key)) return;
    await notify('recovered', text);
  }

  async function checkStale() {
    const { pollSeconds, alertStaleHours } = secrets.settings.get();
    if (!(pollSeconds > 0) || !(alertStaleHours > 0)) return;
    const limit = alertStaleHours * HOUR;
    for (const a of secrets.accounts.list()) {
      if (a.status !== 'connected') continue;
      const e = entry(a.email);
      const since = e.lastOkAt ?? startedAt;
      if (now().getTime() - since >= limit) {
        await raise(e.open, 'stale', 'stale', `no successful Gmail check for ${a.email} in ${alertStaleHours} h${e.lastError ? ` (last error: ${short(e.lastError)})` : ''}.`);
      }
    }
  }

  return {
    /** Called by watch.mjs after every checkAll(). Never throws. */
    async watchRun(result) {
      try {
        if (result?.skipped) return;
        const { alertAfterFailures } = secrets.settings.get();
        for (const a of secrets.accounts.list()) {
          const e = entry(a.email);
          if (a.status === 'needs_reauth') {
            await raise(e.open, 'reauth', 'reauth', `${a.email} needs reconnecting (Google stopped accepting its login). Open the dashboard and press Reconnect.`);
            continue;
          }
          await clear(e.open, 'reauth', `${a.email} is connected again.`);
          const error = result.errors?.[a.email];
          if (error) {
            e.failures += 1;
            e.lastError = error;
            if (alertAfterFailures > 0 && e.failures >= alertAfterFailures) {
              await raise(e.open, 'failing', 'failing', `Gmail check for ${a.email} failed ${e.failures} times in a row: ${short(error)}`);
            }
          } else if (result.ok?.includes(a.email)) {
            e.failures = 0;
            e.lastError = null;
            e.lastOkAt = now().getTime();
            if (e.open.has('failing') || e.open.has('stale')) {
              e.open.delete('failing');
              e.open.delete('stale');
              await notify('recovered', `Gmail checks for ${a.email} work again.`);
            }
          }
        }
        await checkStale();
      } catch (err) {
        log(`alerts: ${err.message}`);
      }
    },

    /** Called by backup.mjs after each run. Never throws. */
    async backupRun(result) {
      try {
        if (result.ok) await clear(open, 'backup', 'backups work again.');
        else await raise(open, 'backup', 'backup', `backup failed: ${short(result.error)}`);
      } catch (err) {
        log(`alerts: ${err.message}`);
      }
    },

    /** Hourly, independent of the poll loop. */
    tick: () => checkStale().catch((err) => log(`alerts: ${err.message}`)),

    /** A message you asked for (dashboard "Send test alert"). */
    test: () => notify('test', 'test alert. If you can read this, alerts reach you.'),

    status: () => ({
      recent: [...recent],
      open: [...open, ...[...accounts].flatMap(([email, e]) => [...e.open].map((k) => `${k}: ${email}`))],
    }),

    start() {
      if (timer) return;
      timer = setInterval(() => this.tick(), HOUR);
      timer.unref?.();
    },
    stop() {
      clearInterval(timer);
      timer = undefined;
    },
  };
}
