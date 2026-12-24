import { PUBLIC_DOMAINS } from './schedule.mjs';
import { cleanLinks, fmtIst, istAt, istParts } from './reminders.mjs';
import { gmailLink } from './watch.mjs';

/**
 * Reminders made from the job search itself (docs/plans/discord-bot, phase 5).
 *
 * Every minute it looks at what is new:
 *
 *   - An application in the job-search log (mail, extension, portal, import)
 *     gets a "Check Acme" reminder 2 working days later at 10:00 India time,
 *     unless follow-up mails are already scheduled to those people (they do
 *     the checking) or a check for that company is open. The check closes
 *     itself when the company answers: a recruiter reply, rejection,
 *     interview, offer or call in the log, or an important mail from their
 *     domain or thread.
 *   - An interview, from a mail alert (with a time) or an "interview" log
 *     entry in the future, gets two prep reminders: the evening before
 *     (19:00) and 2 hours before.
 *   - An assessment with a deadline, from a mail alert, gets a reminder a
 *     day before the deadline; it turns critical 6 hours before.
 *
 * Each source is looked at once (job_links rows "seen:<source>", written
 * before the reminder is made): a crash can miss a reminder but never makes
 * two.
 */

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const TICK_MS = 60_000;
/** How often a "Check Acme" reminder nags once due. */
export const CHECK_NAG_MINUTES = 120;
const APPLICATION_EVENTS = ['application', 'portal_application'];
const ANSWER_EVENTS = ['recruiter_reply', 'rejection', 'interview', 'offer', 'call'];
const ASSESSMENT = /\b(assessments?|coding (?:test|challenge|round)|online test|take[- ]home|assignment|hackerrank|hackerearth|codility|codesignal|testgorilla|mettl)\b/i;
const INTERVIEW = /\b(interviews?|technical round|hr round|final round|next round)\b/i;

/** "assessment" | "interview" | null for the text of a mail alert. */
export const stepKind = (text) => (ASSESSMENT.test(text ?? '') ? 'assessment' : INTERVIEW.test(text ?? '') ? 'interview' : null);

/** `n` working days (Mon-Fri, India time) after `date`, at `hour`:00 India time. */
export function addWorkingDays(date, n, hour = 10) {
  let d = new Date(date);
  let left = n;
  while (left > 0) {
    d = new Date(d.getTime() + DAY);
    const day = istParts(d).day;
    if (day !== 0 && day !== 6) left--;
  }
  return istAt(d, hour);
}

/** "2026-12-25 18:00" India time to a Date, or null. */
function istDeadline(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{1,2}):(\d{2}))?$/.exec(String(s ?? '').trim());
  if (!m) return null;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4] ?? 23), Number(m[5] ?? 59)) - 330 * MIN);
  return Number.isNaN(d.getTime()) ? null : d;
}

const domainOf = (email) => String(email ?? '').toLowerCase().split('@')[1] ?? '';
const companyDomains = (recipients) => [...new Set((recipients ?? []).map(domainOf).filter((d) => d && !PUBLIC_DOMAINS.has(d)))];
const same = (a, b) => Boolean(a && b && String(a).trim().toLowerCase() === String(b).trim().toLowerCase());

function safeLinks(list) {
  const out = [];
  for (const l of list) {
    try {
      out.push(...cleanLinks([l]));
    } catch {}
  }
  return out;
}

/**
 * @param {{
 *   secrets: ReturnType<typeof import('./secrets.mjs').createSecretStore>,
 *   reminders: () => ReturnType<typeof import('./reminders.mjs').createReminders>,
 *   now?: () => Date,
 *   log?: (line: string) => void,
 * }} deps
 */
