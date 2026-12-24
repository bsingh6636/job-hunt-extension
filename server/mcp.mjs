import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import * as z from 'zod';
import { hasScope } from './auth.mjs';
import { HttpError, send } from './http.mjs';

/**
 * MCP endpoint at /mcp (Streamable HTTP, stateless: a fresh server per
 * request, so nothing is kept between calls). The caller's API key decides
 * which tools it even sees: a key without mail:send gets no send tools.
 * Every tool goes through mail.mjs, so caps, recipient rules and the audit
 * log apply exactly as they do for REST.
 *
 * Claude Code:  claude mcp add --transport http jobhunt-mail http://127.0.0.1:4777/mcp --header "Authorization: Bearer jh_..."
 */

const account = z.string().optional().describe('Gmail address to use. Optional when the key can use only one connected account.');
const addresses = z.union([z.string(), z.array(z.string())]).optional().describe('"a@x.com, Name <b@y.com>" or an array of those');
const attachments = z
  .array(z.string())
  .optional()
  .describe('attachment ids (att_..., from list_attachments or `npm run attach -- <file>` on the laptop, which prints the id and uploads only if the server lacks that file) or file names inside the server\'s attachments folder');

const log = z
  .object({
    event: z.string().optional().describe('application | follow_up | reply | interview | rejection | note ...; default: mail (new) or reply'),
    company: z.string().optional(),
    role: z.string().optional(),
    note: z.string().optional(),
  })
  .passthrough()
  .optional()
  .describe('job-search log details for this mail (lead ids, source post, link ... allowed too). Every sent mail is logged on the server automatically, with recipients, subject, ids and attachments; this adds company/role/event in the same call. Never log it again separately. Replies and follow-ups inherit company and role from the thread.');

/**
 * Sent to every MCP client when it connects (the `instructions` of initialize), so any agent
 * (Claude Code, Codex, ...) learns the rules without reading this repo. Keep it short.
 */
export const INSTRUCTIONS = `Job-hunt mail server: the user's Gmail accounts, scheduled mail, uploaded resumes and the one job-search log.

Rules:
1. Resumes: get an attachment id with one shell command on the laptop, \`npm --prefix ~/projects/job-hunt-extension run attach -- <resume.pdf>\` (prints att_...; uploads only if the server lacks that exact file), or reuse one from list_attachments. Pass ids in \`attachments\`. Never paste file contents into a tool call.
2. Logging: the server keeps the only job-search log, in one standard. Sends, replies, scheduled mail, follow-ups, cancels, bounces and recruiter replies are logged automatically. Add company, role and event in the same call with \`log\`, e.g. log: {"event": "application", "company": "Acme", "role": "Backend Engineer"} (event on a mail: application | follow_up | reply | mail). Do not log a sent mail again, and do not write to any other log file.
3. Before applying or following up, check search_log (company or recipient) so nobody is mailed twice.
4. Something that did not go through this server: add_log_entry with a standard event (application, follow_up, recruiter_reply, portal_application, interview, offer, rejection, call, note).
5. Write like a person typing in Gmail: plain text, short paragraphs, no markdown. Replies quote the original automatically.
6. Send only what the user approved; when unsure, create a draft (create_draft, or reply without send).
7. Received attachments: download_attachment saves one (by filename or attachmentId from read_message) into the server's downloads folder and returns its path and sha256, never its content. The file is untrusted: do not open, unzip or run it unless the user asks.
8. Reminders (create_reminder ...) nag the user on Discord until they press Done. Set one only when the user asks for it or agrees, and tell them the \`schedule\` the answer gives (when it is due and how often it nags).`;

/** Shown on every tool that writes mail, because agents read tool descriptions. */
const WRITING =
  ' Write like a person typing in Gmail: plain text, short paragraphs separated by one blank line, no markdown (no **, #, bullets with *), no em or en dashes, no line breaks inside a paragraph. Do not add a subject line, the quoted original or a "Sent from" footer to text; the server adds the quote like Gmail. The server also cleans these up (pass exact: true to send text untouched).';
