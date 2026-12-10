# Plan: scheduled mail and follow-ups that stop when they reply

Started 2026-11-27 by Claude Opus 5.5 (Claude Code), requested by Ayush. Status: **Parts 1-3 built 2026-11-27 (all at once, as asked); not yet tried with a real Gmail account.** Part 4 extras open.

## Goal

1. **Schedule a mail**: "send this to the recruiter tomorrow 10:00", sent by the local server, not by Gmail's own Schedule send (Gmail's API cannot set that).
2. **Schedule follow-ups**: "if they have not replied in 5 days, send follow-up 1; after 7 more days, follow-up 2".
3. **Never follow up someone who already answered.** A reply (or a bounce) cancels every follow-up still waiting for that person.

Example sequence:

```
day 0  10:00  first mail (scheduled)            -> sent, threadId T
day 5  10:00  follow-up 1 (reply in thread T)   -> cancelled: recruiter replied on day 3
day 12 10:00  follow-up 2                       -> cancelled with it
```

## Why a SQLite table, not Kafka / Redis

One person, one Node process, tens of mails a day. A table in `secrets.sqlite` plus a timer (the same pattern as `server/watch.mjs`) survives restarts, is in the encrypted daily backup, and needs nothing new installed. Kafka has no delayed delivery and needs a JVM broker. If this ever runs as several workers, move to BullMQ (Redis) or pg-boss (Postgres), not Kafka.

## How reply detection works (three layers, cheapest first)

| Layer | When | Cost | Catches |
| --- | --- | --- | --- |
| 1. Watcher hook | Every poll (60 s). `watch.mjs` already gets the list of new inbox messages with their `threadId` from Gmail's history API | **0 extra Gmail calls** | Reply in the same thread. Cancels at once, so the dashboard shows "cancelled: replied" within a minute |
| 2. Pre-send thread check | Right before a follow-up is sent: read thread T once | 1 call per due follow-up | Anything layer 1 missed (server was off, history reset) |
| 3. Sender check (optional rule) | Right before send: Gmail search `from:<recipient> after:<first send>` (or `from:@company.com`) | 1 call | Recruiter answered in a **new** thread, or from a colleague's / ATS address at the same company |

Rules for what counts:

- **Counts as a reply**: a message in thread T (or matching the sender rule) that is **not from you** and arrived after the first mail was sent.
- **Not a reply**: auto-replies (`Auto-Submitted: auto-replied`, `X-Autoreply`, `Precedence: auto_reply`, subject "Out of office" / "Automatic reply"). The follow-up stays; optionally it is pushed back by the out-of-office length.
- **Bounce** (`mailer-daemon@`, `postmaster@`, "Delivery Status Notification"): cancels with reason `bounced` and alerts you; no point following up a dead address.
- **You wrote again yourself** in thread T (from Gmail, not from the scheduler): cancels the pending follow-up (reason `you-wrote`) so they never get two nudges.

Each follow-up row keeps `stopIf` so the rules can differ per sequence: `thread` (default), `sender`, `domain`.

## Data model

New table `scheduled_mail` in `secrets.sqlite` (it holds mail content and belongs with the mail data, not with job data in `jobhunt.sqlite`):

| Column | Meaning |
| --- | --- |
| `id` | `sm_<random>` |
| `sequence_id` | groups the first mail and its follow-ups; cancelling a sequence cancels all waiting rows |
| `step` | 0 = first mail, 1, 2 = follow-ups |
| `kind` | `send` (new mail), `reply` (reply to an existing message), `followup` |
| `key_id`, `key_name` | the API key that scheduled it; checks run as that key at send time |
| `account` | Gmail address it sends from |
| `to`, `cc`, `bcc`, `subject` | plain (shown in lists) |
| `body` | text/html, **sealed** with the master key like refresh tokens |
| `attachments` | JSON list of file names inside `JOBHUNT_ATTACHMENTS_DIR` |
| `reply_to_message_id`, `thread_id` | for replies and follow-ups; a follow-up's are filled when the step before it is sent |
| `after_days` | follow-ups only: days after the step before was **actually** sent |
| `send_at` | ISO time; follow-ups get it when the step before is sent |
| `stop_if` | `thread` / `sender` / `domain` |
| `status` | `waiting` (step before not sent yet) -> `scheduled` -> `sending` -> `sent`; or `cancelled`, `failed`, `missed`, `unknown` |
| `reason` | why cancelled/failed: `replied`, `bounced`, `you-wrote`, `by-you`, `key-revoked`, error text |
| `sent_message_id`, `sent_at` | after sending |
| `created_at`, `updated_at` | |

## Safety rules

- Scheduling needs `mail:send` (it sends later without a human). At send time every rule runs again as that key: scope, account, daily cap, recipient allow/block, global pause. A revoked key cancels its rows.
- **Never sends twice.** A row is set to `sending` before the Gmail call. A row found in `sending` after a crash becomes `unknown` and raises an alert; it is never resent automatically.
- **Server was off at send time** (laptop asleep): see decision 4.
- Follow-ups go **in the same thread** (`In-Reply-To` / `References`, `Re:` subject), reusing `replyParts` in `mail.mjs`.
- Send window: `send_at` can be snapped to the next weekday working hour (e.g. 10:00-17:00 your time) with a few minutes of random jitter, so follow-ups never land at 03:00 or on Sunday.
- Every schedule, cancel and send is in the audit log; sent mail gets the `AI/<key name>` label like today.

