import { HttpError } from './http.mjs';
import { istAt, istParts, PRIORITIES, REPEAT_UNITS } from './reminders.mjs';

/**
 * Reads /remind text such as "call Rahul tomorrow 10am every 20m" into a
 * reminder: what, when (India time), nag interval and repeat.
 *
 * Fixed rules first (plainParse). When they find no time, or leave words that
 * look like time words they did not understand ("next friday", "evening"),
 * AI reads the text (ai.mjs), if it is set up and under its daily cap.
 * When AI is down, the rules' answer is used if there is one; otherwise the
 * user is asked to say the time another way. The reply in Discord always
 * repeats what was understood ("Tue 22 Dec 10:00 IST, nag every 20m"), so a
 * wrong reading is seen at once and can be cancelled.
 *
 * Rules understand:
 *   when:    in 20m / in 2h / in 3 days; today, tonight, tomorrow (tmrw), day after tomorrow;
 *            mon..sun (next one); 22 dec, dec 22, 2026-12-22; 10am, 10:30, 10.30pm, noon
 *            (a date without a time is 09:00; a time without a date is today, or tomorrow if past)
 *   nag:     every 20m / every 1h (also "nag every ...")
 *   repeat:  daily / every day, every weekday / weekdays, weekly / every week,
 *            every N days / every N weeks, hourly
 */

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const DAY_NAMES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const MONTH_RE = '(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\\.?';
const DAY_RE = '(sun|mon|tue|tues|wed|thu|thur|thurs|fri|sat)(?:day|nesday|rsday|urday|sday)?';
/** Words that mean the rules may have missed part of the time. */
const TIME_WORDS = /\b(next|after|before|morning|evening|afternoon|night|weekend|week|month|year|o'?clock|until|till|by|end of|eod|eow|hrs?|mins?|minutes?|hours?|days?|\d)\b/i;

/** The moment for an India-time calendar date and clock time. */
function istDate(year, month, date, hour, minute) {
  return new Date(Date.UTC(year, month, date, hour, minute) - 330 * MIN);
}

/**
 * @param {string} input
 * @param {Date} now
 * @returns {{ task: string, dueAt: Date, nagMinutes?: number, repeat?: { every: number, unit: string }, confident: boolean } | null}
 */
export function plainParse(input, now) {
  let s = ` ${String(input).replace(/\s+/g, ' ').trim()} `;
  const take = (re) => {
    const m = re.exec(s);
    if (m) s = s.slice(0, m.index) + ' ' + s.slice(m.index + m[0].length);
    return m;
  };

  let nagMinutes;
  let repeat;
  let m;
  if ((m = take(/\s(?:and\s+)?(?:nag\s+)?every\s+(\d{1,4})\s*(m|mins?|minutes?|h|hrs?|hours?)\b/i))) {
    nagMinutes = Number(m[1]) * (/^h/i.test(m[2]) ? 60 : 1);
  }
  if ((m = take(/\s(?:repeat\s+)?(daily|every\s+day|weekly|every\s+week|hourly|every\s+weekdays?|weekdays|on\s+weekdays)\b/i))) {
    const w = m[1].toLowerCase();
    repeat = /weekday/.test(w) ? { every: 1, unit: 'weekday' } : /week/.test(w) ? { every: 1, unit: 'week' } : /hour/.test(w) ? { every: 1, unit: 'hour' } : { every: 1, unit: 'day' };
  } else if ((m = take(/\s(?:repeat\s+)?every\s+(\d{1,3})\s+(days?|weeks?)\b/i))) {
    repeat = { every: Number(m[1]), unit: /week/i.test(m[2]) ? 'week' : 'day' };
  }

  let due;
  if ((m = take(/\sin\s+(\d{1,4})\s*(m|mins?|minutes?|h|hrs?|hours?|d|days?)\b/i))) {
    const n = Number(m[1]);
    const unit = m[2].toLowerCase();
    due = new Date(now.getTime() + n * (unit.startsWith('h') ? HOUR : unit.startsWith('d') ? DAY : MIN));
  }

  // Date part.
  let date; // { year, month, date } in India time
  let defaultHour = 9;
  const today = istParts(now);
  const plusDays = (n) => {
    const p = istParts(new Date(now.getTime() + n * DAY));
    return { year: p.year, month: p.month, date: p.date };
  };
  if (!due) {
    if ((m = take(/\s(?:on\s+)?(\d{4})-(\d{2})-(\d{2})\b/))) date = { year: Number(m[1]), month: Number(m[2]) - 1, date: Number(m[3]) };
    else if ((m = take(new RegExp(`\\s(?:on\\s+)?(\\d{1,2})(?:st|nd|rd|th)?\\s+${MONTH_RE}(?=\\s)`, 'i')))) date = { year: today.year, month: MONTHS.indexOf(m[2].toLowerCase().slice(0, 3)), date: Number(m[1]), noYear: true };
    else if ((m = take(new RegExp(`\\s(?:on\\s+)?${MONTH_RE}\\s+(\\d{1,2})(?:st|nd|rd|th)?(?=\\s)`, 'i')))) date = { year: today.year, month: MONTHS.indexOf(m[1].toLowerCase().slice(0, 3)), date: Number(m[2]), noYear: true };
    else if ((m = take(/\s(?:the\s+)?day\s+after\s+tomorrow\b/i))) date = plusDays(2);
    else if ((m = take(/\s(tomorrow|tmrw|tmr)\b/i))) date = plusDays(1);
    else if ((m = take(/\s(today)\b/i))) date = plusDays(0);
    else if ((m = take(/\s(tonight)\b/i))) {
      date = plusDays(0);
      defaultHour = 20;
    } else if ((m = take(new RegExp(`\\s(?:on\\s+|this\\s+)?${DAY_RE}\\b`, 'i')))) {
      const want = DAY_NAMES.indexOf(m[1].toLowerCase().slice(0, 3));
      date = plusDays((want - today.day + 7) % 7); // today when it is that day; moved a week on below if the time has passed
      date.weekday = true;
    }
    if (date && date.month < 0) date = undefined;
  }

  // Time part.
  let hour;
  let minute = 0;
  if (!due) {
    if ((m = take(/\s(?:at\s+)?(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)(?=\s)/i))) {
      hour = Number(m[1]) % 12 + (/^p/i.test(m[3]) ? 12 : 0);
      minute = Number(m[2] ?? 0);
    } else if ((m = take(/\s(?:at\s+)?([01]?\d|2[0-3])[:.]([0-5]\d)(?=\s)/))) {
      hour = Number(m[1]);
      minute = Number(m[2]);
    } else if ((m = take(/\s(?:at\s+)?noon\b/i))) hour = 12;
    else if ((m = take(/\sat\s+(\d{1,2})(?=\s)/i))) hour = Number(m[1]); // "at 9": 24-hour clock
    if (hour !== undefined && (hour > 23 || minute > 59)) return null;
  }

  if (!due) {
    if (!date && hour === undefined) return null;
    if (date) {
      due = istDate(date.year, date.month, date.date, hour ?? defaultHour, minute);
      // "dec 2" in late December means next year; "monday 9am" said on Monday at 10 means next Monday.
      const earlierDay = date.month < today.month || (date.month === today.month && date.date < today.date);
      if (date.noYear && earlierDay) due = istDate(date.year + 1, date.month, date.date, hour ?? defaultHour, minute);
      if (due <= now && date.weekday) due = new Date(due.getTime() + 7 * DAY);
    } else {
      due = istAt(now, /** @type {number} */ (hour), minute);
      if (due <= now) due = new Date(due.getTime() + DAY);
    }
  }

  let task = s
    .replace(/^\s*(?:remind\s+me\s+(?:to\s+|about\s+)?|reminder\s*:?\s*)/i, ' ')
    .replace(/\s(?:at|on|by)\s*$/i, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s,.;:-]+|[\s,.;:-]+$/g, '')
    .trim();
  const confident = Boolean(task) && !TIME_WORDS.test(task);
  const rest = task;
  if (!task) task = String(input).trim();
  return { task, rest, dueAt: due, ...(nagMinutes ? { nagMinutes } : {}), ...(repeat ? { repeat } : {}), confident };
}