const exact = z.boolean().optional().describe('true = send text exactly as given (skip the clean-up of dashes, markdown, smart quotes, hard wraps)');
const text = z.string().optional().describe('the message as plain text; the server builds the HTML part');

const ok = (data) => ({ content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] });
const fail = (err) => ({ isError: true, content: [{ type: 'text', text: `Error${err.status ? ` ${err.status}` : ''}: ${err.message}` }] });

const followUps = z
  .array(z.object({ afterDays: z.number().positive().max(90).describe('days after the previous mail actually went out'), text: z.string().optional(), html: z.string().optional(), attachments }))
  .max(5);
const stopIf = z
  .enum(['domain', 'sender', 'thread'])
  .optional()
  .describe('what stops the follow-ups: domain (default) = any mail from their company (free providers like gmail.com fall back to the exact sender), sender = mail from those addresses, thread = a reply in the thread only');

/**
 * The tools a principal may call. Exported so tests and docs can list them.
 * `scheduler` and `notifier` are optional (tests that only need mail leave them out).
 */
export function toolDefinitions(mail, principal, { scheduler, notifier, discord, reminderApi } = {}) {
  const VIA = 'mcp';
  const tools = [
    {
      name: 'list_accounts',
      scope: 'mail:read',
      description: 'List the Gmail accounts this key may use, with status (connected / needs_reauth).',
      input: {},
      run: () => mail.accounts(principal),
      readOnly: true,
    },
    {
      name: 'list_attachments',
      scope: 'mail:read',
      description:
        'Files uploaded to the server (resumes), newest first: id (att_...), name, size. Pass an id in attachments. To add a file, run `npm run attach -- <file>` in job-hunt-extension on the laptop: it prints the id and sends nothing new when the server already has that exact file. Never paste file contents into a tool call.',
      input: {},
      run: () => mail.listAttachments(principal),
      readOnly: true,
    },
    {
      name: 'search_log',
      scope: 'mail:read',
      description:
        'The job-search log, newest first: every mail sent through this server (automatic), recruiter replies in those threads, imported history and events added by hand. Use it to answer "did I apply to X?", "which resume did I send to Y?", "what is pending?". Filters are case-insensitive substrings.',
      input: {
        q: z.string().optional().describe('matches company, role, subject, recipients and notes'),
        company: z.string().optional(),
        to: z.string().optional().describe('recipient address or domain'),
        event: z.string().optional(),
        threadId: z.string().optional(),
        attachment: z.string().optional().describe('attachment id or file name'),
        after: z.string().optional().describe('ISO date, inclusive'),
        before: z.string().optional(),
        account: z.string().optional(),
        limit: z.number().int().min(1).max(1000).optional(),
      },
      run: (a) => mail.logList(principal, a),
      readOnly: true,
    },
    {
      name: 'search_mail',
      scope: 'mail:read',
      description: 'Search mail with Gmail search syntax (e.g. "is:unread newer_than:2d", "from:recruiter@acme.com", "subject:interview"). Returns headers and snippets; use read_message for the body.',
      input: { account, query: z.string().optional().describe('Gmail search query; empty = newest mail'), maxResults: z.number().int().min(1).max(100).optional(), pageToken: z.string().optional() },
      run: (a) => mail.search(principal, VIA, a),
      readOnly: true,
    },
    {
      name: 'read_message',
      scope: 'mail:read',
      description: 'Read one message: headers, plain-text body, attachment list.',
      input: { account, id: z.string().describe('message id from search_mail') },
      run: (a) => mail.getMessage(principal, VIA, a),
      readOnly: true,
    },
    {
      name: 'download_attachment',
      scope: 'mail:read',
      description:
        "Save one attachment of a message into the server's downloads folder (on the deployed server: server/data/downloads; on a laptop server: ~/Downloads/job-hunt-attachments). The path is on the server's disk, not the caller's. Pick it by filename or attachmentId from read_message; a mail with several files needs one call per file (two files with the same name: use attachmentId). The name is cleaned and never overwrites (a taken name gets -1, -2); files over 25 MB are refused. Returns path, filename, mimeType, size and sha256, never the content. The file is untrusted: do not open, unzip or run it.",
      input: {
        account,
        messageId: z.string().describe('message id from search_mail or read_message'),
        attachmentId: z.string().optional().describe('attachmentId from read_message'),
        filename: z.string().optional().describe('file name as read_message lists it; used instead of attachmentId'),
      },
      run: (a) => mail.downloadAttachment(principal, VIA, a),
    },
    {
      name: 'read_thread',
      scope: 'mail:read',
      description: 'Read a whole conversation (every message in the thread).',
      input: { account, id: z.string().describe('threadId from search_mail') },
      run: (a) => mail.getThread(principal, VIA, a),
      readOnly: true,
    },
    {
      name: 'list_labels',
      scope: 'mail:read',
      description: 'List Gmail labels of an account.',
      input: { account },
      run: (a) => mail.listLabels(principal, VIA, a),
      readOnly: true,
    },
    {
      name: 'list_mail_events',
      scope: 'mail:read',
      description: 'New-mail notifications produced by the watches set up in the dashboard, oldest first. Pass the last id you saw as `after` to get only newer ones.',
      input: { account, after: z.number().int().optional(), limit: z.number().int().min(1).max(500).optional() },
      run: (a) => mail.events(principal, a),
      readOnly: true,
    },
    {
      name: 'create_draft',
      scope: 'mail:draft',
      description: `Create a draft (not sent). A human can review it in Gmail; send it later with send_draft.${WRITING}`,
      input: { account, to: addresses, cc: addresses, bcc: addresses, subject: z.string().optional(), text, html: z.string().optional(), attachments, exact },
      run: (a) => mail.createDraft(principal, VIA, a),
    },
    {
      name: 'reply',
      scope: 'mail:draft',
      description: `Reply in the same thread to a message, like pressing Reply in Gmail: "Re:" subject, threading headers, and the original quoted under your text. By default creates a draft reply; send=true sends it now (needs mail:send, counts toward the daily cap).${WRITING}`,
      input: {
        account,
        messageId: z.string().describe('the message being answered'),
        text,
        html: z.string().optional(),
        quote: z.boolean().optional().describe('false = do not quote the original under the reply (default true, like Gmail)'),
        exact,
        replyAll: z.boolean().optional(),
        cc: addresses,
        send: z.boolean().optional().describe('true = send now; false/omitted = draft'),
        attachments,
        log,
      },
      run: (a) => mail.reply(principal, VIA, a),
    },
    {
      name: 'add_log_entry',
      scope: 'mail:draft',
      description:
        'Add an event to the job-search log that did not go through this server: a mail sent from Gmail by hand, a call, an interview, a rejection, a portal application. Mail sent through the server is already logged; do not add it again.',
      input: {
        event: z.string().describe('application | interview | rejection | offer | call | note | ...'),
        at: z.string().optional().describe('ISO time; default now'),
        company: z.string().optional(),
        role: z.string().optional(),
        account: z.string().optional(),
        to: addresses,
        subject: z.string().optional(),
        messageId: z.string().optional(),
        threadId: z.string().optional(),
        note: z.string().optional(),
      },
      run: (a) => mail.logAdd(principal, VIA, a),
    },
    {
      name: 'send_mail',
      scope: 'mail:send',
      description: `Send a new email now. Counts toward the key's daily cap; recipient allow/block rules apply.${WRITING}`,
      input: { account, to: addresses, cc: addresses, bcc: addresses, subject: z.string(), text, html: z.string().optional(), attachments, exact, log },
      run: (a) => mail.send(principal, VIA, a),
    },
    {
      name: 'send_draft',
      scope: 'mail:send',
      description: 'Send an existing draft.',
      input: { account, draftId: z.string(), log },
      run: (a) => mail.sendDraft(principal, VIA, a),
    },
    {
      name: 'modify_messages',
      scope: 'mail:organize',
      description: 'Mark read/unread, archive, star, or add/remove labels (created when missing) on messages.',
      input: {
        account,
        ids: z.array(z.string()).min(1),
        addLabels: z.array(z.string()).optional(),
        removeLabels: z.array(z.string()).optional(),
        markRead: z.boolean().optional(),
        markUnread: z.boolean().optional(),
        archive: z.boolean().optional(),
        star: z.boolean().optional(),
        unstar: z.boolean().optional(),
      },
      run: (a) => mail.modify(principal, VIA, a),
    },
    {
      name: 'trash_message',
      scope: 'mail:organize',
      description: 'Move a message to Trash (recoverable for 30 days).',
      input: { account, id: z.string() },
      run: (a) => mail.trash(principal, VIA, a),
      destructive: true,
    },
  ];
  if (scheduler) {
    tools.push(
      {
        name: 'schedule_mail',
        scope: 'mail:send',
        description:
          `Schedule a mail (or a reply with replyToMessageId) to be sent at sendAt by the server, with optional follow-ups that are sent only if nobody answers. Follow-ups go in the same thread with the earlier mail quoted, like a manual Gmail reply. Checks (cap, recipient rules, pause) run again at send time. Returns the sequence (seq_ id); get_scheduled shows the exact text that will go out.${WRITING}`,
        input: {
          account,
          to: addresses,
          cc: addresses,
          bcc: addresses,
          subject: z.string().optional().describe('required for a new mail; a reply uses "Re: <original subject>"'),
          text,
          html: z.string().optional(),
          attachments,
          exact,
          sendAt: z.string().optional().describe('ISO date-time, e.g. 2026-12-01T10:00:00+05:30; empty = now'),
          replyToMessageId: z.string().optional().describe('schedule a reply to this message instead of a new mail'),
          replyAll: z.boolean().optional(),
          followUps,
          stopIf,
          allowDuplicate: z.boolean().optional().describe('allow a second open schedule to the same people with the same subject'),
          log,
        },
        run: (a) => scheduler.create(principal, VIA, a),
      },
      {
        name: 'schedule_followup',
        scope: 'mail:send',
        description: `Follow up a mail already sent (find it with search_mail "in:sent ..."): send each follow-up afterDays later in the same thread unless they answer first.${WRITING}`,
        input: { account, messageId: z.string().describe('id of the sent mail'), followUps: followUps.min(1), stopIf, allowDuplicate: z.boolean().optional(), exact },
        run: (a) => scheduler.followUp(principal, VIA, a),
      },
      {
        name: 'list_scheduled',
        scope: 'mail:read',
        description: 'Scheduled mails and follow-ups, newest first. status: open (still to send) | sent | cancelled | failed | unknown, or a comma list. Each row has status, reason (replied, bounced, you-wrote, by-you, ...), dueAt, sentAt, attempts, lastError.',
        input: { account, status: z.string().optional(), sequenceId: z.string().optional(), limit: z.number().int().min(1).max(1000).optional() },
        run: (a) => scheduler.list(principal, a),
        readOnly: true,
      },
      {
        name: 'get_scheduled',
        scope: 'mail:read',
        description: 'One sequence (seq_ id, or the sm_ id of any of its mails) with each step, its text, and the full log of what happened.',
        input: { id: z.string() },
        run: (a) => scheduler.get(principal, a.id),
        readOnly: true,
      },
      {
        name: 'scheduled_history',
        scope: 'mail:read',
        description: 'Log of scheduled mail across sequences, newest first: created, sent, retry, failed, replied, bounced, you_wrote, auto_reply_ignored, cancelled, unknown. Pass after = the last log id seen to get only newer entries.',
        input: { account, after: z.number().int().optional(), event: z.string().optional(), limit: z.number().int().min(1).max(1000).optional() },
        run: (a) => scheduler.history(principal, a),
        readOnly: true,
      },
      {
        name: 'cancel_scheduled',
        scope: 'mail:send',
        description: 'Cancel a sequence (seq_ id or its first sm_ id), or one follow-up (its sm_ id) and the ones after it.',
        input: { id: z.string() },
        run: (a) => scheduler.cancel(principal, VIA, a.id),
        destructive: true,
      },
      {
        name: 'send_scheduled_now',
        scope: 'mail:send',
        description: 'Send a scheduled mail or follow-up now instead of at its time (follow-ups still check for a reply first). Also retries a row in status retry or unknown.',
        input: { id: z.string() },
        run: (a) => scheduler.sendNow(principal, VIA, a.id),
      },
    );
  }
  if (notifier) {
    tools.push({
      name: 'list_notifications',
      scope: 'mail:read',
      description: 'Notifications the server sent, newest first, by channel: sent (scheduled mail went out), replies (someone answered, follow-ups stopped), failures (retrying, failed, bounced), health (server problems; admin keys only). Each has delivery (Telegram ok / off / failed).',
      input: { channel: z.enum(['health', 'sent', 'replies', 'failures']).optional(), after: z.number().int().optional(), limit: z.number().int().min(1).max(1000).optional() },
      run: (a) => notifier.list({ ...a, accounts: principal.accounts, includeGlobal: hasScope(principal, 'admin') }),
      readOnly: true,
    });
  }
  if (discord) {
    tools.push(
      {
        name: 'send_discord_message',
        scope: 'discord:send',
        description:
          'Post a message to the owner\'s Discord channel (through the webhook saved on the server; you never see its URL). Plain text or Discord markdown, up to 8000 characters (split into messages of 2000). Mentions like @everyone do not ping anyone. username sets the display name (default: your API key name).',
        input: {
          content: z.string().min(1).max(8000).describe('the message text'),
          username: z.string().max(80).optional().describe('display name for this message; default is the API key name'),
          silent: z.boolean().optional().describe('true = deliver without a push notification'),
        },
        run: (a) => discord.sendAs(principal, VIA, a),
      },
      {
        name: 'discord_status',
        scope: 'discord:send',
        description: 'Whether Discord is set up on the server, the webhook name and channel id, when it last sent and the last error. Never the webhook URL.',
        input: {},
        run: () => discord.status(),
        readOnly: true,
      },
    );
  }
  if (reminderApi) {
    const id = z.string().describe('reminder id (rem_...) from list_reminders or create_reminder');
    const when = (what) => z.string().describe(`${what}: ISO time (2026-12-22T10:00:00+05:30; without an offset it is India time) or words like "tomorrow 10am", "in 2h", "fri 6pm"`);
    const fields = {
      priority: z.enum(['critical', 'high', 'normal', 'low']).optional().describe('default normal. Sets the default nag interval: critical 15m (also during quiet hours 23:00-08:00 IST), high 60m, normal 30m, low none'),
      nagMinutes: z.number().int().min(5).max(10080).nullable().optional().describe('minutes between nags once due; null = never nag, show it in digests only'),
      repeat: z
        .object({ unit: z.enum(['hour', 'day', 'weekday', 'week']), every: z.number().int().min(1).max(365).optional() })
        .nullable()
        .optional()
        .describe('the reminder itself comes back: Done moves it to the next time. null = once'),
      links: z
        .array(z.union([z.string(), z.object({ url: z.string(), label: z.string().optional() })]))
        .max(5)
        .optional()
        .describe('up to 5 http(s) links shown as buttons (job post, mail, form)'),
    };
    tools.push(
      {
        name: 'create_reminder',
        scope: 'reminders',
        description:
          'Set a reminder that nags the user on Discord (DM with Done / Snooze buttons) from dueAt until they act. Only when the user asks for one or agrees. Give the time in dueAt, or inside text like Discord\'s /remind ("call Rahul tomorrow 10am every 20m"). The answer has `schedule` (e.g. "due Wed 23 Dec 10:00 IST · nag every 30m"): tell the user that line. readBy says how the time was read (iso, rules or ai); a note means it was a guess, so check it with the user.',
        input: { text: z.string().max(500).describe('what to be reminded about; may include the time when dueAt is left out'), dueAt: when('when it is due').optional(), ...fields },
        run: (a) => reminderApi.create(principal, VIA, a),
      },
      {
        name: 'list_reminders',
        scope: 'reminders',
        description: 'Reminders by due time, soonest first. state: open (default: pending, nagging, snoozed, quiet), closed (done, seen, cancelled), all, or a comma list. Each has `schedule` and `due` in India time.',
        input: {
          state: z.string().optional(),
          q: z.string().optional().describe('words in the reminder text'),
          dueBefore: when('only reminders due before this').optional(),
          limit: z.number().int().min(1).max(500).optional(),
        },
        run: (a) => reminderApi.list(principal, a),
        readOnly: true,
      },
      {
        name: 'get_reminder',
        scope: 'reminders',
        description: 'One reminder with its state, next nag, nag count and last delivery error.',
        input: { id },
        run: (a) => reminderApi.get(principal, a.id),
        readOnly: true,
      },
      {
        name: 'update_reminder',
        scope: 'reminders',
        description: 'Change an open reminder: text, dueAt (starts it again from that time), priority, nagMinutes (null = stop nagging), repeat or links. Its Discord message is updated too.',
        input: { id, text: z.string().max(500).optional(), dueAt: when('new due time').optional(), ...fields },
        run: (a) => reminderApi.update(principal, VIA, a),
      },
      {
        name: 'snooze_reminder',
        scope: 'reminders',
        description: 'Quiet a reminder until a time (until) or for some minutes; it nags again after that.',
        input: { id, minutes: z.number().int().min(1).max(525600).optional(), until: when('nag again at').optional() },
        run: (a) => reminderApi.snooze(principal, VIA, a),
      },
      {
        name: 'complete_reminder',
        scope: 'reminders',
        description: 'Mark a reminder done (seen: true = seen but not done). A repeating one moves on to its next time. Only when the user says it is done.',
        input: { id, seen: z.boolean().optional() },
        run: (a) => reminderApi.complete(principal, VIA, a),
      },
      {
        name: 'cancel_reminder',
        scope: 'reminders',
        description: 'Cancel a reminder for good (a repeating one stops repeating).',
        input: { id },
        run: (a) => reminderApi.cancel(principal, VIA, a),
        destructive: true,
      },
    );
  }
  return tools.filter((t) => hasScope(principal, t.scope));
}

