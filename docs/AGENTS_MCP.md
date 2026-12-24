# Mail for agents, workflows and scripts

How AI agents (Claude Code, other MCP clients), workflow tools (n8n, Zapier, Make) and your own scripts use the connected Gmail accounts. For setup, see [GMAIL_SETUP.md](GMAIL_SETUP.md).

Every call needs an API key from the dashboard (**API keys**), sent as `Authorization: Bearer jh_...`. A key works only within its scopes and accounts. Sends also check the key's daily cap, its recipient rules and the global pause switch. Every call is written to the audit log.

`account` is the Gmail address to act on. You can leave it out when the key can use exactly one connected account.

## MCP (Claude Code and other agents)

Endpoint: `POST http://127.0.0.1:4777/mcp` (Streamable HTTP, stateless).

```bash
claude mcp add --transport http jobhunt-mail http://127.0.0.1:4777/mcp --header "Authorization: Bearer jh_YOUR_KEY"
```

The agent sees only the tools its key allows:

| Tool | Scope | Purpose |
| --- | --- | --- |
| `list_accounts` | mail:read | Accounts this key may use, with status |
| (on connect) | | The server's MCP `instructions` give every agent the rules: attach by id via `npm run attach`, log with `log` in the same call, check `search_log` before mailing, `add_log_entry` for anything outside the server, plain text, draft when unsure, reminders only when the user asks or agrees |
| `list_attachments` | mail:read | Uploaded files (resumes): id `att_...`, name, size, pages, details (label, library path, category, skills, tags, note), how often sent and to whom last |
| `search_log` | mail:read | The job-search log (see below): did I apply to X, which resume went to Y |
| `add_log_entry` | mail:draft | Log an event that did not go through the server (manual Gmail send, call, interview, rejection) |
| `search_mail` | mail:read | Gmail search syntax; headers and snippets |
| `read_message` | mail:read | Headers, plain-text body, attachment list |
| `download_attachment` | mail:read | Save one attachment (by `filename` or `attachmentId` from `read_message`; one call per file) into the server's downloads folder; returns `path`, `filename`, `mimeType`, `size`, `sha256`, never the content. 25 MB max, never overwrites; the file is untrusted |
| `read_thread` | mail:read | The whole conversation |
| `list_labels` | mail:read | |
| `list_mail_events` | mail:read | New-mail notifications (pass `after` = last id seen) |
| `create_draft` | mail:draft | New draft |
| `reply` | mail:draft (+ mail:send when `send: true`) | Reply in the thread like Gmail's Reply (original quoted); draft by default |
| `send_mail` | mail:send | Send now |
| `send_draft` | mail:send | Send an existing draft |
| `modify_messages` | mail:organize | markRead, markUnread, archive, star, unstar, addLabels (created if missing), removeLabels |
| `trash_message` | mail:organize | To Trash (recoverable for 30 days) |
| `schedule_mail` | mail:send | Send later, with follow-ups that stop when they answer |
| `schedule_followup` | mail:send | Follow-ups for a mail you already sent (find it with `search_mail` "in:sent ...") |
| `list_scheduled` | mail:read | Scheduled rows; `status: open` = still to send |
| `get_scheduled` | mail:read | One sequence with its text and full log |
| `scheduled_history` | mail:read | The log across sequences (pass `after` = last id seen) |
| `cancel_scheduled` | mail:send | Cancel a sequence, or one follow-up and the later ones |
| `send_scheduled_now` | mail:send | Send now (follow-ups still check for a reply first) |
| `list_notifications` | mail:read | What the server told you, by channel |
| `send_discord_message` | discord:send | Post to your Discord channel (`content`, optional `username`, `silent`); see [Discord](#discord) |
| `discord_status` | discord:send | Set up or not, webhook name, last error (never the URL) |
| `create_reminder` | reminders | A reminder that nags on Discord until done; time in `dueAt` or inside `text`; see [Reminders](#reminders) |
| `list_reminders` | reminders | Open (default), closed, all or chosen states; `q`, `dueBefore`, `limit` |
| `get_reminder` | reminders | One reminder with state, next nag, nag count, last error |
| `update_reminder` | reminders | Text, due time, priority, interval (`null` = stop nagging), repeat, links |
| `snooze_reminder` | reminders | Quiet until `until` or for `minutes` |
| `complete_reminder` | reminders | Done (`seen: true` = seen); a repeating one moves to its next time |
| `cancel_reminder` | reminders | Cancel for good |

Example prompts:

- "Email hr@acme.com about the Node.js role tomorrow at 10:00 IST, follow up after 5 days and again after 7 if they do not answer."
- "Find my sent mail to talent@globex.com from last week and follow up in 3 days."
- "What happened with my scheduled mails since yesterday?" (the agent calls `scheduled_history` / `list_notifications`)
- "Check jobhunt-mail for unread recruiter mail from the last 2 days across all my accounts, summarise each, and draft polite replies to interview requests."

## How mail is written

Mail must read as if you typed it in Gmail. The server enforces this for every send, reply, draft and scheduled mail (`server/gmail/humanize.mjs`):

- em and en dashes become commas (ranges become `2-5`); `--` used as a dash too
- markdown is removed: `**bold**`, `*italic*`, `` `code` ``, `# headings`; `*` and `•` bullets become `- `; `[text](url)` becomes `text (url)`
- curly quotes become straight, `…` becomes `...`, non-breaking and zero-width spaces are removed (they break copy and paste)
- a literal `\n` becomes a line break; paragraphs hard-wrapped at a fixed width are joined back into one line
- each mail gets a plain-text part and a Gmail-like HTML part
- a reply quotes the original under your text, exactly like Gmail: `On Thu, Nov 27, 2026 at 10:15 AM Priya <priya@acme.com> wrote:` and the quoted lines (`quote: false` to leave it out). The server adds this once, from the original's own HTML (sanitized), so earlier replies stay nested quote bars as in Gmail; never paste the earlier mail into `text` yourself. Old mail whose quote is flat `>` lines is rebuilt as nested quote bars too
- mail goes out from `Your Name <you@gmail.com>` (the Gmail send-as name, else the name on mail you sent from Gmail), not a bare address

`exact: true` sends the text untouched. Agents should still write plainly (short paragraphs, one blank line between them, no subject line or quoted original in `text`); the MCP tool descriptions say so.

## Scheduled mail and follow-ups

```json
POST /api/mail/scheduled
{ "account": "you@gmail.com", "to": "Priya <priya@acme.com>", "subject": "Application: Backend Engineer",
  "text": "Hi Priya,\n\n...", "sendAt": "2026-12-01T10:00:00+05:30",
  "followUps": [ { "afterDays": 5, "text": "Hi Priya,\n\nJust following up on my note below..." },
                 { "afterDays": 7, "text": "..." } ],
  "stopIf": "domain" }
```

- `sendAt`: ISO time; empty = now. At most a year ahead. `replyToMessageId` (+ `replyAll`) schedules a reply instead of a new mail.
- `followUps`: up to 5. Follow-up n is due `afterDays` after step n-1 **actually** went out, is sent as a reply in the same thread with the earlier mail quoted, and only if nobody answered.
- `stopIf`: what stops the follow-ups. `domain` (default): any mail from their company (`@acme.com` and subdomains); for free providers (gmail.com, outlook.com, yahoo, ...) only the exact address. `sender`: mail from the addresses you wrote to. `thread`: a reply in the thread only. Out-of-office replies never stop them; a bounce or you writing in the thread yourself always does.
- A second open schedule to the same people with the same subject is refused (409) unless `allowDuplicate: true`.
- Follow up a mail you sent yourself: `POST /api/mail/scheduled/followup {account, messageId, followUps, stopIf}` (the message must carry the SENT label).
- Scheduling needs `mail:send`. At send time the mail goes out **as that key**: scope, accounts, daily cap, recipient rules and the pause switch are checked again; a revoked key cancels its mails.
- Settings: **Send follow-ups only Monday to Friday in working hours** (default on, 10-18 server time) moves a follow-up that falls outside them to the next working hour plus a few random minutes.

| Method and path | Scope | |
| --- | --- | --- |
| `POST /api/mail/scheduled` | mail:send | body above; returns the sequence (`seq_...`, steps `sm_...`) |
| `POST /api/mail/scheduled/followup` | mail:send | `{account, messageId, followUps, stopIf}` |
| `GET /api/mail/scheduled` | mail:read | `?status=open|sent|cancelled|failed|unknown` (or a comma list) `&account&sequenceId&limit` |
| `GET /api/mail/scheduled/log` | mail:read | `?after=<log id>&account&event&limit`, newest first |
| `GET /api/mail/scheduled/:id` | mail:read | a sequence (`seq_` or any `sm_` id) with text and log |
| `POST /api/mail/scheduled/:id/cancel` | mail:send | sequence, or a follow-up and the later ones |
| `POST /api/mail/scheduled/:id/send-now` | mail:send | also retries `retry` / `unknown` rows |
| `GET /api/mail/notifications` | mail:read | `?channel=sent|replies|failures|health&after&before&limit`; `health` rows need an admin key |

Row status: `waiting` (until the step before is sent) → `scheduled` → `sending` → `sent`; or `retry`, `cancelled` (`reason`: `replied`, `bounced`, `you-wrote`, `by-you`, `key-revoked`, `previous-failed`), `failed`, `unknown`.

Failure handling: Gmail or network errors, an account that needs reconnecting (409), the daily cap or a Gmail rate limit (429) and the pause switch are retried after 1, 5, 15, 60, 180, 360, 720 and 1440 minutes; the `failures` channel is told on the first retry and when it gives up. Anything else (a blocked recipient, a bad address) fails at once and cancels the later follow-ups. If the reply check itself fails, the follow-up is not sent and is retried. A mail the server was sending when it stopped becomes `unknown`: check Gmail > Sent, then `send-now` or `cancel`. A mail due while the server was off is sent when it starts again.

Log events (`scheduled_log`): `created`, `scheduled` (a follow-up got its time), `sent`, `retry`, `failed`, `cancelled`, `replied`, `bounced`, `you_wrote`, `auto_reply_ignored`, `unknown`, `send_now`.

### Query it directly

Everything is in `~/.config/jobhunt/secrets.sqlite` (bodies are encrypted; the rest is plain):

```bash
DB=~/.config/jobhunt/secrets.sqlite
sqlite3 -header -column $DB "SELECT step, status, reason, recipients, subject, due_at, sent_at, attempts, last_error FROM scheduled_mail ORDER BY created_at DESC LIMIT 20"
sqlite3 -header -column $DB "SELECT at, event, account, detail FROM scheduled_log ORDER BY id DESC LIMIT 30"
sqlite3 -header -column $DB "SELECT at, channel, text, delivery FROM notifications WHERE channel = 'replies' ORDER BY id DESC LIMIT 20"
sqlite3 -header -column $DB "SELECT at, key_name, via, action, target, ok, error FROM audit WHERE via = 'scheduler' ORDER BY id DESC LIMIT 20"
```

## REST

| Method and path | Body / query | Scope |
| --- | --- | --- |
| `GET /api/mail/accounts` | | mail:read (any key) |
| `GET /api/mail/messages` | `?account&q&max&pageToken&labelIds` | mail:read |
| `GET /api/mail/messages/:id` | `?account` | mail:read |
| `GET /api/mail/threads/:id` | `?account` | mail:read |
| `GET /api/mail/labels` | `?account` | mail:read |
| `POST /api/mail/drafts` | `{account,to,cc,bcc,subject,text,html,attachments,threadId}` | mail:draft |
| `POST /api/mail/drafts/:id/send` | `{account}` | mail:send |
| `POST /api/mail/send` | same as drafts | mail:send |
| `POST /api/mail/messages/:id/reply` | `{account,text,html,replyAll,cc,send,attachments,quote,exact}` | mail:draft, or mail:send when `send` |
| `POST /api/mail/modify` | `{account,ids,addLabels,removeLabels,markRead,markUnread,archive,star,unstar}` | mail:organize |
| `POST /api/mail/messages/:id/trash` | `{account}` | mail:organize |
| `GET /api/mail/events` | `?after&limit&account` | mail:read |
| `GET /api/mail/events/stream` | `?after` (or `Last-Event-ID`) | mail:read |

`to`, `cc` and `bcc` take `"a@x.com, Name <b@y.com>"` or an array of addresses. `attachments` are uploaded attachment ids (`["att_3f9c0a1b2c3d4e5f"]`) or file names inside `JOBHUNT_ATTACHMENTS_DIR` (`["resume.pdf"]`). Attachments are off when that variable is unset.

### Attaching a resume

On the laptop, one shell call per file (bytes go from disk to the server, never through the agent's context):

```bash
npm --prefix ~/projects/job-hunt-extension run attach -- ~/Downloads/resume/01_Active_Resumes/<file>.pdf [--label "MERN full stack"] [--role X] [--tags a,b] [--note X] [--link URL]
# att_3f9c0a1b2c3d4e5f  <file>.pdf  new  (1 pages, 60 KB)          (or: already on server)
```

Then pass the id in `attachments` of `send_mail`, `reply`, `create_draft` or `schedule_mail` (follow-ups too). The id is the first 16 hex digits of SHA-256(file name, NUL, bytes): the same file under the same name always has the same id, and a renamed copy is a different attachment (the name is what the recruiter sees). The server stores each once: uploading one it already has writes no file and answers `existed: true`, merging any new details, so there is no separate check call; just upload.

Details, for choosing a resume: the server reads the PDF's page count and title and keeps `sha256`, `size`, `uploadedBy`; the CLI adds the flags above and, for a file inside the resume library, its library path (`source`), `category` and `skills` from `00_Master_Index/resume_graph.json`. `list_attachments` also shows `usage` (`timesSent`, `lastSentAt`, `lastCompany`, `lastTo`) from the log.

| Method and path | Scope | |
| --- | --- | --- |
| `POST /api/mail/attachments?name=<file name>&details=<json>` | mail:draft | body = raw file bytes (pdf, doc, docx, txt, md, png, jpg; at most 20 MB; a `.pdf` must start with `%PDF-`). `details`: `{label, note, source, category, role, link, tags[], skills[]}`. 201 `{id, name, sha256, size, pages?, title?, details, existed: false, ...}`, or 200 with `existed: true` |
| `GET /api/mail/attachments` | mail:read | every uploaded file, newest first, with `usage` |

The CLI reads the server from `JOBHUNT_URL` (default `https://jobhunt.brijeshhq.com`) and the key from `JOBHUNT_KEY`, else the file `JOBHUNT_KEY_FILE`, else `~/.config/jobhunt/claude-code.key`. Scheduling a mail with an unknown id, or while attachments are off, fails at once (400/404) instead of when the mail is due. Files live in `<JOBHUNT_ATTACHMENTS_DIR>/by-id/<id>/<name>` with `.meta.json` next to it; on the temp box that is `/srv/app/server/data/attachments`, inside the persisted data volume.

## The job-search log (one place, one standard)

The server keeps the only log (table `app_log` in `secrets.sqlite`, in every backup). Every row uses this standard (`LOG_EVENTS` / `LOG_STATUSES` in `server/applog.mjs`); a non-standard `event` or `status` is refused (400), and an import maps older spellings onto it (`follow-up` -> `follow_up`, `gmail_sent_verified` -> `sent`, ...; anything unknown becomes `note` with `extra.kind`).

| event | written by | default status | meaning |
| --- | --- | --- | --- |
| `application` | server on send (agent sets it with `log`), by hand, import | sent | first mail (or form) for a role |
| `follow_up` | server (scheduled follow-ups automatically), agent `log`, by hand | sent | follow-up mail |
| `reply` | server (any reply sent through it) | sent | our reply in a thread |
| `mail` | server | sent | other mail sent through the server |
| `recruiter_reply` | server (watcher, new mail in a logged thread), by hand | received | they answered |
| `scheduled` | server, when a mail or follow-up is queued and when the next follow-up gets its time | scheduled | `extra.sendAt`, `extra.sequenceId`, `extra.step` |
| `cancelled` | server: you cancelled, they replied, you wrote yourself, key revoked | cancelled | `extra.reason`, `extra.stopped` |
| `delivery_failure` | server: bounce or final send failure | failed | `extra.error` / `extra.from` |
| `portal_application` | extension (an application saved as applied), by hand | done | applied on a job site |
| `interview`, `offer`, `rejection` | extension (status change), by hand | done | |
| `call` | by hand | done | |
| `note` | by hand, import | done | anything else, `extra.kind` says what |

Statuses: `sent | received | scheduled | cancelled | failed | done`. Fixed fields: `at, event, status, company, role, account, recipients[], subject, messageId, threadId, attachments[{id?, name, size?, sha256?}], origin (server | manual | import), keyName, via, extra{...}`. Free-form details (note, leadId, sourcePost, link, jobUrl) go in `extra`.

- **Every mail sent through the server is logged automatically**: send, reply, sent draft, scheduled mail and each follow-up, with account, recipients, subject, message and thread ids and attachments (id, name, size, sha256). Never log a sent mail again.
- On a send, `log.event` may only be `application`, `follow_up`, `reply` or `mail`; other events go through `add_log_entry`.
- Add company, role and event **in the same call** with `log`: `"log": {"event": "application", "company": "Acme", "role": "Backend Engineer", "note": "...", "leadId": "..."}` on `send_mail`, `reply`, `send_draft`, `schedule_mail` (its follow-ups are logged as `follow_up` with the same company and role). Without `log`, a new mail is logged as `mail` and a reply as `reply`; replies and follow-ups take company and role from the thread.
- Mail that arrives in a logged thread is logged as `recruiter_reply` by the watcher.
- Scheduling is logged too: `scheduled` when queued (and when each follow-up gets its time), `cancelled` when stopped (with the reason), `delivery_failure` on a bounce or final failure. Company and role come from `log` on `schedule_mail`.
- The extension's applications (Applications collection) are logged when saved as applied (`portal_application`) and on each status change (`interview`, `offer`, `rejection`).
- Anything else (a mail sent from Gmail by hand, a call, an interview, a rejection, a portal application): `add_log_entry` / `POST /api/mail/log`.
- Older logs: `npm run log -- import <file.jsonl>` (one JSON object per line, the resume library's `Job_Application_Email_Log.jsonl` format). Safe to run again: rows with the same account + message id + event, or identical rows, are skipped.
- Terminal: `npm run log -- search [text] [--company X] [--to X] [--event X] [--limit N]`.

| Method and path | Scope | |
| --- | --- | --- |
| `GET /api/mail/log` | mail:read | `?q&company&to&event&threadId&attachment&after&before&account&limit` (text filters are case-insensitive substrings), newest first. A key limited to some accounts sees their rows and rows with no account |
| `POST /api/mail/log` | mail:draft | `{event, at?, company?, role?, account?, to?, subject?, messageId?, threadId?, note?, ...}` |
| `POST /api/mail/log/import` | mail:draft | `{rows: [...]}`, at most 2000 per call; returns `{added, skipped, problems, total}` |

Row: `{id, at, event, status, company, role, account, recipients[], subject, messageId, threadId, attachments[], origin: server | manual | import, keyName, extra}`.

### Errors

Errors come back as `{ "error": "..." }` with these statuses:

| Status | Meaning |
| --- | --- |
| 400 | Bad input |
| 401 | No key or unknown key |
| 403 | Missing scope or account, recipient rule, or sending paused |
| 404 | Not connected or not found |
| 409 | The account must be reconnected in the dashboard |
| 429 | Daily cap reached, or Gmail rate limit |

```bash
K="Authorization: Bearer jh_YOUR_KEY"
curl -H "$K" "http://127.0.0.1:4777/api/mail/messages?account=you@gmail.com&q=is:unread%20newer_than:2d"
curl -H "$K" "http://127.0.0.1:4777/api/mail/messages/MSG_ID?account=you@gmail.com"
curl -X POST -H "$K" -H "content-type: application/json" \
  -d '{"account":"you@gmail.com","text":"Thanks, Tuesday 3pm works.","send":false}' \
  http://127.0.0.1:4777/api/mail/messages/MSG_ID/reply
curl -X POST -H "$K" -H "content-type: application/json" \
  -d '{"account":"you@gmail.com","ids":["MSG_ID"],"markRead":true,"addLabels":["Job/Replied"]}' \
  http://127.0.0.1:4777/api/mail/modify
```

## Discord

Agents and scripts can post to your Discord channel through the server. They use their API key and never see the webhook URL.

1. In Discord: channel settings > Integrations > Webhooks > New Webhook > Copy Webhook URL.
2. Save it in the dashboard (**Settings > Discord**), or `npm run discord -- set` and paste it (read from stdin, so it stays out of shell history). The server checks it with Discord first and stores it encrypted.
3. Give the agent a key with the `discord:send` scope (it needs no mail scope): dashboard **API keys**, or `npm run keys -- create scout --scopes discord:send`.

| Method and path | Body | Scope |
| --- | --- | --- |
| `POST /api/discord/send` | `{content, username?, silent?}` | discord:send |
| `GET /api/discord/status` | | discord:send |

- `content`: up to 8000 characters, Discord markdown works. Over 2000 it is split at line breaks into up to 4 messages.
- `username`: display name for the message. Default is the API key's name, so you can tell which agent posted. Discord refuses names containing "discord" or "clyde", so those words are removed.
- `silent: true` delivers without a push notification.
- Mentions never ping: `@everyone`, `@here` and `<@id>` show as text.
- Answer: `{ "ok": true, "parts": 1, "messageIds": ["..."], "channelId": "..." }`. Errors: 400 (empty or too long text, Discord refused it, webhook deleted, Discord rate limit with the wait in seconds), 403 (no `discord:send`), 503 (no webhook saved).
- Every send is in the audit log as `discord_send` with the key, length and a 120-character preview.

```bash
curl -X POST -H "Authorization: Bearer jh_YOUR_KEY" -H "content-type: application/json" \
  -d '{"content":"New React role at Acme: https://acme.com/jobs/42"}' \
  http://127.0.0.1:4777/api/discord/send
```

## Reminders

Reminders nag you on Discord (one message with Done, Snooze and the other buttons, then a ping every N minutes) until you act; see README > Reminders and the Discord bot. Agents and scripts reach them with a key that has the `reminders` scope (it needs no mail scope): `npm run keys -- create planner --scopes reminders`. The MCP rules ask agents to set one only when you ask for it or agree, and to tell you the `schedule` line.

| Method and path | Body or query | Scope |
| --- | --- | --- |
| `GET /api/reminders` | `?state=open\|closed\|all\|pending,nagging&q=&dueBefore=&limit=` | reminders |
| `POST /api/reminders` | `{text, dueAt?, priority?, nagMinutes?, repeat?, links?}` | reminders |
| `GET /api/reminders/:id` | | reminders |
| `PATCH /api/reminders/:id` | `{text?, dueAt?, priority?, nagMinutes?, repeat?, links?}` | reminders |
| `POST /api/reminders/:id/snooze` | `{minutes}` or `{until}` | reminders |
| `POST /api/reminders/:id/done` | `{seen?}` | reminders |
| `POST /api/reminders/:id/cancel` | | reminders |

- **Time** (`dueAt`, `until`, `dueBefore`): an ISO time (`2026-12-23T10:00:00+05:30`; without an offset it is India time, a bare date is 09:00) or words: "tomorrow 10am", "in 2h", "fri 6pm", "22 dec 9:30", "tomorrow 9am every 20m". Words go through the fixed rules and, when words are left over ("next friday evening"), AI if it is set up. Leave `dueAt` out to put the time inside `text`, like `/remind`: `{"text": "call Rahul tomorrow 10am every 20m"}`.
- **Answer**: `{reminder, readBy, note?}`. `reminder` has `id` (`rem_...`), `text`, `state` (pending, nagging, snoozed, quiet, done, seen, cancelled), `dueAt`, `due` ("Wed 23 Dec 10:00 IST"), `schedule` ("due Wed 23 Dec 10:00 IST · nag every 30m · high"), `nagMinutes`, `repeat`, `nextNagAt`, `nagCount`, `links`, `setBy` (the key name). `readBy` is `iso`, `rules` or `ai`; a `note` means the time was a guess, so check it with the user.
- **priority**: critical (nags every 15 min, also in quiet hours 23:00-08:00 IST), high (1 h), normal (30 min, default), low (no nagging, digest only). `nagMinutes` 5-10080 overrides it; `null` = no nagging.
- **repeat**: `{"unit": "hour" | "day" | "weekday" | "week", "every": 1}`; done or seen moves it to the next time.
- **links**: up to 5 http(s) URLs, or `{url, label}`; shown as buttons with the domain, flagged when the label names another site.
- Done, snooze, cancel on a closed reminder change nothing: `{changed: false, message}`. A reminder changed here also updates its Discord message.
- Errors: 400 (bad time, text, links), 403 (no `reminders` scope), 404 (no such reminder), 409 (editing a closed one), 429 (300 open reminders already).
- Every change is in the audit log (`reminder_create`, `reminder_update`, `reminder_snooze`, `reminder_done`, `reminder_seen`, `reminder_cancel`) with the key, also when it failed.

```bash
curl -X POST -H "Authorization: Bearer jh_YOUR_KEY" -H "content-type: application/json" \
  -d '{"text":"Check the Acme portal","dueAt":"tomorrow 11am","priority":"high"}' \
  http://127.0.0.1:4777/api/reminders
```

## New-mail notifications

Create watches in the dashboard (**Notifications**). A watch is a Gmail query plus accounts, with an optional webhook. The server polls each account (default every 60 s) using Gmail's history API. Each new inbox message that matches a watch becomes one event. A message is never reported twice for the same watch.

An event:

```json
{ "id": 12, "at": "...", "watchId": "w_...", "watchName": "Interviews", "account": "you@gmail.com",
  "messageId": "...", "threadId": "...", "from": "Talent <talent@acme.com>", "subject": "Interview scheduled",
  "snippet": "...", "receivedAt": "...", "delivery": "ok" }
```

You can get events four ways:

1. **Poll**: `GET /api/mail/events?after=<last id>`. Store the last id you processed and pass it next time.
2. **Stream**: `GET /api/mail/events/stream?after=<last id>` sends Server-Sent Events. It first replays the backlog, then sends events live. Event types are `mail` and `test`, and the SSE `id` is the event id.
3. **MCP**: the `list_mail_events` tool.
4. **Webhook**: the watch's URL gets a POST:

   ```json
   { "type": "mail.received", "event": { ...as above, "link": "https://mail.google.com/mail/u/you@gmail.com/#all/<id>" },
     "text": "New mail for you@gmail.com (Interviews) from ...: Interview scheduled", "content": "..." }
   ```

   Headers: `X-Jobhunt-Event: mail.received` and `X-Jobhunt-Signature: sha256=<hex HMAC-SHA256 of the raw body with the watch's secret>`. The dashboard shows the secret when you create the watch, and later under **Secret**. Webhooks have a 10 s timeout and are not retried. A failed delivery is recorded on the event (`delivery: "failed: ..."`), and the event stays in the feed.

   Verify in Node:

   ```js
   const ok = req.headers['x-jobhunt-signature'] === 'sha256=' + crypto.createHmac('sha256', SECRET).update(rawBody).digest('hex');
   ```

Typical automations:

- **n8n**: a Webhook trigger node gets the event. An HTTP Request node calls `GET /api/mail/messages/{{event.messageId}}?account={{event.account}}` for the body, then an AI node, then `POST .../reply` with `send: false`.
- **Script or agent loop**: `curl -N` the stream, and for each `mail` event read the message and act.
- **Phone**: set an ntfy topic URL (`https://ntfy.sh/your-topic`) as the webhook URL.

## Admin API (dashboard)

Only `admin` keys or a dashboard session can call these. `routes.mjs` lists them: `/api/admin/overview`, `accounts/:email/{check,disconnect,backfill}` (`backfill {days}` rereads that account's Sent folder into the contacted index, 202 and runs in the background), `contacted` (per account: people indexed and backfill state), `keys`, `watches`, `watch/run`, `settings`, `audit`, `events`. Connecting an account goes through the browser at `/auth/google/start`, because Google's consent screen needs a person.