export function createJobLinks({ secrets, reminders, now = () => new Date(), log = () => {} }) {
  let timer;
  let running = false;

  /** Mark a source as looked at; false when it was looked at before. */
  const firstLook = (src, note) => secrets.jobLinks.add({ key: `seen:${src}`, kind: 'seen', note });

  function make(key, kind, fields, reminder) {
    const r = reminders().create({ ...reminder, source: 'joblog', sourceRef: key });
    secrets.jobLinks.add({ key, kind, reminderId: r.id, ...fields });
    log(`job links: ${key} -> ${r.id} (${reminder.text.split('\n')[0]})`);
    return r;
  }

  function onApplication(row, t) {
    const src = `log:${row.id}`;
    if (secrets.jobLinks.has(`seen:${src}`)) return;
    const due = addWorkingDays(new Date(row.at), 2);
    if (due.getTime() < t.getTime() - DAY) return void firstLook(src, 'too old for a check');
    const company = row.company ?? companyDomains(row.recipients)[0] ?? null;
    if (company && secrets.jobLinks.open('check').some((l) => same(l.company, company))) return void firstLook(src, 'a check for this company is open');
    const followUp = row.account
      ? secrets.scheduled.activeSequences(row.account).some((s) => (row.threadId && s.threadId === row.threadId) || (s.recipients ?? []).some((x) => (row.recipients ?? []).includes(x)))
      : false;
    if (followUp) return void firstLook(src, 'follow-up mails are scheduled');
    if (!firstLook(src)) return;
    const label = company ?? row.role ?? row.subject ?? 'your application';
    const job = row.extra?.link ?? row.extra?.url ?? row.extra?.jobUrl;
    make(
      `check:${src}`,
      'check',
      { account: row.account, company, threadId: row.threadId, recipients: row.recipients, since: row.at },
      {
        text: `Check ${label}${row.role && company ? ` (${row.role})` : ''}: any answer? Applied ${fmtIst(new Date(row.at))}.\nCloses by itself when they reply.`,
        dueAt: due,
        priority: 'normal',
        nagMinutes: CHECK_NAG_MINUTES,
        links: safeLinks([
          ...(typeof job === 'string' ? [{ url: job, label: 'Job post' }] : []),
          ...(row.account && row.threadId ? [{ url: gmailLink(row.account, row.threadId), label: 'Open in Gmail' }] : []),
        ]),
      },
    );
  }

  /** Two prep reminders for an interview at `when`. */
  function prep(src, when, { company, role, account, link }, t) {
    if (!firstLook(src)) return;
    const who = company ? `${company} ` : '';
    const what = `${who}interview${role ? ` (${role})` : ''}`;
    const links = safeLinks(link ? [link] : []);
    let evening = istAt(new Date(when.getTime() - DAY), 19);
    if (evening <= t) evening = when.getTime() - t.getTime() > 3 * HOUR ? t : null;
    if (evening) make(`prep1:${src}`, 'prep', { account, company, deadline: when.toISOString() }, { text: `Prepare for the ${what}: ${fmtIst(when)}.\nCompany, role, your notes, questions to ask.`, dueAt: evening, priority: 'high', links });
    const before = [2 * HOUR, 30 * MIN].map((ms) => new Date(when.getTime() - ms)).find((d) => d > t);
    if (before) make(`prep2:${src}`, 'prep', { account, company, deadline: when.toISOString() }, { text: `${what[0].toUpperCase()}${what.slice(1)} at ${fmtIst(when)}.\nGet ready: link, camera, quiet room.`, dueAt: before, priority: 'critical', links });
  }

  function assessment(src, deadline, { company, account, link }, t) {
    if (!firstLook(src)) return;
    const left = deadline.getTime() - t.getTime();
    make(`assess:${src}`, 'assessment', { account, company, deadline: deadline.toISOString() }, {
      text: `Finish the ${company ? `${company} ` : ''}assessment: deadline ${fmtIst(deadline)}.`,
      dueAt: new Date(Math.max(t.getTime(), deadline.getTime() - DAY)),
      priority: left <= 6 * HOUR ? 'critical' : 'high',
      links: safeLinks(link ? [link] : []),
    });
  }

  /** Evidence that the company answered since the check began; returns a note or null. */
  function answered(l) {
    const domains = companyDomains(l.recipients);
    const rows = secrets.appLog.list({ after: l.since, limit: 500 });
    const hit = rows.find((r) => ANSWER_EVENTS.includes(r.event) && ((l.threadId && r.threadId === l.threadId) || same(r.company, l.company)));
    if (hit) return `${hit.event.replace('_', ' ')} logged ${fmtIst(new Date(hit.at))}`;
    const mail = secrets.mailTriage
      .list({ verdict: 'important', limit: 300 })
      .find((m) => m.createdAt >= l.since && ((l.threadId && m.threadId === l.threadId) || domains.includes(domainOf(m.fromAddr)) || same(m.company, l.company)));
    return mail ? `mail from ${mail.fromAddr}` : null;
  }

  async function tick() {
    if (running) return { skipped: true };
    running = true;
    const out = { checks: 0, preps: 0, assessments: 0, closed: 0, raised: 0 };
    try {
      const t = now();
      // New applications.
      const since = new Date(t.getTime() - 10 * DAY).toISOString();
      // Oldest first, so the first application to a company is the one its check names.
      const apps = APPLICATION_EVENTS.flatMap((event) => secrets.appLog.list({ event, after: since, limit: 500 })).sort((a, b) => String(a.at).localeCompare(String(b.at)) || a.id - b.id);
      for (const row of apps) {
        try {
          const had = secrets.jobLinks.has(`check:log:${row.id}`);
          onApplication(row, t);
          if (!had && secrets.jobLinks.has(`check:log:${row.id}`)) out.checks++;
        } catch (err) {
          log(`job links: application ${row.id}: ${err.message}`);
        }
      }
      // Interviews logged with a time in the future.
      for (const row of secrets.appLog.list({ event: 'interview', after: t.toISOString(), limit: 200 })) {
        const link = typeof row.extra?.link === 'string' ? { url: row.extra.link, label: 'Interview link' } : undefined;
        prep(`log:${row.id}`, new Date(row.at), { company: row.company, role: row.role, account: row.account, link }, t);
      }
      // Mail alerts about an interview or assessment with a time.
      for (const m of secrets.mailTriage.list({ verdict: 'important', limit: 200 })) {
        if (Date.parse(m.createdAt) < t.getTime() - 3 * DAY) break;
        const src = `mail:${m.account}:${m.messageId}`;
        if (secrets.jobLinks.has(`seen:${src}`)) continue;
        const kind = stepKind(`${m.subject ?? ''} ${m.summary ?? ''} ${m.action ?? ''}`);
        const when = istDeadline(m.deadline);
        const link = { url: gmailLink(m.account, m.messageId), label: 'Open the mail' };
        if (kind === 'interview' && when && when > t) {
          prep(src, when, { company: m.company, role: m.role, account: m.account, link }, t);
          out.preps++;
        } else if (kind === 'assessment' && when && when > t) {
          assessment(src, when, { company: m.company, account: m.account, link }, t);
          out.assessments++;
        } else firstLook(src, kind ? `${kind} without a time` : 'not an interview or assessment');
      }
      // Close checks the company answered; close links whose reminder is closed.
      for (const kind of ['check', 'prep', 'assessment']) {
        for (const l of secrets.jobLinks.open(kind)) {
          const r = l.reminderId ? secrets.reminders.get(l.reminderId) : undefined;
          if (!r || ['done', 'seen', 'cancelled'].includes(r.state)) {
            secrets.jobLinks.close(l.key, 'reminder closed');
            continue;
          }
          if (kind === 'check') {
            const why = answered(l);
            if (why) {
              reminders().update(r.id, { text: `${r.text.split('\n')[0]}\nClosed by itself: ${why}.` }, { via: 'joblog' });
              reminders().act(r.id, 'done', { via: 'joblog' });
              secrets.jobLinks.close(l.key, why);
              out.closed++;
            }
          } else if (kind === 'assessment' && l.deadline) {
            const left = Date.parse(l.deadline) - t.getTime();
            if (left <= 0) secrets.jobLinks.close(l.key, 'deadline passed');
            else if (left <= 6 * HOUR && r.priority !== 'critical') {
              reminders().update(r.id, { priority: 'critical' }, { via: 'joblog' });
              out.raised++;
            }
          } else if (kind === 'prep' && l.deadline && Date.parse(l.deadline) < t.getTime() - DAY) secrets.jobLinks.close(l.key, 'interview passed');
        }
      }
      return out;
    } finally {
      running = false;
    }
  }

  return {
    tick,
    list: (f) => secrets.jobLinks.list(f),
    start() {
      if (timer) return;
      timer = setInterval(() => tick().catch((err) => log(`job links: ${err.message}`)), TICK_MS);
      timer.unref?.();
      setTimeout(() => tick().catch((err) => log(`job links: ${err.message}`)), 10_000).unref?.();
    },
    stop() {
      clearInterval(timer);
      timer = undefined;
    },
  };
}
