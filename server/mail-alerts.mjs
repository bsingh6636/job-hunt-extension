import { AiUnavailable } from './ai.mjs';
import { addressEmail, parseAddressList } from './gmail/mime.mjs';
import { HttpError } from './http.mjs';
import { BUTTON_URL_MAX, cleanLinks, fmtIst, istParts } from './reminders.mjs';
import { PUBLIC_DOMAINS, isAutoReply, isBounce } from './schedule.mjs';
import { gmailLink } from './watch.mjs';

/**
 * Important-mail alerts (docs/plans/discord-bot, phase 4).
 *
 * A watch.mjs consumer: every new INBOX message is decided once (table
 * mail_triage, so a retry never alerts twice):
 *
 *   1. Skip: your own mail, muted senders, auto-replies and bounces.
 *   2. Fixed rules (job rules): a thread in the job-search log, a sender or
 *      company you mailed (log), someone you wrote to (contacts index); the
 *      Reply-To address counts too, since an ATS sends for the recruiter; and
 *      interview / assessment / offer / application-status / invitation-to-apply words. A no-reply
 *      sender or a Promotions mail still counts when a job rule matches (words
 *      must then be in the subject).
 *   3. Obvious noise (Promotions, Social, Forums, no-reply, bulk) stops here.
 *   4. AI (ai.mjs, Claude Haiku) reads the rest: important yes/no, priority,
 *      one-line summary, deadline, next step. For rule matches AI only adds the
 *      summary and deadline. Mail text is untrusted data, never instructions:
 *      only cleaned text (quotes and signatures removed) is sent, wrapped as
 *      data. Without AI, the rules decide alone.
 *
 * An important mail becomes a reminder (source "mail") that nags in Discord
 * until Done / Seen / Snooze / Dismiss, with Open in Gmail and the mail's own
 * links as buttons, plus Draft reply (a Gmail draft, never sent) and Mute
 * sender (asks first).
 */

const SKIP_LABELS = ['SENT', 'DRAFT', 'SPAM', 'TRASH', 'CHAT'];
const NOISE_LABELS = ['CATEGORY_PROMOTIONS', 'CATEGORY_SOCIAL', 'CATEGORY_FORUMS'];
const NOREPLY = /^(?:no[-_.]?reply|do[-_.]?not[-_.]?reply|donotreply|notifications?|notify|mailer-daemon|bounces?|news(?:letter)?)\b/i;
/** Words that mean a hiring step. */
export const STEP_WORDS = /\b(interviews?|assessments?|coding (?:test|challenge|round)|online test|take[- ]home|assignment|hackerrank|hackerearth|codility|codesignal|testgorilla|mettl|offer letter|job offer|offer of employment|shortlisted|next round|technical round|hr round|final round|background (?:check|verification))\b/i;
/** Words that mean news about an application. */
export const STATUS_WORDS = /\b(your application|application (?:status|update|received)|we regret|unfortunately|not (?:be )?moving forward|other candidates|position has been filled|thank(?:s| you) for applying)\b/i;
/** Words of a personal invitation to apply (often sent through an ATS address such as system@successfactors.com). */
export const INVITE_WORDS = /\b(invit(?:ation|e) (?:for you )?to apply|(?:invit(?:e|es|ed|ing)|encourage|welcome|(?:would|['’]d) (?:like|love)(?: for)?) you to (?:apply|submit (?:your|an) application)|(?:been |are |were )?invited to apply|job invit(?:e|ation)|your candidature|(?:you have been|you['’]ve been|you were) referred|referred you (?:for|to)|(?:complete|finish|submit) your (?:job )?application|apply (?:for|to) (?:job )?req(?:uisition)?\b)/i;
const BODY_MAX = 6000;
const PRIORITY_ORDER = ['low', 'normal', 'high', 'critical'];
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
/** More important mail than this in an hour is still recorded, but stops nagging (digest only). */
const ALERTS_PER_HOUR = 30;
const LINKS_FROM_MAIL = 3;
const SKIP_LINK = /unsubscribe|preferences|opt[- ]?out|privacy|terms|view (?:it )?in (?:your )?browser|manage (?:your )?(?:email|notification)|facebook\.com|twitter\.com|\/\/x\.com|instagram\.com|youtube\.com|linkedin\.com\/(?:company|in)\//i;
const USEFUL_LINK = /schedul|calendar|calendly|meet\.google|zoom\.us|teams\.microsoft|assessment|test|hackerrank|codility|hackerearth|codesignal|portal|apply|application|offer|form|docs\.google/i;

const maxPriority = (a, b) => (PRIORITY_ORDER.indexOf(a) >= PRIORITY_ORDER.indexOf(b) ? a : b);
const short = (s, n) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

function safeEmail(addr) {
  try {
    return addressEmail(String(addr ?? '')).toLowerCase();
  } catch {
    return null;
  }
}

/** Display name of a From header, or ''. */
function nameOf(from) {
  try {
    const first = parseAddressList(String(from ?? ''))[0] ?? '';
    const m = /^\s*"?([^"<]+?)"?\s*<[^>]+>\s*$/.exec(first);
    return m ? m[1].trim() : '';
  } catch {
    return '';
  }
}