const ISO_FULL = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/i;
const ISO_LOCAL = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::\d{2}(?:\.\d{1,3})?)?)?$/;

/**
 * A time given on its own (MCP and REST): an ISO date-time, or words like
 * "tomorrow 10am" / "in 2h" / "next friday 6pm". An ISO time without an offset
 * and a bare date (09:00) are India time, never the server's clock zone.
 * Words go through the fixed rules, then AI when the rules leave words over.
 * @param {string | Date} value
 * @param {{ now: Date, ai?: { configured(): boolean, json(req: any): Promise<any> }, name?: string }} ctx
 * @returns {Promise<{ dueAt: Date, nagMinutes?: number, repeat?: { every: number, unit: string } | null, priority?: string, via: 'iso' | 'rules' | 'ai', note?: string }>}
 */
export async function parseWhen(value, { now, ai, name = 'dueAt' }) {
  const bad = (extra = '') => new HttpError(400, `${name}: an ISO time (2026-12-22T10:00:00+05:30; no offset = India time) or words like "tomorrow 10am" or "in 2h"${extra}`);
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) throw bad();
    return { dueAt: value, via: 'iso' };
  }
  const raw = String(value ?? '').trim();
  if (!raw) throw bad();
  if (ISO_FULL.test(raw)) {
    const d = new Date(raw);
    if (Number.isNaN(d.getTime())) throw bad();
    return { dueAt: d, via: 'iso' };
  }
  const m = ISO_LOCAL.exec(raw);
  if (m) {
    const [y, mo, da, h = 9, mi = 0] = m.slice(1).map((x) => (x === undefined ? undefined : Number(x)));
    const d = istDate(/** @type {number} */ (y), /** @type {number} */ (mo) - 1, /** @type {number} */ (da), /** @type {number} */ (h), /** @type {number} */ (mi));
    if (Number.isNaN(d.getTime()) || mo < 1 || mo > 12 || da < 1 || da > 31 || h > 23 || mi > 59) throw bad();
    return { dueAt: d, via: 'iso' };
  }
  const rules = plainParse(raw, now);
  if (rules && rules.rest === '') return { dueAt: rules.dueAt, nagMinutes: rules.nagMinutes, repeat: rules.repeat ?? null, via: 'rules' };
  try {
    const p = await parseRemind(raw, { now, ai });
    return { dueAt: p.dueAt, nagMinutes: p.nagMinutes, repeat: p.repeat ?? null, priority: p.priority, via: p.via, ...(p.note || p.via === 'rules' ? { note: p.note ?? `the words "${short(rules?.rest ?? '')}" were not understood` } : {}) };
  } catch {
    throw bad();
  }
}

