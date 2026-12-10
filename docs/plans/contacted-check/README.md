# Plan: one call to answer "have I already mailed this person?" across every Gmail account

Started 2026-11-27 by Claude Opus 5.5 (Claude Code), requested by Ayush. Status: **Part 1 built 2026-11-27 (waiting for review before Part 2).** Not yet run against a real Gmail account.

## Goal

Today an agent that wants to know "did I already write to recruiter@acme.com?" calls `search_mail "in:sent to:recruiter@acme.com"` once per Gmail account: three accounts, three reads, three tool calls, and the agent has to merge them. Instead:

1. **One call** (`check_contacted`, MCP and REST) that takes a list of addresses (or `@domain`s) and answers for every connected account at once, with `accounts` / `excludeAccounts` to narrow which accounts count.
2. **Local DB first**, Gmail only when the DB cannot know yet. The server already sees every mail you send (its own sends, and the watcher's 60 s history poll that includes the SENT label), so it can keep its own index.
3. **A guard** (`skipIfContacted`) on send and schedule, so a recruiter never gets the same first mail from two of your accounts.

## Where the answer comes from (cheapest first)

| Layer | Filled by | Cost | Knows |
| --- | --- | --- | --- |
| 1. `contact_index` table in `secrets.sqlite` | (a) `mail.mjs` right after it sends; (b) the watcher hook: every new SENT message (also ones you send by hand in Gmail) and every new personal INBOX message; (c) a one-time **backfill** of each account's Sent folder (default 365 days) | 0 Gmail calls at check time | Everything sent since the backfill window; replies seen since the watcher started |
| 2. Live Gmail search | `check_contacted` for accounts whose backfill is not finished, or with `fresh: true` | 1 search per account per 20 addresses, plus 1 metadata read per hit | Anything in Gmail; hits are written into layer 1 so the next check is free |

Gmail calls the index adds at runtime: one metadata read per new SENT message and per new personal INBOX message the watcher sees (promotions, social, updates, forums, spam, drafts and chats are skipped without a read).

## Data model

`contact_index`, one row per (account, other person, direction):

| Column | Meaning |
| --- | --- |
| `account` | your Gmail address |
| `email` | the other person, lower-case bare address |
| `direction` | `sent` (you wrote to them: To, Cc or Bcc) or `received` (they wrote to you) |
| `first_at`, `last_at` | first and latest message time (Gmail `internalDate`) |
| `count` | messages seen (each message counted once, see `contact_seen`) |
| `last_message_id`, `last_thread_id`, `last_subject` | the latest message, so an agent can open the thread |

`contact_seen (account, message_id)` makes indexing idempotent: the watcher, the backfill and a live check can all meet the same message without double counting.

`contact_backfill`, one row per account: `status` (`running` / `done` / `failed`), `days`, `next_page_token` (resumes after a restart), `messages`, `started_at`, `finished_at`, `error`.

Addresses that are one of your own connected accounts are never indexed (mail to yourself is not "contacted"). Disconnecting an account deletes its rows.

## API (Part 2)

`check_contacted` / `POST /api/mail/contacted` (scope `mail:read`):

```json
{ "emails": ["hr@acme.com", "@globex.com"], "excludeAccounts": ["old@gmail.com"], "withinDays": 180, "fresh": false }
```

- `emails`: up to 200 addresses or `@domain` (anyone at that company, subdomains too).
- `accounts` / `excludeAccounts`: which of the key's accounts count. Default: all the key may use.
- `withinDays`: only count contact newer than this.
- `fresh`: also ask Gmail even when the index is complete.

Returns per address: `contacted`, `replied`, and per account `lastSentAt`, `firstSentAt`, `sentCount`, `lastReceivedAt`, `threadId`, `subject`; plus `contacted[]` / `notContacted[]` lists and which accounts were answered from the DB, from Gmail, or skipped (and why).

Admin: `POST /api/admin/accounts/:email/backfill {days}` and a dashboard button to (re)run the Sent-folder backfill; `GET` status in the overview.

## Guard (Part 3)

`skipIfContacted: true` (or `{ withinDays }`) on `send_mail`, `create_draft`, `schedule_mail`: refuses with 409 naming the account, date and subject of the earlier mail, if any of your accounts already wrote to a recipient. For scheduled mail it is checked when scheduling and again at send time (first mail only, never follow-ups).

## Parts

| Part | What | Files |
| --- | --- | --- |
| **1. Index** | `contact_index`, `contact_seen`, `contact_backfill` tables; `server/contacted.mjs` (record from a Gmail message, watcher hook, resumable backfill); `mail.mjs` records its own sends; backfill starts on server start for accounts not done; admin backfill route | `server/secrets.mjs`, `server/contacted.mjs`, `server/mail.mjs`, `server/index.mjs`, `server/routes.mjs`, `tests/contacted.test.ts` |
| **2. Check** | `check_contacted` MCP tool and REST route, DB then Gmail, `accounts`/`excludeAccounts`/`withinDays`/`fresh` | `server/contacted.mjs`, `server/mcp.mjs`, `server/routes.mjs`, tests |
| **3. Guard** | `skipIfContacted` on send, draft and schedule | `server/mail.mjs`, `server/schedule.mjs`, `server/mcp.mjs`, tests |

Docs with each part: `docs/AGENTS_MCP.md`, `docs/ARCHITECTURE.md`, README (Features, Known limits, change log).

## Known limits

- Mail older than the backfill window is found only by a live check (`fresh: true`, or before the backfill is done).
- `received` rows exist only from when the watcher started (plus live checks); the backfill reads the Sent folder only, so `replied` can be missing for old threads.
- Gmail's search sees an address in To/Cc/Bcc; a mail that names the person only in the body does not count, which is what we want.

## Decisions

| Question | Decision |
| --- | --- |
| Which parts | **All 3** (2026-11-27) |
| Part by part or all at once | **Part by part** (2026-11-27) |
| Where the index lives | `secrets.sqlite` next to the mail tables (it is mail data, not job data, and is in the encrypted backup) |
| Backfill window | 365 days by default, changeable per run |

## Changelog

| Date | Change | Agent |
| --- | --- | --- |
| 2026-11-27 | Plan written | Claude Opus 5.5 (Claude Code) |
| 2026-11-27 | Part 1 built: tables, `server/contacted.mjs` (`recordSent`, `onNewMail`, resumable `backfill`, `backfillPending`, `status`), `mail.mjs` records sends, watcher hook runs before the scheduler's, backfill on start and on connect, admin routes. Differences from the plan: none. 12 tests in `tests/contacted.test.ts` | Claude Opus 5.5 (Claude Code) |
