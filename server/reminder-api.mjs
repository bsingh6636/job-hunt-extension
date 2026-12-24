import { requireScope } from './auth.mjs';
import { HttpError } from './http.mjs';
import { REMINDER_OPEN_STATES } from './secrets.mjs';
import { fmtIst, scheduleLine } from './reminders.mjs';
import { parseRemind, parseWhen } from './remind-parse.mjs';

/**
 * Reminders for agents and scripts (MCP tools and /api/reminders), phase 3 of
 * docs/plans/discord-bot. Every call needs the `reminders` scope (or admin),
 * goes through reminders.mjs (the same state machine as the Discord buttons)
 * and is written to the audit log with the key that made it.
 *
 * Times: an ISO time (no offset = India time) or words ("tomorrow 10am"); the
 * answer always carries `schedule`, the reading in words, so an agent can tell
 * the user exactly what was set.
 */

const CLOSED_STATES = ['seen', 'done', 'cancelled'];
const ALL_STATES = [...REMINDER_OPEN_STATES, ...CLOSED_STATES];
/** An agent stuck in a loop must not bury you in nagging reminders. */
export const MAX_OPEN_REMINDERS = 300;
const NAG_MIN = 5;
const NAG_MAX = 7 * 24 * 60;

/** What callers see: no Discord message ids or row version. */
export const publicReminder = (r) =>
  r && {
    id: r.id,
    text: r.text,
    priority: r.priority,
    state: r.state,
    dueAt: r.dueAt,
    due: fmtIst(new Date(r.dueAt)),
    schedule: scheduleLine(r),
    nagMinutes: r.nagMinutes,
    repeat: r.repeat,
    nextNagAt: r.nextNagAt,
    snoozedUntil: r.snoozedUntil,
    nagCount: r.nagCount,
    lastNagAt: r.lastNagAt,
    links: r.links,
    source: r.source,
    setBy: r.sourceRef?.startsWith('key:') ? r.sourceRef.slice(4) : null,
    lastError: r.lastError,
    createdAt: r.createdAt,
    closedAt: r.closedAt,
  };

/** "open" | "closed" | "all" | a comma list of states. */
function statesOf(state) {
  const s = String(state ?? 'open').trim().toLowerCase();
  if (s === 'open' || s === '') return REMINDER_OPEN_STATES;
  if (s === 'closed') return CLOSED_STATES;
  if (s === 'all') return ALL_STATES;
  const list = s.split(',').map((x) => x.trim()).filter(Boolean);
  const bad = list.filter((x) => !ALL_STATES.includes(x));
  if (bad.length || !list.length) throw new HttpError(400, `state: open, closed, all, or a comma list of ${ALL_STATES.join(', ')}`);
  return list;
}

/** Nag interval from a caller: minutes, or null = no nagging (shown in digests only). */
function nagOf(v) {
  if (v === undefined) return undefined;
  if (v === null || v === 'none' || v === 'digest') return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < NAG_MIN || n > NAG_MAX) throw new HttpError(400, `nagMinutes: a whole number from ${NAG_MIN} to ${NAG_MAX}, or null for no nagging (digest only)`);
  return n;
}

/**
 * @param {{
 *   reminders: ReturnType<typeof import('./reminders.mjs').createReminders>,
 *   secrets: ReturnType<typeof import('./secrets.mjs').createSecretStore>,
 *   ai?: { configured(): boolean, json(req: any): Promise<any> },
 *   now?: () => Date,
 * }} deps
 */