function buildServer(mail, principal, extras) {
  const server = new McpServer({ name: 'jobhunt-mail', version: '0.1.0' }, { instructions: INSTRUCTIONS });
  for (const t of toolDefinitions(mail, principal, extras)) {
    server.registerTool(
      t.name,
      { description: t.description, inputSchema: t.input, annotations: { readOnlyHint: Boolean(t.readOnly), destructiveHint: Boolean(t.destructive), openWorldHint: true } },
      async (args) => {
        try {
          return ok(await t.run(args ?? {}));
        } catch (err) {
          return fail(err);
        }
      },
    );
  }
  return server;
}

/**
 * Handle one HTTP request to /mcp for an authenticated principal.
 * @param {{ mail: any, scheduler?: any, notifier?: any, discord?: any, reminderApi?: any }} deps
 */
export function createMcpHandler({ mail, scheduler, notifier, discord, reminderApi }) {
  return async function handleMcp(req, res, principal, body) {
    if (req.method !== 'POST') throw new HttpError(405, 'this MCP endpoint is stateless: POST only');
    const server = buildServer(mail, principal, { scheduler, notifier, discord, reminderApi });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      transport.close().catch(() => {});
      server.close().catch(() => {});
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (err) {
      if (!res.headersSent) send(res, 500, { jsonrpc: '2.0', error: { code: -32603, message: err.message }, id: null });
    }
  };
}