const short = (s) => (s.length > 60 ? `${s.slice(0, 59)}…` : s);

const AI_SCHEMA = {
  type: 'object',
  properties: {
    understood: { type: 'boolean', description: 'false when the text gives no time at all' },
    task: { type: 'string', description: 'what to be reminded about, without the time words' },
    date: { type: 'string', description: 'YYYY-MM-DD, India time' },
    time: { type: 'string', description: 'HH:MM 24-hour, India time; 09:00 when only a day is given' },
    nag_minutes: { type: 'integer', description: 'minutes between reminders when the text says how often to nag (every 20m), else 0' },
    repeat_unit: { type: 'string', enum: ['none', ...REPEAT_UNITS], description: 'when the reminder itself repeats (daily, every weekday, weekly, every N hours)' },
    repeat_every: { type: 'integer', description: 'N for repeat_unit, 1 when not said' },
    priority: { type: 'string', enum: ['unspecified', ...PRIORITIES], description: 'only when the text says it is urgent / critical / important / low priority' },
  },
  required: ['understood', 'task', 'date', 'time', 'nag_minutes', 'repeat_unit', 'repeat_every', 'priority'],
  additionalProperties: false,
};

/**
 * @param {string} text
 * @param {{ now: Date, ai?: { configured(): boolean, json(req: any): Promise<any> } }} ctx
 * @returns {Promise<{ task: string, dueAt: Date, nagMinutes?: number, repeat?: { every: number, unit: string } | null, priority?: string, via: 'rules' | 'ai', note?: string }>}
 */
export async function parseRemind(text, { now, ai }) {
  const raw = String(text ?? '').trim();
  if (!raw) throw new HttpError(400, 'say what and when, e.g. "call Rahul tomorrow 10am every 20m"');
  const rules = plainParse(raw, now);
  if (rules?.confident) return { ...rules, via: 'rules' };
  let note;
  if (ai?.configured()) {
    try {
      const p = istParts(now);
      const r = await ai.json({
        purpose: 'remind',
        instructions: `Read a reminder someone typed. It is now ${DAY_NAMES[p.day]} ${p.year}-${String(p.month + 1).padStart(2, '0')}-${String(p.date).padStart(2, '0')} ${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')} in India (IST). Give the first time it is due, in India time; a time already past today means tomorrow.`,
        data: raw,
        schema: AI_SCHEMA,
        maxTokens: 1500,
      });
      const dm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(r.date ?? '');
      const tm = /^(\d{1,2}):(\d{2})$/.exec(r.time ?? '');
      if (r.understood && dm && tm) {
        const dueAt = istDate(Number(dm[1]), Number(dm[2]) - 1, Number(dm[3]), Number(tm[1]), Number(tm[2]));
        if (!Number.isNaN(dueAt.getTime())) {
          return {
            task: String(r.task || raw).trim().slice(0, 500),
            dueAt,
            ...(Number.isInteger(r.nag_minutes) && r.nag_minutes > 0 ? { nagMinutes: r.nag_minutes } : {}),
            repeat: REPEAT_UNITS.includes(r.repeat_unit) ? { every: Math.max(1, Number(r.repeat_every) || 1), unit: r.repeat_unit } : null,
            ...(PRIORITIES.includes(r.priority) ? { priority: r.priority } : {}),
            via: 'ai',
          };
        }
      }
      note = 'AI could not find a time either';
    } catch (err) {
      note = err.message;
    }
  }
  if (rules) return { ...rules, via: 'rules', ...(note ? { note } : {}) };
  throw new HttpError(400, `I could not find a time in that. Try "tomorrow 10am", "in 2h", "fri 6pm" or "22 dec 9:30".${note ? ` (${note})` : ''}`);
}