## API

REST (same key rules as `/api/mail/*`):

| Method and path | Body | Scope |
| --- | --- | --- |
| `POST /api/mail/scheduled` | `{account,to,cc,subject,text,html,attachments,sendAt, replyToMessageId?, followUps:[{afterDays,text,html}], stopIf, mode, workingHours}` | mail:send |
| `POST /api/mail/scheduled/followup` | `{account, messageId, followUps:[...]}`: follow up a mail you already sent from Gmail | mail:send |
| `GET /api/mail/scheduled` | `?status&account` | mail:read |
| `POST /api/mail/scheduled/:id/cancel` | cancels that row (and later steps) | mail:send |
| `POST /api/mail/scheduled/:id/send-now` | | mail:send |

MCP tools: `schedule_mail`, `schedule_followup`, `list_scheduled`, `cancel_scheduled`.

## Parts

| Part | What | Files |
| --- | --- | --- |
| **1. Scheduled send** | `scheduled_mail` table + store, `server/schedule.mjs` (timer every 30 s, due rows, `sending` guard, missed policy, `unknown` on crash), `mail.schedule/list/cancel/sendNow`, REST routes, MCP tools, sealed body, alerts on failure. Tests with the fake Gmail | `server/schedule.mjs` (new), `server/secrets.mjs`, `server/mail.mjs`, `server/routes.mjs`, `server/mcp.mjs`, `server/index.mjs`, `tests/schedule.test.ts` (new) |
| **2. Follow-ups that stop on reply** | `followUps` steps and `sequence_id`, follow-up for an already-sent message, the three reply-detection layers, auto-reply / bounce / you-wrote rules, working-hours snapping | `server/schedule.mjs`, `server/watch.mjs` (one hook), `server/gmail/client.mjs` (headers for auto-reply), tests |
| **3. Dashboard** | **Scheduled** page at `/app`: list by status, cancel, send now, see why cancelled; a compose form with "send at" and follow-up steps | `server/web/app.js`, `server/web/index.html` |
| **4. Extras** (pick later) | `approve` mode (draft + Telegram ping at send time); link to Network contacts (sent -> `messaged`, reply -> `replied`); a **Follow up** button in the extension side panel; templates with `{name}` / `{company}` | later |

Docs updated with each part: `docs/AGENTS_MCP.md`, `docs/GMAIL_SETUP.md`, `docs/ARCHITECTURE.md`, README (Features D, Known limits, change log).

## Known limits

- The server must be running for a mail to go out. Gmail's own Schedule send works with the laptop off, but its API cannot set it.
- Reply detection is as good as Gmail threading plus the sender rule; a reply from an unrelated address in a new thread is missed unless `stopIf` is `domain`.

## Decisions

| Question | Decision |
| --- | --- |
| Queue technology | SQLite table + timer (2026-11-27) |
| Part by part or all at once | **All at once** (2026-11-27) |
| Follow-up default: send automatically or draft for approval | **Send automatically.** `approve` mode left for Part 4 |
| What counts as a reply by default (thread / sender / domain) | **Domain** (anyone at their company), free-mail providers fall back to the exact sender. Notify on every stop |
| Server off at send time | **Always send late** |
| Notifications | **Separate channels** (health, sent, replies, failures), each to its own Telegram chat/topic or off; every notification stored in `notifications` so agents and SQL can read it |
| Logs | Every state change in `scheduled_log`; sends in `audit` (via `scheduler`); all queryable over REST, MCP and SQL |
| Mail text (2026-11-27, mid-build) | Ayush works mostly through AI agents, so UI stays basic. Mail must read like a person: no em dashes or markdown, no broken hard-wrapped text, replies identical to Gmail's Reply (quoted original). Enforced server-side in `server/gmail/humanize.mjs` for every send, reply, draft and scheduled mail |

## Changelog

| Date | Change | Agent |
| --- | --- | --- |
| 2026-11-27 | Plan written | Claude Opus 5.5 (Claude Code) |
| 2026-11-27 | Parts 1-3 built. Differences from the plan: no `mode` column (auto-send only; approve mode is Part 4); `external` kind for mails you sent from Gmail; notifications by channel (`notify.mjs`, table `notifications`, Telegram routes) added on request; text clean-up and Gmail-style reply quote (`humanize.mjs`) added on request and applied to all mail, not only scheduled; a failed reply check retries instead of sending. 187 tests | Claude Opus 5.5 (Claude Code) |
| 2026-11-27 | Fix after the first live MCP reply: quoted history was flattened to `>` lines in the HTML part. `quoteHtml` now quotes the original's sanitized HTML (`server/gmail/sanitize.mjs`), plain-text originals get nested blockquotes, attributions get mailto links and are rejoined when wrapped. Same path for replies, scheduled replies and follow-ups. 194 tests | Claude Fable 5.2 (Claude Code) |