export function createReminderApi({ reminders, secrets, ai, now = () => new Date() }) {
  const sourceOf = (via) => (via === 'mcp' ? 'mcp' : 'rest');

  /** Run a change, audit it (ok or failed) with the caller's key, and rethrow errors. */
  async function audited(principal, via, action, target, fn) {
    requireScope(principal, 'reminders');
    const entry = { keyId: principal.keyId, keyName: principal.name, via, action };
    try {
      const out = await fn();
      secrets.audit.add({ ...entry, target: out?.reminder?.id ?? target ?? null, ok: true, detail: out?.detail });
      return out.result;
    } catch (err) {
      secrets.audit.add({ ...entry, target: target ?? null, ok: false, error: String(err.message ?? err).slice(0, 300) });
      throw err;
    }
  }

  const changeResult = (res, what) => ({
    changed: res.changed,
    ...(res.changed ? {} : { message: `Nothing changed: the reminder is ${res.reminder.state}${what ? ` (${what})` : ''}.` }),
    reminder: publicReminder(res.reminder),
  });

  return {
    /**
     * @param {any} principal
     * @param {string} via
     * @param {{ text?: string, dueAt?: string, priority?: string, nagMinutes?: number | null, repeat?: { unit: string, every?: number } | null, links?: unknown[] }} a
     */
    create(principal, via, a = {}) {
      return audited(principal, via, 'reminder_create', null, async () => {
        if (typeof a.text !== 'string' || !a.text.trim()) throw new HttpError(400, 'text: what to remind about (it may include the time, e.g. "call Rahul tomorrow 10am")');
        const counts = secrets.reminders.counts();
        const open = REMINDER_OPEN_STATES.reduce((n, s) => n + (counts[s] ?? 0), 0);
        if (open >= MAX_OPEN_REMINDERS) throw new HttpError(429, `already ${open} open reminders (limit ${MAX_OPEN_REMINDERS}); close some first`);
        let text = a.text.trim();
        let when;
        if (a.dueAt !== undefined && a.dueAt !== null && a.dueAt !== '') when = await parseWhen(a.dueAt, { now: now(), ai });
        else {
          // The time is inside the text, as in Discord's /remind.
          const p = await parseRemind(text, { now: now(), ai });
          text = p.task;
          when = p;
        }
        const nagMinutes = nagOf(a.nagMinutes);
        const r = reminders.create({
          text,
          dueAt: when.dueAt,
          priority: a.priority ?? when.priority ?? 'normal',
          ...(nagMinutes !== undefined ? { nagMinutes } : when.nagMinutes ? { nagMinutes: Math.min(Math.max(when.nagMinutes, NAG_MIN), NAG_MAX) } : {}),
          repeat: a.repeat !== undefined ? a.repeat : when.repeat ?? null,
          links: a.links,
          source: sourceOf(via),
          sourceRef: `key:${principal.name}`,
        });
        return {
          reminder: r,
          detail: { dueAt: r.dueAt, readBy: when.via, text: r.text.slice(0, 120) },
          result: { reminder: publicReminder(r), readBy: when.via, ...(when.note ? { note: when.note } : {}) },
        };
      });
    },

    /** @param {any} principal @param {{ state?: string, q?: string, dueBefore?: string, limit?: number }} [f] */
    async list(principal, f = {}) {
      requireScope(principal, 'reminders');
      const limit = f.limit === undefined ? 100 : Number(f.limit);
      if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new HttpError(400, 'limit: 1 to 500');
      const before = f.dueBefore ? (await parseWhen(f.dueBefore, { now: now(), name: 'dueBefore' })).dueAt : null;
      const q = f.q ? String(f.q).toLowerCase() : '';
      const rows = secrets.reminders
        .list({ states: statesOf(f.state), limit: q || before ? 2000 : limit })
        .filter((r) => (!q || r.text.toLowerCase().includes(q)) && (!before || new Date(r.dueAt) < before))
        .slice(0, limit);
      return { count: rows.length, now: now().toISOString(), reminders: rows.map(publicReminder) };
    },

    /** @param {any} principal @param {string} id */
    get(principal, id) {
      requireScope(principal, 'reminders');
      return publicReminder(reminders.get(id));
    },

    /**
     * Edit text, time, priority, nag interval (null = stop nagging), repeat or links.
     * @param {any} principal @param {string} via @param {{ id: string, text?: string, dueAt?: string, priority?: string, nagMinutes?: number | null, repeat?: any, links?: unknown[] }} a
     */
    update(principal, via, a = /** @type {any} */ ({})) {
      return audited(principal, via, 'reminder_update', a.id, async () => {
        const patch = {};
        let when;
        if (a.text !== undefined) patch.text = a.text;
        if (a.priority !== undefined) patch.priority = a.priority;
        if (a.links !== undefined) patch.links = a.links;
        if (a.repeat !== undefined) patch.repeat = a.repeat;
        const nag = nagOf(a.nagMinutes);
        if (nag !== undefined) patch.nagMinutes = nag;
        if (a.dueAt !== undefined && a.dueAt !== null && a.dueAt !== '') {
          when = await parseWhen(a.dueAt, { now: now(), ai });
          patch.dueAt = when.dueAt;
        }
        if (!Object.keys(patch).length) throw new HttpError(400, 'nothing to change: give text, dueAt, priority, nagMinutes, repeat or links');
        const res = reminders.update(String(a.id ?? ''), patch, { via });
        return {
          reminder: res.reminder,
          detail: { fields: Object.keys(patch) },
          result: { ...changeResult(res), ...(when ? { readBy: when.via, ...(when.note ? { note: when.note } : {}) } : {}) },
        };
      });
    },

    /** @param {any} principal @param {string} via @param {{ id: string, minutes?: number, until?: string }} a */
    snooze(principal, via, a = /** @type {any} */ ({})) {
      return audited(principal, via, 'reminder_snooze', a.id, async () => {
        let until;
        if (a.until !== undefined && a.until !== null && a.until !== '') until = (await parseWhen(a.until, { now: now(), ai, name: 'until' })).dueAt;
        else if (a.minutes === undefined) throw new HttpError(400, 'snooze: give minutes, or until (a time)');
        const res = reminders.act(String(a.id ?? ''), 'snooze', { ...(until ? { until } : { minutes: Number(a.minutes) }), via });
        return { reminder: res.reminder, detail: { until: res.reminder.snoozedUntil }, result: changeResult(res) };
      });
    },

    /**
     * Done (or seen = "I saw it" without doing it). A repeating reminder moves to its next time.
     * @param {any} principal @param {string} via @param {{ id: string, seen?: boolean }} a
     */
    complete(principal, via, a = /** @type {any} */ ({})) {
      const action = a.seen ? 'seen' : 'done';
      return audited(principal, via, `reminder_${action}`, a.id, async () => {
        const res = reminders.act(String(a.id ?? ''), action, { via });
        return { reminder: res.reminder, result: changeResult(res) };
      });
    },

    /** @param {any} principal @param {string} via @param {{ id: string }} a */
    cancel(principal, via, a = /** @type {any} */ ({})) {
      return audited(principal, via, 'reminder_cancel', a.id, async () => {
        const res = reminders.act(String(a.id ?? ''), 'cancel', { via });
        return { reminder: res.reminder, result: changeResult(res) };
      });
    },
  };
}