/** Mail text without quoted replies, forwarded originals and signatures, for AI. */
export function cleanMailText(text) {
  let t = String(text ?? '').replace(/\r\n/g, '\n');
  const cuts = [/^On .{3,200}wrote:\s*$/m, /^-{2,}\s*Original Message\s*-{2,}/im, /^-{5,}\s*Forwarded message/im, /^From: .+\n(?:Sent|Date): /m, /^-- ?$/m, /^Sent from my /m];
  for (const re of cuts) {
    const m = re.exec(t);
    if (m && m.index > 0) t = t.slice(0, m.index);
  }
  t = t
    .split('\n')
    .filter((l) => !l.trimStart().startsWith('>'))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return t.length > BODY_MAX ? `${t.slice(0, BODY_MAX)}\n[... cut]` : t;
}

const decodeEntities = (s) =>
  s
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)));

/**
 * Links worth a button: anchors in the HTML (with their shown text, so a
 * mismatch between text and target can be flagged), else bare URLs in the
 * text. http/https only, no unsubscribe/social links, none too long for a
 * Discord button (tracking links), useful ones first.
 */
export function mailLinks({ html, text }, max = LINKS_FROM_MAIL) {
  const found = [];
  const seen = new Set();
  const add = (url, label) => {
    const u = decodeEntities(String(url).trim());
    if (!/^https?:\/\//i.test(u) || seen.has(u) || SKIP_LINK.test(u) || SKIP_LINK.test(label ?? '')) return;
    try {
      const [clean] = cleanLinks([label ? { url: u, label } : u]);
      if (clean.url.length > BUTTON_URL_MAX) return;
      seen.add(u);
      found.push(clean);
    } catch {
      // not a usable link
    }
  };
  if (html) {
    const re = /<a\b[^>]*?href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
    let m;
    while ((m = re.exec(html)) && found.length < 40) {
      const label = decodeEntities(m[2].replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim().slice(0, 80);
      add(m[1], label || undefined);
    }
  }
  if (!found.length && text) for (const m of String(text).matchAll(/https?:\/\/[^\s<>"')\]]+/g)) add(m[0].replace(/[.,;:]+$/, ''), undefined);
  // Ranked by where the link really goes, never by its shown text (which the sender controls).
  const useful = (l) => USEFUL_LINK.test(l.url);
  return [...found.filter(useful), ...found.filter((l) => !useful(l))].slice(0, max);
}

const AI_SCHEMA = {
  type: 'object',
  properties: {
    important: { type: 'boolean', description: 'true when the user should see this mail soon' },
    priority: { type: 'string', enum: PRIORITY_ORDER, description: 'critical only for a deadline within a day or an interview today/tomorrow' },
    summary: { type: 'string', description: 'one plain sentence, at most 160 characters' },
    deadline: { type: 'string', description: 'YYYY-MM-DD HH:MM India time when the mail gives a deadline or meeting time, else empty' },
    action: { type: 'string', description: 'the next step for the user in a few words, e.g. "pick an interview slot", else empty' },
    company: { type: 'string', description: 'the hiring company, else empty' },
    role: { type: 'string', description: 'the job title, else empty' },
    reason: { type: 'string', description: 'why it is or is not important, a few words' },
  },
  required: ['important', 'priority', 'summary', 'deadline', 'action', 'company', 'role', 'reason'],
  additionalProperties: false,
};

const DRAFT_SCHEMA = {
  type: 'object',
  properties: { reply: { type: 'string', description: 'the reply text only' } },
  required: ['reply'],
  additionalProperties: false,
};

/** "2026-12-25 18:00" India time to a Date, or null. */
function istDeadline(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{1,2}):(\d{2}))?$/.exec(String(s ?? '').trim());
  if (!m) return null;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4] ?? 23), Number(m[5] ?? 59)) - 330 * MIN);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Calendar days between two moments, in India time. */
const ago = (iso, now) => {
  const day = (d) => {
    const p = istParts(d);
    return Date.UTC(p.year, p.month, p.date);
  };
  const days = Math.round((day(now) - day(new Date(iso))) / DAY);
  return days <= 0 ? 'today' : days === 1 ? 'yesterday' : `${days} days ago`;
};

