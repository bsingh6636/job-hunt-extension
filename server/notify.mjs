/**
 * Notifications, split by channel so each kind is easy to read on its own:
 *
 *   health    the server itself: Gmail checks failing, reconnect needed, backups (alerts.mjs)
 *   sent      a scheduled mail or follow-up went out (schedule.mjs)
 *   replies   someone answered, so their follow-ups were stopped; auto-replies that were ignored
 *   failures  a scheduled mail failed, is being retried, bounced, or its state is unknown
 *
 * Every notification is written to the `notifications` table first (dashboard,
 * REST `GET /api/mail/notifications`, MCP `list_notifications`, or plain SQL),
 * then sent to Telegram. Each channel can go to its own Telegram chat or forum
 * topic (Settings > Telegram alerts > Channels), fall back to the default chat,
 * or be off (kept in the table only).
 *
 * Text carries addresses and subjects, never mail bodies. send() never throws.
 */

export const CHANNELS = {
  health: { label: 'Server health', icon: '🩺' },
  sent: { label: 'Mail sent', icon: '📤' },
  replies: { label: 'Replies (follow-ups stopped)', icon: '↩️' },
  failures: { label: 'Send failures', icon: '⚠️' },
};

/**
 * @param {{
 *   secrets: ReturnType<typeof import('./secrets.mjs').createSecretStore>,
 *   telegram?: { send: (text: string, opts?: { channel?: string }) => Promise<string> },
 *   log?: (line: string) => void,
 * }} deps
 */
export function createNotifier({ secrets, telegram, log = () => {} }) {
  return {
    /**
     * @param {string} channel one of CHANNELS
     * @param {string} text
     * @param {{ account?: string | null, ref?: string | null }} [meta]
     * @returns {Promise<string>} delivery: ok | off | not configured | failed: ...
     */
    async send(channel, text, { account, ref } = {}) {
      const ch = CHANNELS[channel] ? channel : 'health';
      const line = `${CHANNELS[ch].icon} ${text}`;
      let id;
      try {
        id = secrets.notifications.add({ channel: ch, account: account ?? null, text, ref: ref ?? null });
      } catch (err) {
        log(`notify: could not store: ${err.message}`);
      }
      let delivery = 'not configured';
      try {
        if (telegram) delivery = await telegram.send(line, { channel: ch });
      } catch (err) {
        delivery = `failed: ${err.message}`;
      }
      if (id !== undefined) {
        try {
          secrets.notifications.setDelivery(id, delivery);
        } catch {}
      }
      log(`notify ${ch}: ${text} [${delivery}]`);
      return delivery;
    },

    list: (filters) => secrets.notifications.list(filters),
  };
}
