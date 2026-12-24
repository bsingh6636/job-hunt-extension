import { digestText } from './discord-bot.mjs';
import { istAt } from './reminders.mjs';

/**
 * Getting reminders to Discord, and noticing when that stops working
 * (docs/plans/discord-bot, phase 6).
 *
 * createDelivery: every nag and digest goes through here, by the bot when it
 * is set up, else an explicitly approved webhook as text. It remembers the last delivery (kept in
 * secrets.sqlite, shown on the dashboard) and counts failures in a row: at
 * FAIL_AFTER it sends one health alert (Telegram, through notify.mjs) and one
 * "works again" message when a delivery succeeds after that.
 *
 * createDigests: at digestMorningHour and digestEveningHour (9:00 and 20:00
 * India time) a digest of overdue, today's, the next 7 days' and quiet
 * reminders, the same as /digest. A digest missed while the server was down is
 * sent late, up to 3 hours after its time; none is sent when nothing is open.
 */

export const FAIL_AFTER = 3;
const MIN = 60_000;
const HOUR = 60 * MIN;
const LATE_MAX = 3 * HOUR;

/**
 * @param {{
 *   secrets: ReturnType<typeof import('./secrets.mjs').createSecretStore>,
 *   bot: { canPost(): boolean, postNag(r: any): Promise<any>, postText(content: string): Promise<string> },
 *   webhook: { status(): { assistantTarget?: string | null }, send(m: { content: string, username?: string }): Promise<{ messageIds: string[] }> },
 *   notify?: (channel: string, text: string) => Promise<unknown>,
 *   now?: () => Date,
 *   log?: (line: string) => void,
 * }} deps
 */
export function createDelivery({ secrets, bot, webhook, notify = async () => {}, now = () => new Date(), log = () => {} }) {
  let failuresInRow = 0;
  let lastError = null;
  let lastErrorAt = null;
  let alerting = false;

  function via() {
    if (bot.canPost()) return 'bot';
    const target = webhook.status().assistantTarget;
    return target && target === secrets.settings.get().assistantWebhookTarget ? 'webhook' : null;
  }

  // Recheck at send time too. The bot can be removed while a batch is in progress.
  function sendToDiscord(content, sendBot) {
    const route = via();
    if (route === 'bot') return sendBot();
    if (route !== 'webhook') throw new Error('No approved Discord assistant destination');
    return webhook.send({ content, username: 'Reminders' }).then((out) => out.messageIds[0]);
  }

  function tell(text) {
    Promise.resolve(notify('health', text)).catch((err) => log(`delivery: health alert: ${err.message}`));
  }

  async function deliver(what, fn) {
    try {
      const out = await fn();
      secrets.state.set('discord:lastDeliveredAt', now().toISOString());
      if (alerting) tell(`Discord delivery works again (${what} delivered after ${failuresInRow} failed ${failuresInRow === 1 ? 'try' : 'tries'}).`);
      failuresInRow = 0;
      alerting = false;
      return out;
    } catch (err) {
      failuresInRow++;
      lastError = String(err.message ?? err).slice(0, 300);
      lastErrorAt = now().toISOString();
      if (failuresInRow >= FAIL_AFTER && !alerting) {
        alerting = true;
        tell(`Discord delivery is failing: ${failuresInRow} tries in a row (last: ${lastError}). Reminders are kept and retried every minute. Check the bot (npm run discord -- bot-status) or the webhook.`);
      }
      throw err;
    }
  }

  return {
    /** Something can deliver (bot or webhook). Reminders wait while this is false. */
    ready: () => via() !== null,

    /** One nag (reminders.mjs `send`): the bot's ids, or the webhook message id. */
    nag: (r, text) =>
      deliver('a reminder', () => sendToDiscord(text, () => bot.postNag(r))),

    /** A plain message (digests). */
    post: (content) => deliver('a digest', () => sendToDiscord(content, () => bot.postText(content))),

    /** For the dashboard: never a token or URL. */
    status: () => ({ via: via(), lastDeliveredAt: secrets.state.get('discord:lastDeliveredAt') ?? null, failuresInRow, lastError, lastErrorAt, alerting }),
  };
}

/**
 * @param {{
 *   secrets: ReturnType<typeof import('./secrets.mjs').createSecretStore>,
 *   delivery: ReturnType<typeof createDelivery>,
 *   now?: () => Date,
 *   log?: (line: string) => void,
 * }} deps
 */
export function createDigests({ secrets, delivery, now = () => new Date(), log = () => {} }) {
  let timer;
  let running = false;

  /** The digest slot that is due now and not sent yet, or null. */
  function dueSlot(t) {
    const s = secrets.settings.get();
    if (!s.reminderDigests || !delivery.ready()) return null;
    const last = secrets.state.get('digest:lastSlot');
    const slots = [
      { at: istAt(t, s.digestMorningHour), title: 'Morning digest' },
      { at: istAt(t, s.digestEveningHour), title: 'Evening digest' },
    ];
    return slots.filter((x) => x.at <= t && t.getTime() - x.at.getTime() < LATE_MAX && (!last || Date.parse(last) < x.at.getTime())).sort((a, b) => b.at.getTime() - a.at.getTime())[0] ?? null;
  }

  async function tick() {
    if (running) return { skipped: true };
    running = true;
    try {
      const t = now();
      const slot = dueSlot(t);
      if (!slot) return { sent: false };
      const open = secrets.reminders.list();
      if (!open.length) {
        secrets.state.set('digest:lastSlot', slot.at.toISOString());
        return { sent: false, empty: true };
      }
      await delivery.post(digestText(open, t, `${slot.title}: ${open.length} open`));
      secrets.state.set('digest:lastSlot', slot.at.toISOString());
      log(`digest: ${slot.title} sent (${open.length} open)`);
      return { sent: true, title: slot.title, open: open.length };
    } finally {
      running = false;
    }
  }

  return {
    tick,
    status: () => ({ lastSlot: secrets.state.get('digest:lastSlot') ?? null }),
    start() {
      if (timer) return;
      timer = setInterval(() => tick().catch((err) => log(`digest: ${err.message}`)), MIN);
      timer.unref?.();
    },
    stop() {
      clearInterval(timer);
      timer = undefined;
    },
  };
}