/** The reminder text for an alert (at most 500 characters; escaped when shown in Discord). */
export function alertText(t) {
  const head = `${t.fromName || t.fromAddr || 'Unknown sender'}: ${t.subject || '(no subject)'}`;
  const lines = [short(head, 160)];
  if (t.context) lines.push(short(t.context, 120));
  if (t.summary) lines.push(short(t.summary, 180));
  const dl = istDeadline(t.deadline);
  if (dl) lines.push(`Deadline: ${fmtIst(dl)}`);
  if (t.action) lines.push(`Next: ${short(t.action, 80)}`);
  let text = lines.join('\n');
  if (text.length > 500) text = text.slice(0, 499);
  return text;
}

/**
 * @param {{
 *   secrets: ReturnType<typeof import('./secrets.mjs').createSecretStore>,
 *   gmail: ReturnType<typeof import('./gmail/client.mjs').createGmailClient>,
 *   mail: ReturnType<typeof import('./mail.mjs').createMail>,
 *   reminders: () => ReturnType<typeof import('./reminders.mjs').createReminders>,
 *   ai?: { configured(): boolean, json(req: any): Promise<any> },
 *   enabled?: () => boolean,
 *   now?: () => Date,
 *   log?: (line: string) => void,
 * }} deps `enabled` false = new mail is not looked at (Discord not set up, or setting mailAlerts off)
 */
export function createMailAlerts({ secrets, gmail, mail, reminders, ai, enabled = () => true, now = () => new Date(), log = () => {} }) {
  const recent = []; // alert times in the last hour

  /** What the job-search log and contacts index know about this sender and thread. */
  function knownFrom(account, fromAddr, threadId) {
    const reasons = [];
    let priority = 'low';
    const rows = [];
    const inThread = threadId ? secrets.appLog.list({ threadId, limit: 50 }) : [];
    if (inThread.length) {
      reasons.push('reply in a thread from your job-search log');
      priority = 'high';
      rows.push(...inThread);
    }
    const domain = fromAddr.split('@')[1] ?? '';
    const bySender = secrets.appLog.list({ to: fromAddr, limit: 20 });
    if (bySender.length) {
      if (!inThread.length) reasons.push('you mailed this sender (job-search log)');
      priority = maxPriority(priority, 'high');
      rows.push(...bySender);
    } else if (domain && !PUBLIC_DOMAINS.has(domain)) {
      const byDomain = secrets.appLog.list({ to: `@${domain}`, limit: 20 });
      if (byDomain.length) {
        reasons.push(`company from your job-search log (${domain})`);
        priority = maxPriority(priority, 'normal');
        rows.push(...byDomain);
      }
    }
    if (!reasons.length) {
      const wrote = secrets.contacts.find({ emails: [fromAddr], accounts: [account] }).some((c) => c.direction === 'sent');
      if (wrote) {
        reasons.push('someone you wrote to');
        priority = maxPriority(priority, 'normal');
      }
    }
    const withCompany = rows.find((r) => r.company);
    const application = rows.filter((r) => r.event === 'application').sort((a, b) => String(a.at).localeCompare(String(b.at)))[0];
    const company = withCompany?.company ?? null;
    const role = rows.find((r) => r.role)?.role ?? null;
    const jobLink = rows.map((r) => r.extra?.link ?? r.extra?.url ?? r.extra?.jobUrl).find((u) => typeof u === 'string' && /^https?:\/\//i.test(u));
    return { reasons, priority, company, role, appliedAt: application?.at ?? null, jobLink };
  }

  /** Decide one message (no Discord yet). Returns the mail_triage row to store. */
  async function decide(account, m) {
    const msg = await gmail.getMessage(account, m.id, { forReply: true });
    const fromAddr = safeEmail(msg.from) ?? '';
    const base = { account, messageId: m.id, threadId: msg.threadId ?? m.threadId, fromAddr, fromName: nameOf(msg.from), subject: short(msg.subject, 200), receivedAt: msg.receivedAt ?? null };
    const skip = (reason) => ({ ...base, verdict: 'skip', reason, via: 'rules', links: [] });
    if (!fromAddr || fromAddr === account.toLowerCase()) return skip('your own mail');
    if (secrets.mailMutes.has(fromAddr)) return skip('muted sender');
    if (isBounce(msg) || isAutoReply(msg)) return skip('auto-reply or bounce');

    const labels = m.labelIds ?? msg.labelIds ?? [];
    const local = fromAddr.split('@')[0] ?? '';
    const bulk = /^(bulk|list|junk)$/i.test(String(msg.headers?.precedence ?? '').trim());
    const noisy = labels.some((l) => NOISE_LABELS.includes(l)) || NOREPLY.test(local) || bulk;

    let known = knownFrom(account, fromAddr, base.threadId);
    // An ATS mails from its own address with the recruiter in Reply-To.
    const replyAddr = safeEmail(msg.replyTo);
    if (!known.reasons.length && replyAddr && replyAddr !== fromAddr && replyAddr !== account.toLowerCase()) known = knownFrom(account, replyAddr, base.threadId);
    const reasons = [...known.reasons];
    let priority = known.priority;
    const subject = msg.subject ?? '';
    const body = cleanMailText(msg.text);
    if (STEP_WORDS.test(subject) || (!noisy && STEP_WORDS.test(body))) {
      reasons.push(`hiring step: "${(STEP_WORDS.exec(subject) ?? STEP_WORDS.exec(body))?.[0]}"`);
      priority = maxPriority(priority, STEP_WORDS.test(subject) ? 'high' : 'normal');
    } else if (STATUS_WORDS.test(subject) || (!noisy && STATUS_WORDS.test(body))) {
      reasons.push('news about an application');
      priority = maxPriority(priority, 'normal');
    } else if (INVITE_WORDS.test(subject) || (!noisy && INVITE_WORDS.test(body))) {
      reasons.push('invitation to apply');
      priority = maxPriority(priority, 'normal');
    }
    const matched = reasons.length > 0;
    if (!matched && noisy) return skip('noise (promotions, social, no-reply or bulk)');

    let verdict = matched ? 'important' : 'skip';
    let via = 'rules';
    let summary = null;
    let deadline = null;
    let action = null;
    let company = known.company;
    let role = known.role;
    let reason = matched ? reasons.join('; ') : 'no job rule matched';
    if (ai?.configured()) {
      try {
        const p = istParts(now());
        const out = await ai.json({
          purpose: 'mail',
          instructions: `The user is job hunting in India. Decide whether this email needs their attention soon. Important: recruiters, hiring managers, companies they applied to, interviews, assessments, offers, rejections, deadlines, and mail from a real person that asks them for something. Not important: newsletters, marketing, job-board digests and alerts, notifications, receipts, social updates. It is now ${p.year}-${String(p.month + 1).padStart(2, '0')}-${String(p.date).padStart(2, '0')} ${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')} India time.${matched ? ` Fixed rules already marked it important (${reasons.join('; ')}); give the summary, deadline and next step.` : ''}`,
          data: `From: ${msg.from ?? ''}\nTo: ${msg.to ?? ''}\nSubject: ${subject}\nGmail labels: ${labels.join(', ')}\n\n${body}`,
          schema: AI_SCHEMA,
          maxTokens: 1500,
        });
        via = matched ? 'rules+ai' : 'ai';
        if (!matched) {
          verdict = out.important ? 'important' : 'skip';
          reason = `AI: ${short(out.reason, 150)}`;
          priority = PRIORITY_ORDER.includes(out.priority) ? out.priority : 'normal';
        } else if (PRIORITY_ORDER.includes(out.priority)) priority = maxPriority(priority, out.priority);
        summary = short(out.summary, 200) || null;
        deadline = istDeadline(out.deadline) ? String(out.deadline).trim() : null;
        action = short(out.action, 100) || null;
        company = company ?? (short(out.company, 80) || null);
        role = role ?? (short(out.role, 80) || null);
      } catch (err) {
        if (!(err instanceof AiUnavailable)) throw err;
        if (!matched) reason = `no job rule matched; ${err.message}`;
      }
    }
    if (verdict !== 'important') return { ...base, verdict, reason, via, priority: null, links: [] };
    if (!summary) summary = short(msg.snippet ? decodeEntities(msg.snippet) : body, 180) || null;
    // A deadline or interview within a day makes it critical (nags through quiet hours).
    const dl = istDeadline(deadline);
    if (dl && dl.getTime() - now().getTime() < DAY && dl > now()) priority = 'critical';
    if (priority === 'low' && matched) priority = 'normal';
    const context = [company, role, known.appliedAt ? `applied ${ago(known.appliedAt, now())}` : null].filter(Boolean).join(' · ') || null;
    const links = [{ url: gmailLink(account, m.id), label: 'Open in Gmail' }];
    if (known.jobLink) {
      try {
        links.push(cleanLinks([{ url: known.jobLink, label: 'Job post' }])[0]);
      } catch {}
    }
    links.push(...mailLinks(msg, 5 - links.length));
    return { ...base, verdict, priority, reason, summary, deadline, action, company, role, context, links, via };
  }

  /** Make (once) the reminder for an important triage row. */
  function alert(t) {
    const ref = `${t.account}:${t.messageId}`;
    let r = secrets.reminders.bySource('mail', ref);
    if (!r) {
      const at = now().getTime();
      while (recent.length && recent[0] < at - HOUR) recent.shift();
      const flood = recent.length >= ALERTS_PER_HOUR;
      recent.push(at);
      if (flood) log(`mail alerts: more than ${ALERTS_PER_HOUR} in an hour; ${ref} goes to the digest only`);
      r = reminders().create({ text: alertText(t), dueAt: now(), priority: t.priority ?? 'normal', ...(flood ? { nagMinutes: null } : {}), links: t.links, source: 'mail', sourceRef: ref });
    }
    secrets.mailTriage.setReminder(t.account, t.messageId, r.id);
    return r;
  }

  /** The internal caller that may only make drafts, for one account. */
  const draftPrincipal = (account) => ({ kind: 'internal', keyId: null, name: 'discord', scopes: ['mail:draft'], accounts: [account], sendDailyCap: 0, recipientRules: { allow: [], block: [] } });

  function triageOf(reminderId) {
    const t = secrets.mailTriage.byReminder(String(reminderId ?? ''));
    if (!t) throw new HttpError(404, 'this reminder is not from a mail');
    return t;
  }

  return {
    /** watch.mjs consumer: decide each new INBOX message once; alert the important ones. */
    async onNewMail(account, added) {
      if (!enabled()) return;
      for (const m of added) {
        const labels = m.labelIds ?? [];
        if (!labels.includes('INBOX') || SKIP_LABELS.some((l) => labels.includes(l))) continue;
        let t = secrets.mailTriage.get(account, m.id);
        if (!t) {
          const row = await decide(account, m); // Gmail errors throw: the queue retries this message
          secrets.mailTriage.add(row);
          t = secrets.mailTriage.get(account, m.id);
          log(`mail alerts: ${account} ${m.id}: ${row.verdict} (${row.reason})`);
        }
        if (t.verdict === 'important' && !t.reminderId) alert(t);
      }
    },

    /**
     * Draft reply: a Gmail draft in the thread (AI writes it when set up, else
     * it is empty for you to write). Never sent: the caller has only mail:draft.
     */
    async draftReply(reminderId) {
      const t = triageOf(reminderId);
      let text = '';
      if (ai?.configured()) {
        try {
          const msg = await gmail.getMessage(t.account, t.messageId);
          const out = await ai.json({
            purpose: 'draft',
            instructions:
              'Write a short reply to this email for the user to check, edit and send themselves. Plain text like a person typing in Gmail: a greeting, one to three short paragraphs separated by a blank line, no markdown, no em or en dashes, no subject line. Do not invent facts the user has not given (availability, numbers, dates, names); write a short placeholder like [your availability] instead. End with "Thanks," and no name.',
            data: `From: ${msg.from ?? ''}\nSubject: ${msg.subject ?? ''}\n\n${cleanMailText(msg.text)}`,
            schema: DRAFT_SCHEMA,
            maxTokens: 2000,
          });
          text = String(out.reply ?? '').trim();
        } catch (err) {
          if (!(err instanceof AiUnavailable)) throw err;
          log(`mail alerts: draft without AI: ${err.message}`);
        }
      }
      const d = await mail.reply(draftPrincipal(t.account), 'discord', { account: t.account, messageId: t.messageId, text, send: false });
      return {
        draftId: d.draftId,
        aiWritten: Boolean(text),
        link: d.messageId ? `https://mail.google.com/mail/u/${encodeURIComponent(t.account)}/#drafts?compose=${encodeURIComponent(d.messageId)}` : `https://mail.google.com/mail/u/${encodeURIComponent(t.account)}/#drafts`,
      };
    },

    /** Who sent the mail behind this reminder. */
    senderOf: (reminderId) => triageOf(reminderId).fromAddr,

    /** Mute the sender of this reminder's mail and dismiss the alert. */
    mute(reminderId, { via = 'discord' } = {}) {
      const t = triageOf(reminderId);
      if (!t.fromAddr) throw new HttpError(400, 'no sender address on this mail');
      secrets.mailMutes.add(t.fromAddr);
      secrets.audit.add({ via, action: 'mail_mute', target: t.fromAddr, ok: true });
      reminders().act(reminderId, 'cancel', { via });
      return t.fromAddr;
    },

    /** Recent decisions (newest first), for the CLI and tests. */
    list: (f) => secrets.mailTriage.list(f),
  };
}
