# Job Hunt Assistant (Chrome extension, Manifest V3)

A modular Chrome extension that streamlines job hunting. Phase 1 (this repo, extension only) ships four features in one side panel: LinkedIn posts, LinkedIn contacts and follow-ups (Network), WhatsApp group posts, ATS autofill. Later phases add a backend and AI.

> **For AI agents and contributors:** read [Rules for making changes](#rules-for-making-changes) before editing anything. This README is the single source of truth for the project; every change that alters behaviour, structure, or setup must update it in the same change.

---

## Table of contents

1. [Features](#features)
2. [Status](#status)
3. [Setup](#setup)
4. [Loading in Chrome](#loading-in-chrome)
5. [Candidate profile](#candidate-profile)
6. [Using the extension](#using-the-extension)
7. [Settings reference](#settings-reference)
8. [Data model and storage](#data-model-and-storage)
9. [Architecture](#architecture)
10. [Folder structure](#folder-structure)
11. [Message bus](#message-bus)
12. [LinkedIn extraction internals](#linkedin-extraction-internals)
13. [WhatsApp extraction internals](#whatsapp-extraction-internals)
14. [Autofill internals](#autofill-internals)
15. [Testing](#testing)
16. [Roadmap](#roadmap)
17. [AI extension points](#ai-extension-points)
18. [Known limits and caveats](#known-limits-and-caveats)
19. [Troubleshooting](#troubleshooting)
20. [Rules for making changes](#rules-for-making-changes)
21. [Change log](#change-log)

---

## Features

### A. LinkedIn post and contact extractor

Run a LinkedIn search such as `"hiring" AND "2+ years" AND "node.js" NOT "open to work"`, open the side panel, enter how many posts you want (e.g. 200) and click **Extract**, or click **More** to capture the next 20. The extension:

- scrolls the page at a human pace (a random 3-7 s pause between scrolls, configurable), reads the full post text that LinkedIn already puts in the page (it never clicks "…more" on posts whose full text is there; older markup that truly truncates gets its "…more" clicked, one at a time with a 0.4-1.2 s gap), and stores each batch as soon as it is parsed, so a stopped run keeps everything captured so far
- captures **every detail of every post**, with or without an email (many posts have only an apply link):
  - author name, headline, profile URL
  - post URL and the exact timestamp (decoded from the activity id, more precise than LinkedIn's "3d")
  - the full post text with line breaks preserved
  - every link in the post or attached article (LinkedIn redirect wrappers `/redir/redirect` and `/safety/go` unwrapped, tracking params removed, LinkedIn navigation and words LinkedIn auto-links such as "B.Tech" or "Node.js" dropped)
  - every email address, including obfuscated forms like `name [at] company [dot] com` and `mailto:` links
- tags each post with the **include keywords** it matches and the **exclude keywords** it matches (see Settings)
- stores everything locally and deduplicates by post id, so re-running on the same search adds only new posts and never overwrites your status or notes

On the **Posts** tab you can then:

- filter by keyword chip, contact (any / has email or link / has email / has link / no email, no link), status (new / reviewed / contacted / ignored), **search** (every LinkedIn search you extracted from, with its post count and an **open search** link to run it again), hide excluded, free-text search
- click an email to copy it, or press **Email** to open a mailto draft
- **Copy all details** of a post (author, profile, post URL, date, emails, links, keywords, status, notes, full text) for pasting into an email or notes
- set a status and write notes per post (who you contacted, what they said)
- export the filtered set as **CSV**, **JSON**, or plain **text**, to clipboard or as a download
- delete the shown posts or clear everything

### B. WhatsApp group job posts

Open WhatsApp Web, click a job group, and press **Extract** on the **WhatsApp** tab. Recruiter groups are mostly noise and most posts do not fit, so the extension reads a lot and keeps little:

- reads the open chat from the newest message backwards, scrolling up for older messages at a reading pace (random 1.5-4 s pause), until it has the number of **job posts** you asked for (default 100), reaches messages older than N days (default 30), or WhatsApp has no older messages
- keeps only messages that look like job posts (hiring words, experience, location, CTC, an email or a phone number); chit-chat, "X added Y" notices, your own messages and images without a caption are read but not stored
- clicks "Read more" so long posts are captured in full, with emoji and line breaks
- captures per post: text, emails, **phone numbers** (normalised to +91..., with a wa.me chat link), links, **experience asked** ("2 yrs", "6-7 yrs", "8+ yrs"), group, sender (name and number where WhatsApp shows it) and message time
- stores the same text forwarded into several groups **once**, listing every group, sender and time it was seen in
- stores into its own `whatsappPosts` collection (SQL view `whatsapp_posts`), never mixed with LinkedIn posts

The WhatsApp tab filters by contact (email or phone / email / phone / link / none), group, **my years** (hides posts whose minimum experience is above yours; posts that state none stay), keyword chip, status and text, and exports CSV/JSON/text like the Posts tab. It only reads and scrolls; it never types or sends anything.

### C. ATS application autofill

On a Greenhouse, Lever, or Workday application page, the **Autofill** tab detects the platform, reports how many known fields are visible on the current step, and **Fill this page** fills them from the stored candidate profile. Each run produces a report:

- **Filled**: field and the value that landed in it (flashed green on the page)
- **Skipped**: field, intended value, and the reason (already filled, no value in profile, option not found, dropdown did not open)
- **Not on this page**: specs the adapter knows that this step does not show
- **Unknown fields**: visible controls no spec claimed, with label, name, id, and automation id. This is the input for manual adapter tuning and for the AI matching hook.

Running autofill also records the application in the **Log** tab (company derived from the URL, page title, platform, status, notes).

### D. Gmail accounts for agents, workflows and notifications

The local server can hold **several Gmail accounts**. You connect, test, reconnect and disconnect them in a web dashboard at `http://127.0.0.1:4777/app`. AI agents (MCP at `/mcp`, e.g. Claude Code), workflow tools (n8n, Zapier, Make) and scripts (REST `/api/mail/*`) can then use those accounts:

- **Read**: search with Gmail syntax, read messages and threads, list labels. Agents can save a received attachment with MCP `download_attachment` (one call per file): it goes only into the server's downloads folder (`JOBHUNT_DOWNLOADS_DIR`; default `~/Downloads/job-hunt-attachments` for a laptop server, `server/data/downloads` (the persisted volume) for the deployed one), under a cleaned name that never overwrites, up to 25 MB, and the agent gets the path and sha256, never the content. MCP only for now: no REST route or CLI.
- **Write**: create drafts, reply in a thread (a draft by default, or send now), send new mail, send drafts. Files can be attached only from `JOBHUNT_ATTACHMENTS_DIR`: by uploaded attachment id (`att_...`, from `npm run attach -- <file>`, stored once per name + content, with details such as library path and skills; see `docs/AGENTS_MCP.md` Attaching a resume) or by file name in that folder.
- **One job-search log on the server**: every mail sent through it is logged automatically (company/role/event can ride along in the same call as `log`), recruiter replies in logged threads too; other events by hand; the resume library's JSONL imported with `npm run log -- import`. `docs/AGENTS_MCP.md` The job-search log.
- **Offsite backup** (optional): with `JOBHUNT_S3_*` set, each daily backup also copies both databases and every data file, encrypted, to Cloudflare R2 / S3. `docs/GMAIL_SETUP.md` Offsite backup.
- **Organize**: mark read or unread, archive, star, add or remove labels, trash.
- **Notify**: watches (a Gmail query plus accounts) report new matching inbox mail. You get it as an event feed, a live Server-Sent Events stream, the MCP tool `list_mail_events`, a signed webhook (Slack, Discord, ntfy, n8n work as-is) and browser desktop notifications while the dashboard is open.
- **Scheduled mail and follow-ups**: an agent (MCP `schedule_mail`, `schedule_followup`) or the dashboard **Scheduled** tab schedules a mail for later, with up to 5 follow-ups that go out in the same thread only if nobody answers. Follow-ups also work for a mail you sent yourself from Gmail. A reply stops the follow-ups within a minute (the watcher sees it), and again right before each follow-up the server reads the thread and, by default, searches for mail from anyone at their company (a free provider like gmail.com counts as only that person). Out-of-office replies do not stop them; a bounce, or you writing in the thread yourself, does. Gmail/network errors, reconnect-needed and cap limits are retried over about 2 days; rule errors fail at once and cancel later follow-ups; a mail cut off mid-send is marked unknown and never resent on its own. A mail due while the server was off goes out when it starts. Follow-ups can be kept to weekday working hours (Settings). Every step is logged in `scheduled_log` (`GET /api/mail/scheduled/log`, MCP `scheduled_history`).
- **Who you already mailed (contacted index)**: the server keeps its own record of who each connected account wrote to and who wrote back (`server/contacted.mjs`, table `contact_index` in `secrets.sqlite`), so "have I already mailed this person from any of my accounts?" can be answered from the DB instead of one Gmail search per account. It learns from every send the server makes (at once), from the watcher's history poll (every new Sent message, also mail you send by hand in Gmail, and new personal inbox mail; promotions, social, updates, forums and no-reply senders are skipped without a Gmail read), and from a one-time **backfill** of each account's Sent folder (last 365 days by default; runs in the background on start and when an account connects, resumes after a restart; rerun with `POST /api/admin/accounts/:email/backfill {days}`, state in `GET /api/admin/contacted`). Mail between your own accounts is not counted; disconnecting an account forgets its rows. The one-call check for agents (`check_contacted`) and a "do not mail people I already wrote to" guard come next (`docs/plans/contacted-check/README.md`).
- **Mail reads like a person wrote it**: every send, reply, draft and scheduled mail is cleaned up on the server (`server/gmail/humanize.mjs`): no em or en dashes, no markdown, straight quotes, no invisible characters, no hard line breaks inside paragraphs, a literal `\n` turned into line breaks. Each mail has a plain-text and an HTML part like Gmail's, and replies quote the original under the text ("On <date> <name> wrote:"), the same as pressing Reply in Gmail: the HTML part quotes the original's own HTML, so the earlier replies it already carries stay nested quote bars instead of lines starting with `>`, and the address in each "wrote:" line is a mailto link. That HTML comes from someone else, so it is sanitized first (`server/gmail/sanitize.mjs`: allowlisted tags and attributes, no script, no style sheets or forms, http/https/mailto links only, balanced tags so nothing can leave the quote). A plain-text-only original gets one quote bar per `>` level, and so does an HTML original whose quote is flat `&gt;` lines (mail this server sent before 2026-11-27), so its markers and the lone `<` of a cut "wrote:" line are not carried into later replies. From is `Name <address>` like Gmail's own mail: the account's send-as display name, else the name on its own Gmail-sent mail (cached an hour); our older bare-address mail is named the same way in the "wrote:" line. `exact: true` skips the clean-up of your text, `quote: false` leaves out the quote.
- **Notifications by channel**: `health` (server problems), `sent` (a scheduled mail went out), `replies` (someone answered, follow-ups stopped; auto-replies ignored), `failures` (retrying, failed, bounced, unknown). Each is stored in the `notifications` table (dashboard **Notification log**, `GET /api/mail/notifications`, MCP `list_notifications`) and can go to its own Telegram chat or forum topic, the default chat, or nowhere. They carry addresses and subjects, never mail bodies.
- **Health alerts**: a Telegram message (your own bot, send-only, token stored encrypted) when an account fails N checks in a row, has had no successful check for N hours, needs reconnecting, or a backup fails, and once more when it recovers. They also show in the dashboard and server log. Alerts name the account and the error, never mail content.
- **Discord messages from agents** (2026-12-08): any agent or script with an API key that has the `discord:send` scope posts to your Discord channel through the server: MCP `send_discord_message` (and `discord_status`) or REST `POST /api/discord/send {content, username?, silent?}`. The webhook URL is stored encrypted and never shown to callers; set it in the dashboard (**Settings > Discord**) or with `npm run discord -- set` (URL on stdin). Mentions never ping (`@everyone` stays text), text over 2000 characters is split into up to 4 messages (8000 max), the display name defaults to the key's name, and every send is in the audit log (`discord_send`). Plan: `docs/plans/discord/README.md`.
- **Reminders that nag until you act** (phase 1 of `docs/plans/discord-bot/README.md`, 2026-12-21): `server/reminders.mjs` keeps reminders in `secrets.sqlite` (table `reminders`) and posts each one to Discord when due, then again every N minutes until it is marked done, seen, snoozed, quieted or cancelled. There is no nag limit. Default interval by priority: critical 15 min, high 1 h, normal 30 min, low = digest only (never posted). Quiet hours 23:00-08:00 India time hold nags until 08:00, except critical ones (settings `reminderQuietHours`, `reminderQuietStart`, `reminderQuietEnd` via `PATCH /api/admin/settings`). Repeats: every N hours, days or weeks, or every weekday. Links: http/https only, at most 5, each shown with its domain, and flagged "check before opening" when the text names another site. With the bot set up (below) each reminder is one message with buttons; without it, reminders and digests wait unless you explicitly approve the saved webhook in dashboard Settings. Approval applies to the saved webhook and channel. Everyone there can read mail excerpts and links. Agent posts still use the webhook independently.
- **Two-way Discord bot** (phase 2, 2026-12-22): `server/discord-bot.mjs` answers slash commands and buttons at `POST /discord/interactions` (an HTTP interactions endpoint: no gateway connection, no Message Content intent). Every request is checked with Ed25519 against `DISCORD_PUBLIC_KEY` and must be under 5 minutes old; only your Discord user id is obeyed. Commands: `/remind text:"call Rahul tomorrow 10am every 20m" link: priority:` (the reply repeats what was understood, e.g. "due Wed 23 Dec 10:00 IST · nag every 20m", with Change interval and Cancel), `/today`, `/overdue`, `/reminders`, `/digest`, `/snooze`, `/done` (pick the reminder by typing, autocomplete). Each reminder is one message in your DMs (or a channel given at set-up) with Done, Seen, Snooze 1h / 3h / Tomorrow 9am, Stop nagging, Change interval, Cancel, and link buttons; it is edited in place, every later nag adds a small ping under it and deletes the previous ping. Reminder text has its markdown escaped and mentions are off (a ping in a server channel may mention only you). Set up: `DISCORD_APPLICATION_ID` and `DISCORD_PUBLIC_KEY` in `.env` or the server and CLI environment, `npm run discord -- set-bot` (bot token, your user id, optional channel id on stdin; the token is sealed in `secrets.sqlite`), `npm run discord -- commands`, then the Interactions Endpoint URL `https://<server>/discord/interactions` in the Developer Portal. It only works where Discord can reach the server (the deployed one).
- **AI after the fixed rules** (`server/ai.mjs`, 2026-12-22): one function `ai.json()` calls Claude Haiku 5.5 (`claude-haiku-5-5`, $0.10 / $0.50 per million input / output tokens) through the Anthropic SDK with a JSON schema. `/remind` text is read by fixed rules first (`server/remind-parse.mjs`: in 2h, tomorrow, fri 6pm, 22 dec 9:30, every 20m, daily, every weekday...); AI reads it only when the rules find no time or leave time words they did not understand, and when AI is down the rules' reading is used. Text sent to AI is wrapped as untrusted data, never instructions. Daily cap `aiDailyCap` (300 calls, 0 = off), usage per day in table `ai_usage`; key sealed with `npm run ai -- set` (stdin) or `ANTHROPIC_API_KEY`. Without a key everything runs on rules alone.
- **Reminders for agents** (phase 3, 2026-12-22): keys with the new `reminders` scope (or `admin`) can create, list, update, snooze, complete and cancel reminders: MCP `create_reminder`, `list_reminders`, `get_reminder`, `update_reminder`, `snooze_reminder`, `complete_reminder`, `cancel_reminder`, or REST `/api/reminders` (`server/reminder-api.mjs`). A time is an ISO time (no offset = India time, a bare date = 09:00) or words like "tomorrow 10am", read like `/remind` (rules, then AI when unsure); or the time can be inside the text. Every answer has `schedule` ("due Wed 23 Dec 10:00 IST · nag every 30m") and `readBy` (iso, rules, ai), plus a `note` when the time was a guess. They use the same state machine as the Discord buttons, so the Discord message is updated too. Each change is in the audit log (`reminder_create`, `reminder_update`, `reminder_snooze`, `reminder_done`, `reminder_seen`, `reminder_cancel`) with the key, and the reminder keeps the key's name (`setBy`). At most 300 open reminders (429 beyond). The MCP rules tell agents to set one only when you ask or agree.
- **No new mail is lost** (phase 4, 2026-12-22): `watch.mjs` writes every message Gmail added into the table `mail_queue` in the same transaction that moves the account's history position. Each consumer (contacts index, job-search log, scheduled mail, mail alerts) then runs on its own; one that fails keeps only its own messages queued and is retried (1 min, doubling, at most an hour; a failed batch is retried one message at a time at once). After 20 tries a row is kept as `failed`: `npm run keys -- mail-queue` lists the queue, `npm run keys -- mail-queue retry` puts failed rows back. Before, a failing consumer only logged an error while the history position moved on.
- **Important-mail alerts** (phase 4, 2026-12-22, `server/mail-alerts.mjs`, setting `mailAlerts`, on by default; only with a bot or an approved webhook): each new INBOX message is decided once (table `mail_triage`). Skipped: your own mail, muted senders, auto-replies and bounces. Fixed job rules first: a thread in the job-search log, a sender or company you mailed (log), someone you wrote to, interview / assessment / offer / application-status / invitation-to-apply words (the Reply-To address is checked against the log and contacts too, for mail an ATS sends for a recruiter); links over 512 characters get no button (Discord refuses them); a no-reply sender or Promotions mail still counts when a job rule matches (words in the subject). Other Promotions, Social, Forums, no-reply and bulk mail stops there. AI (Claude Haiku, `purpose` mail) decides the rest and adds a one-line summary, deadline and next step; it reads only cleaned text (quotes and signatures cut) as untrusted data, and cannot drop a rule match. Without AI the rules decide alone. An important mail becomes a reminder (`source` mail) due at once: sender and subject, company, role and "applied N days ago" from the log, summary, deadline, next step; priority high for log threads, senders and hiring steps, critical when a deadline is within a day; buttons Done, Seen, Snooze, Stop nagging, Change interval, Dismiss, **Draft reply** (a Gmail draft in the thread, written by AI when set up, else empty; made with only the `mail:draft` scope, so it can never be sent), **Mute sender** (asks first; table `mail_mutes`, undo with `npm run keys -- mutes remove <address>`), and links: Open in Gmail, the job post from the log, up to 3 links from the mail (useful ones first by real URL, unsubscribe and social links dropped, text/domain mismatch flagged). More than 30 alerts in an hour go to the digest only.
- **Reminders from the job search** (phase 5, 2026-12-22, `server/job-links.mjs`, checked every minute, table `job_links`): every application in the job-search log (mail with `log.event` application, the extension, a portal application, an import from the last few days) gets a **Check <company>** reminder 2 working days later at 10:00 India time (nags every 2 h once due), with the job post and the Gmail thread as buttons. Not made when follow-up mails to those people are already scheduled (they do the checking), or a check for that company is open. It closes itself, noting why, when the company answers: a recruiter reply, rejection, interview, offer or call in the log, or an important mail from their domain or thread. An **interview** (a mail alert with a time, or an `interview` log entry with a future time) gets two prep reminders: the evening before at 19:00 (high) and 2 hours before (critical). An **assessment** with a deadline (from a mail alert) gets a reminder a day before the deadline (high), raised to critical 6 hours before.
- **Digests and delivery health** (phase 6, 2026-12-22, `server/delivery.mjs`): at 9:00 and 20:00 India time (settings `digestMorningHour`, `digestEveningHour`; `reminderDigests` false turns them off) a digest of overdue, later today, next 7 days and quiet reminders goes to Discord, the same as `/digest`; one missed while the server was down is sent up to 3 hours late, none when nothing is open. Every nag and digest goes through one delivery path (bot, else approved webhook) that keeps the last delivery time and counts failures in a row: after 3 a health alert goes to Telegram (through the notifier), and one "works again" message when Discord recovers. The dashboard (Settings) has a **Discord assistant** card: delivery (bot or webhook, last delivered, failures), bot target and last interaction, active and quiet reminders, mail queue (waiting, failed) and muted senders, last digest, AI calls today and cap.
- **Encrypted backups**: daily `VACUUM INTO` copies of `jobhunt.sqlite` and `secrets.sqlite`, encrypted with a key derived from the master key, newest 7 kept; `npm run backup -- list | now | decrypt`. On start the server makes its databases, key and folders readable by its own user only.

Each agent has its own API key with scopes (`mail:read`, `mail:draft`, `mail:send`, `mail:organize`, `jobs:read`, `jobs:write`, `discord:send`, `reminders`, `admin`). The extension uses a key too: job data (`/api/posts` and the other collections) needs `jobs:read` to read and `jobs:write` to store. A key can also be limited to certain accounts, given a daily send cap, and given allow or block recipient rules. One switch pauses all sending. Every action goes to an audit log. Google tokens are encrypted outside the repo, and agents never see them. Setup: `docs/GMAIL_SETUP.md` (sections 6-7 for alerts and backups; **Security** for what is encrypted and how to run on a VM). Agent and automation reference: `docs/AGENTS_MCP.md`.

### E. Network: LinkedIn contacts, sent requests and follow-ups

Replaces a bookmarks folder of profile links that never get revisited. Plan and later parts: `docs/plans/network/README.md`.

- **Save a profile**: on any `linkedin.com/in/<id>/` page the **Network** tab shows the person's profile id, name, headline and current company, read from the page and editable. **Save** stores them; **Save + request sent** also marks that you sent a connection request. If LinkedIn already shows "Pending" or "1st", the panel says so and offers the matching stage.
- **Details and the post to discuss** (2026-11-23): "This profile" has a **Post to discuss** box (paste the post link) and **To discuss** (what you want to talk about); ticking **recruiter** adds **Hiring for**, **Location**, **Email**, **Phone**. The contact card shows them (post link opens, email is a mailto link), plus **created** and **updated** with day and time and the stage dates (saved, request, connected, ...). **edit** on a card changes every field; emptying a box clears it.
- **Company box and several people at one company** (2026-11-23): the company input suggests companies you already used (one entry per company: "Acme Pvt Ltd" and "ACME" count as one), and a **last: <company>** chip fills the company you saved most recently. When the typed company has saved people, "This profile" lists them with their stage and their post links; **use** fills **Post to discuss** with one click, so a job link pasted once serves every recruiter there. A card without a company has an **Add company** box. **All contacts** filters by company (with counts, and "no company"). On a profile you saved before, "This profile" starts with **Saved <day, time> · <stage>**; **Unsave** (then **Really unsave**) removes the person.
- **Track recruiters from job posts**: every post card on the Posts tab whose author is a person has **Request sent**. It stores the author as a contact at stage *requested*, with the post as the source, so you remember to message them once they accept.
- **Daily review** on `linkedin.com/mynetwork/invite-connect/connections/`: the tab reads the connection cards already on screen (newest first is LinkedIn's default) and merges them. People you tracked as *requested* or *saved* become *connected* with LinkedIn's "Connected on" date; people who connected since the last review are added as new contacts (the first review goes back 14 days, later ones to the day before the newest connection a review stored). Older connections are counted, not stored, so years of contacts never flood the list. It never scrolls the page; scroll yourself and press **Read again** to see further down.
- **Follow up** list: *accepted your request* (send a message), *new connections* (message or **Dismiss**), then requests still waiting, oldest first with "sent 9d ago" (red after 7 days). One button moves each person on.
- **All contacts**: stage chips with counts (saved, requested, connected, messaged, replied), recruiters only, free-text search, stage menu (any stage by hand), recruiter tick, edit name/company/headline, notes, delete, JSON export.
- One row per person (`li:<profile id>`), however you reach them: saving again from a post or the profile merges, never duplicates, and never moves a stage backwards.
- Lightweight: no timers, alarms or background work. The tab reads the open profile or connections page only when the tab's URL or load state changes (plus one re-check 2 s later if the connections list had not rendered yet), never scrolls LinkedIn, and checks the storage server once when opened.

Not built yet (next parts, `docs/plans/network/README.md`): 5B a check-later list for any job link (Google Forms, careers pages, LinkedIn jobs) on a new **Later** tab, 5C fixing the profile reader (headline, company and "Pending" were missed on the first live profile), then referral matching against saved JDs.

---

## Status

| Area | State as of 2026-11-13 |
| --- | --- |
| Build, type check, unit tests | Type check, build and `npm test` (242 tests on 2026-12-20, incl. moving old browser data, server round trip, Gmail broker, job-data API keys, alerts and backups, Network contacts, scheduled mail and follow-ups, mail text clean-up, nested reply quotes) pass (2026-11-27); it needs **Node 22.5+** (`node:sqlite`, jsdom) and fails to start on Node 18 |
| Local SQLite server | Built and tested (unit + smoke). `npm run server` |
| Loaded in Chrome | **Working and verified.** Loaded in Chrome by Ayush; side panel, extraction runs, and storage all operational with no uncaught console errors. |
| LinkedIn extraction on a live page | **Working on content search.** The store grew from 37 to 239, then to **714 posts across three searches** (MERN, React, RAG) on 2026-11-13 with URL deduplication (`searchIds`) and stale server restart guards functioning properly. Still open: post permalink extraction on pages without explicit post links (see Known limits); not yet tested on feed. |
| WhatsApp group extraction | **Built 2026-11-13, not yet tried on a live page.** Written from WhatsApp Web's known markup (`data-id`, `data-pre-plain-text`, `span.selectable-text`); 20 unit tests on synthetic markup. First live run: `docs/LIVE_TEST.md` 2c, with Diagnose chat |
| Greenhouse / Lever / Workday adapters | **Not yet verified** against real postings; written from each platform's known field ids |
| Backend / sync | Not started (Phase 2) |
| Gmail broker + MCP for AI agents | **Built and wired in 2026-11-17, not yet tried with a real Google account.** Multi-account connect / reconnect / disconnect dashboard at `/app`, REST `/api/mail/*`, MCP `/mcp`, new-mail watches with event feed, SSE stream and signed webhooks, per-key scopes/accounts/caps/recipient rules, audit log. 18 tests run it end to end against a fake Google (`tests/mail.test.ts`); a boot smoke test passed. First live run: `docs/GMAIL_SETUP.md`. Since 2026-11-21 job-data routes need an API key (`jobs:read`/`jobs:write`), pasted in the extension under Settings > Storage; tested against the server in `tests/mail.test.ts`, not yet with the extension loaded in Chrome |
| Network tab (contacts, sent requests, follow-ups) | **Built 2026-11-22, not yet tried in Chrome.** Profile reading is written from LinkedIn's usual profile markup with class-free fallbacks; no saved profile page sample yet. The connections-page reader was checked on 2026-11-22 against a saved copy of the page (all 360 people read with name, headline and date). First live run: `docs/LIVE_TEST.md` 2d |
| AI features | Hooks only, no model wired (Phase 3) |

---

## Setup

Requirements: Node 22.13+ (built with Node 24; `package.json` `engines`), npm, Chrome 114+ (side panel API).

```bash
cd projects/job-hunt-extension
npm install
npm run server     # local SQLite storage server on http://127.0.0.1:4777 (keep it running); Gmail dashboard at /app
npm start          # the same server; what a container runs (../infra/temp-box, see Running on a server)
npm run keys -- list   # API keys (extension and agents): list | create <name> --scopes a,b | revoke <id>
npm run keys -- create extension --scopes jobs:read,jobs:write   # the key the extension needs (Settings > Storage)
npm run backup -- list # encrypted backups: list | now | decrypt <file.sqlite.enc> <out.sqlite>
npm run discord -- status # Discord webhook: set (URL on stdin) | status | test ["message"] | remove
npm run discord -- bot-status # Discord bot: set-bot (token, user id[, channel id] on stdin) | commands | bot-status | bot-test | remove-bot
npm run ai -- status     # AI (Claude Haiku): set (key on stdin) | status | test | remove
npm run dev        # writes dist/ and keeps it updated with HMR
npm run build      # type-check + production build into dist/
npm run typecheck  # tsc --noEmit only
npm test           # vitest (jsdom for extension code, node for the server)
npm run test:watch
```

The dev server uses port 5174 (`vite.config.ts`); change it there if the port is taken. The storage server uses port 4777 (`PORT` env var) and writes to `server/data/jobhunt.sqlite` (`JOBHUNT_DB` env var). Its database is Node's built-in `node:sqlite` (Node 22.13+ or 24); its npm packages are the MCP SDK and the Anthropic SDK (AI, optional at run time).

## Loading in Chrome

1. Run `npm run build` (or `npm run dev`).
2. Open `chrome://extensions`, turn on **Developer mode**.
3. **Load unpacked** and pick the `dist/` folder.
4. Click the toolbar icon on any tab. The side panel opens. It switches to the Network tab automatically on a LinkedIn profile or My Network page, to Posts on other LinkedIn pages, to WhatsApp on web.whatsapp.com, and to Autofill on a supported ATS host.
5. The storage server (the only place job data is kept) needs an API key. Run `npm run keys -- create extension --scopes jobs:read,jobs:write` (or create it in the dashboard at `http://127.0.0.1:4777/app`, **API keys**), paste the `jh_...` key in **Settings > Storage > API key**, press **Save**, then **Test connection**. Without it the Posts and WhatsApp tabs show a red banner saying the key is missing.

After a production build or any change to `manifest.config.ts`, press the reload icon on the extension card. In dev mode, content scripts and the panel reload on save, but a tab that was open before the extension loaded still needs a page reload (the panel tells you when that is the case).

---

## Candidate profile

The profile is a JSON document validated by `profile/profile.schema.ts` (Zod). It is the canonical shape every ATS adapter maps onto, so adding a new form never changes the profile.

1. Copy `profile/profile.example.json` to `profile/profile.json` and fill it in. `profile/profile.json` is **git-ignored**; it holds personal data (phone, salary).
2. Side panel > **Profile** > **Import JSON** and pick the file, or **Edit JSON** and paste. Validation errors are listed field by field.
3. **Export** downloads the stored copy; **Load example** loads the fake example to see the shape.

Shape summary (see the example file for a full document):

| Section | Fields |
| --- | --- |
| `identity` | firstName, lastName, fullName, preferredName |
| `contact` | email, phone (digits only), phoneCountryCode ("91"), phoneCountry ("IN") |
| `location` | addressLine1/2, city, state, postalCode, country, countryCode |
| `links` | linkedin, github, portfolio, other[] |
| `workAuthorization` | country, authorized, requiresSponsorship, willingToRelocate, noticePeriod |
| `compensation` | currency, current, expected |
| `education[]` | university, institution, degree, field, startDate (YYYY-MM), endDate, gpa, location |
| `experience[]` | company, title, location, startDate, endDate, current, employmentType, description |
| `skills[]` | free strings |
| `answers` | map of slug to answer for recurring questions: howDidYouHear, previousWorker, gender, pronouns, whyLeaving, ... |
| `meta` | label, updatedAt, source |

Order `experience` and `education` most recent first; adapters fill the first entry. `university` is the degree-granting body; `institution` is the campus, used only when a form has a separate field for it.

The profile for Brijesh was transcribed by hand from `Downloads/resume/04_Source_Files/Profile_Handoffs/Brijesh_Kushwaha_Profile_Handoff_Latest.md` (dated 2026-11-07). That handoff is prose, not structured data, which is why the extension reads a JSON file rather than the handoff itself.

---

## Using the extension

### LinkedIn

1. Open the feed or a content search (`linkedin.com/search/results/content/?keywords=...`).
2. Side panel > **Posts**. Type the number of posts to capture (default 200, remembered) and press **Extract**: it starts from the top of the results, scrolls with a random pause between scrolls, and stores every batch as it goes. Progress shows "Captured N of M. Next scroll in 4.2 s". **Stop** at any time; everything captured so far is already stored.
3. Press **More (+20)** to capture the next 20 posts not yet captured on this page. It continues from where the last Extract or More stopped (the page remembers what it sent until its URL changes or the tab reloads), so pressing More repeatedly walks down the results. Pressing **Extract** again starts from the top.
4. A run ends when it has its count, nothing new loads after three scrolls, or you stop it. The final status line says which.
5. Review on the Posts tab. The panel shows counts, not cards: the stored totals, a count next to every contact, status and search filter option, and how many posts match the current filters. Tick **show posts** to list the matching cards (needed for **Request sent** and per-post status); exports and **Delete shown** work on the matching posts either way. Posts matching an exclude keyword are hidden by default (untick "hide excluded" to see them). Links are shown open on each card; the contact filter finds posts with a link but no email. The search menu (shown once a search is stored) narrows the list to posts one search found; **open search** opens that search on LinkedIn again.

### Network

1. Open a LinkedIn profile. Side panel > **Network** (it opens by itself). Check the name, headline and company in "This profile" and fix any that are wrong. Tick **recruiter** if needed (it is pre-ticked when the headline mentions recruiting, talent, hiring or HR). Paste the post you want to discuss into **Post to discuss** and write what about in **To discuss**; for a recruiter also fill **Hiring for**, **Location**, **Email**, **Phone** if you know them. All optional.
2. Press **Save + request sent** if you sent (or are about to send) a connection request, else **Save**. The profile then shows as a contact card with its stage.
3. On the Posts tab, press **Request sent** on a recruiter's post after you send them a request from LinkedIn. The author lands in Network as *requested*, linked to the post.
4. Each day, open your connections (`linkedin.com/mynetwork/invite-connect/connections/`, or the **open your connections** link at the top of the Network tab). The tab reads the cards on screen and says how many accepted your request, how many are new, and how many it left alone. Scroll down yourself and press **Read again** if you have not reviewed for a while.
5. **Follow up** then lists who accepted your request, new connections, and who has not accepted yet. Press **Messaged** after you write to someone, **Dismiss** on a new connection you will not message, **Accepted** if you see an accept somewhere else. Opening an accepted person's profile also offers **Mark connected** when LinkedIn shows "1st".

### WhatsApp

1. Open `https://web.whatsapp.com/`, log in, and **reload the tab** once after installing or reloading the extension.
2. Click a job group. Side panel > **WhatsApp** shows "Chat: <group> · N messages loaded".
3. Set **job posts** (how many to keep, default 100) and **back N days** (default 30, 0 = no limit), press **Extract**. The chat scrolls up by itself; progress shows "Captured 12 of 100 job posts, 340 messages read, back to 02/11/2026". **Stop** at any time; everything captured so far is stored.
4. **More (+50)** continues further back in the same chat. Opening another group and pressing Extract or More starts that group from its newest message.
5. Repeat for each group. A post forwarded into several groups shows once, with "also in N other groups".
6. Review on the WhatsApp tab. Type your years of experience in **my years** to hide posts that ask for more. Click a phone's **chat** link to open a WhatsApp chat with the recruiter, or **Email** for a mailto draft.

### Autofill

1. Open an application page on a supported host (listed in `manifest.config.ts` under `ATS_HOSTS`).
2. Side panel > **Autofill**. It shows the detected adapter and visible field count.
3. Tick **only fill empty fields** (default on) and **highlight filled fields** (default on).
4. **Fill this page**. Read the report. On Workday repeat on each step (My Information, My Experience, Application Questions).
5. Review every field on the page before submitting. The extension never submits.

### Log

Applications appear here after autofill, or add one by URL. Status values: draft, applied, screening, interview, offer, rejected, withdrawn. Export as JSON.

---

## Settings reference

| Setting | Default | Effect |
| --- | --- | --- |
| Include keywords | hiring, node.js, nodejs, react, full stack, backend, mern, immediate joiner, bengaluru, bangalore | Case-insensitive phrase match against post text + author headline. Hits are shown as chips and usable as filters |
| Exclude keywords | open to work, looking for a job | Matching posts are stored but hidden by default |
| Store only posts that hit an include keyword | off | When on, the background drops non-matching new LinkedIn and WhatsApp posts instead of storing them |
| Posts to capture per Extract | 200 | Also the number box on the Posts tab, which saves back here |
| Posts to capture per More press | 20 | Next N posts not yet captured on the page |
| Pause between scrolls, at least / at most (s) | 3 / 7 | A random time in this range before each scroll, so the pace looks like reading. Raise it for long runs |
| Wait for new posts after each scroll, at most (ms) | 1500 | How long to wait for LinkedIn to render more posts after a scroll |
| Scroll to load more | on | Off = capture only what is already on screen |
| Click "...more" | on | Expand truncated posts before capture. Never clicks toggles inside `SEL.fullTextInDom` (current content search: full text is already in the page). Other clicks are spaced 0.4-1.2 s apart |
| WhatsApp: job posts per Extract | 100 | Also the number box on the WhatsApp tab. Counts job posts kept, not messages read |
| WhatsApp: job posts per More press | 50 | Next N job posts further back in the open chat |
| WhatsApp: stop at messages older than (days) | 30 | Also the "back N days" box on the WhatsApp tab. 0 = read back as far as WhatsApp Web has |
| WhatsApp: pause between scrolls, at least / at most (s) | 1.5 / 4 | Random pause before each scroll up |
| WhatsApp: wait for older messages (ms) | 3000 | How long to wait for WhatsApp to load older messages after a scroll up |
| WhatsApp: store only job-like messages | on | Off = store every text message (greetings too) |
| WhatsApp: scroll up / click "Read more" | on / on | Off = only what is loaded / truncated text |
| Only fill empty fields | on | Autofill never overwrites a value |
| Highlight filled fields | on | Green outline for 4 seconds |

Saving settings re-tags every stored post with the new keyword lists.

---

## Data model and storage

All job data (posts, searches, WhatsApp posts, contacts, applications, fill reports) lives in one place: the SQLite file `jobhunt.sqlite`, since 2026-12-15 on the temp box at `https://jobhunt.brijeshhq.com` (see [Running on a server](#running-on-a-server)); a local `npm run server` on `http://127.0.0.1:4777` still works but must not run with the same `secrets.sqlite` as the box. There is no browser storage mode (removed 2026-11-22). Only the profile and the settings (which hold the server URL and API key, so they cannot live behind the server) stay in `chrome.storage.local`.

**Moving old browser data.** If the removed browser mode left rows in `chrome.storage.local` (keys `collection:posts`, `collection:searches`, `collection:whatsappPosts`, `collection:contacts`, `collection:applications`, `collection:fillReports`), Settings > Storage shows how many and a **Move to server** button (`src/shared/moveToServer.ts`). It checks the server and key first, then per collection: rows the server lacks are added; searches the server has only widen first/last seen; posts the server has are merged with `mergePost` (longer text, all emails and search ids, earliest capturedAt, latest lastSeenAt), keeping the server's status and notes unless the server still has `new` / no notes; other collections only add missing rows. Moved posts are re-tagged with the current keywords. The browser copy of a collection is deleted only after the server accepted it.

**Server only.** The extension never caches posts in the browser; every read and write goes to the server. The background writes captured posts, the panel reads them, and a `DATA_CHANGED` runtime message tells the panel to refetch after any write. If the server is down, the Posts tab shows a red banner and **Extract** refuses to start, so nothing is silently lost. Browse the file with any SQLite client; two views make it readable without JSON functions:

```sql
SELECT author, posted_at, emails, status, substr(text, 1, 80) FROM posts ORDER BY posted_at DESC;
SELECT author, profile_url, post_url, url_kind, posted_at, posted_at_approx, captured_at, last_seen_at, source_urls FROM posts;
SELECT keywords, posts, first_seen_at, last_seen_at, url FROM searches ORDER BY last_seen_at DESC;
SELECT company, status, url FROM applications;
SELECT name, company, stage, recruiter, topic, post_url, hiring_for, email, created, saved_at, updated_at, profile_url FROM contacts ORDER BY updated_at DESC;
SELECT chat, sender, sender_phone, posted_at, exp_min, exp_max, emails, phones, times_seen, chats, substr(text, 1, 80) FROM whatsapp_posts ORDER BY posted_at DESC;
```

Schema: one `documents(collection, id, data JSON, created_at, updated_at)` table plus the `posts`, `searches`, `whatsapp_posts`, `contacts` and `applications` views (`server/store.mjs`). The `posts`, `searches`, `whatsapp_posts` and `contacts` views are dropped and recreated on every server start, so new columns appear after a restart (restart the server once to get `whatsapp_posts`). Routes are listed in `server/app.mjs`: `GET/PUT/DELETE /api/:collection/:id`, `GET/DELETE /api/:collection`, `POST /api/:collection/bulk`, `POST /api/:collection/bulk-delete`, `GET /health`. Every `/api/:collection` route needs `Authorization: Bearer jh_...` with `jobs:read` (GET) or `jobs:write` (changes); the extension sends `settings.storage.apiKey`. `GET /health` stays open and reports `key: missing | unknown | no-jobs-scope | read-only | ok`, adding `db` and `counts` only for a key with `jobs:read`. Reading saved page samples (`GET /samples...`) needs `jobs:read` too (since 2026-12-11): a browser tab uses the dashboard login, and without one gets a page linking to `/app` and back; saving or deleting one needs `jobs:write`. Sample responses carry `cache-control: private, no-store`. Unexpected errors (500) show their text only to a caller with a valid key or login. In a browser tab, `/api/posts` works while you are logged in to the dashboard. Collections: `posts` (LinkedIn), `searches` (LinkedIn search/feed URLs, one row each), `whatsappPosts` (WhatsApp groups, kept apart from LinkedIn), `contacts` (Network tab people), `applications`, `fillReports`. The server binds to 127.0.0.1 by default; see [Running on a server](#running-on-a-server) for the one exception.

### Running on a server

The server can run on the temp box (`../infra/temp-box`: Cloudflare Tunnel → Caddy → the `jobhunt` container) at `https://jobhunt.brijeshhq.com`, for one user. Runbook, security findings and what is still open: [`docs/plans/server-deploy/README.md`](docs/plans/server-deploy/README.md). What the code enforces:

- Any `HOST` other than `127.0.0.1`/`localhost`/`::1` makes it a server deployment, and `server/index.mjs` refuses to start until `deploymentProblems()` (`server/config.mjs`) is empty: the master key must come from `JOBHUNT_MASTER_KEY` or `JOBHUNT_MASTER_KEY_FILE` (never a `master.key` next to `secrets.sqlite`), `JOBHUNT_EXTENSION_ORIGINS` must list exact `chrome-extension://<id>` origins without `*`, and `PUBLIC_URL` must be `https://` (so the session cookie is `Secure`).
- In the container `HOST=0.0.0.0` with no published ports; only Caddy reaches it. It runs as uid 1000 with `server/data` and the secrets folder on volumes, and reads only its own env file (Infisical prod `/jobhunt`), never the box's shared `env/secrets.env`.
- `.dockerignore` keeps `.env`, `server/data`, `node_modules` and `profile/profile.json` out of any image.
- Never run the laptop server and the box with the same `secrets.sqlite`: both would send the same scheduled mail.

**Page samples** are files, not database rows: `server/data/samples/<id>.html` (full page, scripts disabled) and `<id>.json` (url, time, note, id scan, inventories). Override the folder with `JOBHUNT_SAMPLES`. Routes: `GET /samples` (browser index), `GET /samples.json`, `POST /samples` (body `{ meta, html }`), `GET /samples/:id.html` (served with a Content-Security-Policy that blocks all scripts), `GET /samples/:id.json`, `DELETE /samples/:id` (`server/samples.mjs`).

Browser keys: `value:profile`, `value:settings`. The `collection:*` keys only exist until **Move to server** empties them.

Types are in `src/shared/types.ts`. `ExtractedPost` fields: id (`activity:<n>`, `ugcPost:<n>`, or `text:<hash>` when the page shows no post id), url, urlKind (`post`, `author-activity`, `search`), postedAtApprox, author {name, headline, profileUrl}, text, emails[], links[], postedAt (ISO), postedAtLabel ("3d"), capturedAt (first time an extraction saw it), lastSeenAt (latest time), searchIds[] (every search or feed page that showed it, oldest first, as ids in `searches`; [0] is where it was first captured), matchedKeywords[], excludedBy[], status, notes. Posts stored before 2026-11-13 have no lastSeenAt until seen again (exports and the `posts` view fall back to capturedAt).

**Searches.** A search URL is long and the same for every post the search finds (on 2026-11-13, 239 posts repeated 2 URLs 479 times, a fifth of the database), so each search or feed page is stored once in the `searches` collection as a `SearchPage`: id (`search:<hash>` of the URL), url (with per-visit params such as `sid` and `origin` removed and the rest sorted, so the same search always gets the same id; opening it runs the search again), keywords (the decoded query, missing on the feed), firstSeenAt, lastSeenAt. The content script sends the page URL with each batch (`POSTS_CAPTURED.pageUrl`) and posts carry only `searchIds`. Posts stored earlier hold `sourceUrl`/`sourceUrls` strings instead; the first capture after this change moves every such URL into `searches` and drops the strings (all stored posts in one go). Until then, exports, the search filter and the `posts` view read the old fields. Code: `src/shared/searches.ts`.

`Contact` fields (Network tab, `contacts` collection, `src/shared/contacts.ts`): id (`li:<slug>`, the public profile id from `/in/<slug>/`, decoded and lower-cased; LinkedIn's case-sensitive `ACoA...` ids keep their case), slug, profileUrl (canonical `https://www.linkedin.com/in/<slug>/`), name, headline, company (the profile's "Current company", else guessed from the headline: "Talent Partner at Acme | ..." -> Acme), recruiter (tick; defaults from the headline), stage (`saved`, `requested`, `connected`, `messaged`, `replied`), savedAt/requestedAt/connectedAt/messagedAt/repliedAt (first time each stage was reached; connectedAt from the review is LinkedIn's "Connected on" day at 12:00 UTC), dismissedAt (Dismiss pressed on a new connection: hidden from Follow up), sources[] ({kind: `profile`/`post`/`connections`, url?, postId?, at}, newest 20, no repeats), notes, createdAt (first stored; rows from before 2026-11-23 have none and show savedAt), postUrl (the post to discuss, cleaned by `cleanLink` in `src/shared/utils/url.ts`: no `#hash` or tracking params, LinkedIn links without query, Glassdoor links keep only `jl` and Indeed links only `jk`; **Request sent** on a post fills it), topic, email, phone, hiringFor, location, updatedAt. The `contacts` SQL view has these as `created`, `post_url`, `topic`, `email`, `phone`, `hiring_for`, `location`, next to `saved_at` and the row's `created_at` / `updated_at`. Moving a contact to an earlier stage with the stage menu clears the dates of the later stages. Companies are grouped by `companyKey` (lower case, punctuation and Pvt/Private/Ltd/Limited/Inc/LLC/LLP/Corp/Co/PLC/GmbH dropped). Saving the same person again merges: fresh name/headline/company and fresh non-empty typed details win (stored details stay when the update has none, so the connections review never wipes them), createdAt keeps the earliest, the stage is the further one, stage times keep the earliest, notes and the recruiter tick stay. Automatic stage changes never go backwards; the stage menu can set any stage.

`WhatsAppPost` fields: id (`wa:<hash>` of the first 300 letters/digits of the text, so the same text in several groups is one row), text, emails[], phones[] (`+917087706624` form), links[], experience {min, max?} (missing when the post states none; several roles give the lowest min), chat, sender {name, phone?} and postedAt (all three from the earliest sighting), sightings[] ({messageId (WhatsApp's data-id), chat, chatId, sender, senderPhone?, postedAt?, forwarded?}, earliest first, at most 50), capturedAt, lastSeenAt, matchedKeywords[], excludedBy[], status, notes. Keyword tags use the same include/exclude lists as LinkedIn, matched against the text.

**Re-running extraction** on the same or a different search never duplicates a post that keeps its id: it updates text (longest wins), links, lastSeenAt and searchIds, and keeps status, notes, capturedAt and searchIds[0]. CSV/JSON exports contain every field above with the search URLs written out again (`sourceUrl`, `sourceUrls` resolved from `searchIds`), which is what another tool or AI needs to review posts. `GET /api/posts` returns posts with `searchIds`; `GET /api/searches` returns the URLs, and the `posts` SQL view joins them (`source_url`, `source_urls`, `search_ids`).

The storage API is the `Repository<T>` interface (`get/list/put/putMany/remove/removeMany/clear/subscribe`) and `ValueStore<T>`. `ApiRepository` implements it over the server routes, and `ServerRepository` (in `src/shared/storage/index.ts`) wraps it with the server URL and key from Settings and the change notifications. `LocalRepository` (chrome.storage) is used only to read and clear data left by the removed browser mode. Call sites only ever see `postsRepo`, `searchesRepo`, `whatsappRepo`, `contactsRepo`, `applicationsRepo`, `fillReportsRepo`. Phase 2 points `ApiRepository` at a remote backend with the same routes plus auth.

---

## Architecture

Three contexts, strict separation:

| Context | Runs in | Touches storage | Talks to |
| --- | --- | --- | --- |
| LinkedIn content script | linkedin.com tab | no | background (`POSTS_CAPTURED`), side panel (`LINKEDIN_EXTRACT_PROGRESS`); answers `LINKEDIN_PROFILE_READ` and `LINKEDIN_CONNECTIONS_READ` (reads only) |
| WhatsApp content script | web.whatsapp.com tab | no | background (`WHATSAPP_CAPTURED`), side panel (`WHATSAPP_EXTRACT_PROGRESS`); reads and scrolls only |
| Autofill content script | ATS tab | no | answers the side panel (`AUTOFILL_DETECT`, `AUTOFILL_RUN`) |
| Background service worker | extension | yes | merges captured LinkedIn and WhatsApp posts into storage |
| Side panel (React) | extension page | yes | sends commands to content scripts via `chrome.tabs.sendMessage` |
| Local storage server | Node process on the laptop | owns the SQLite file | answers HTTP from background and panel (server mode) |
| Gmail broker (same server) | Node process on the laptop | owns `secrets.sqlite` outside the repo | Google OAuth and Gmail API; agents via `/mcp` and `/api/mail/*` with API keys; dashboard `/app`; polls Gmail for watches |

Design rules:

- Content scripts never touch storage, so the backend can change without touching page code.
- The background owns every write that can happen while the panel is closed.
- The panel subscribes to storage changes, so the list updates live while extraction streams in.
- Every third-party selector lives in exactly one file per site (`src/content/linkedin/selectors.ts`, `src/content/whatsapp/selectors.ts`).
- Adapters are data; setters mutate; the engine orchestrates. No layer reaches across.

Stack: Vite 7, `@crxjs/vite-plugin` 2 (bundles MV3 entries, HMR), TypeScript strict, React 19 (side panel only), Zod 4 (profile validation), Vitest + jsdom.

---

## Folder structure

```
job-hunt-extension/
├── manifest.config.ts            typed MV3 manifest; ATS_HOSTS and LINKEDIN_HOSTS lists
├── vite.config.ts / vitest.config.ts / tsconfig.json
├── package.json
├── .gitignore                    excludes dist/, node_modules/, profile/profile.json
├── README.md                     this file (source of truth)
├── CLAUDE.md                     pointer for Claude Code sessions to the rules below
├── profile/
│   ├── profile.schema.ts         Zod schema, Profile type, parseProfile(), profileDerived helpers
│   ├── profile.example.json      committed, fake data
│   └── profile.json              real, git-ignored
├── server/                       local storage server + Gmail broker
│   ├── index.mjs                 entry: npm run server, port 4777; builds everything, prints first admin key
│   ├── app.mjs                   job-data HTTP routes, CORS, Host/Origin guard; hands broker paths to routes.mjs
│   ├── store.mjs                 SQLite documents table + posts/searches/whatsapp_posts/applications views
│   ├── samples.mjs               page sample files + browser index
│   ├── config.mjs                Gmail broker: env settings, secrets folder
│   ├── crypto.mjs                Gmail broker: token encryption, master key (env / file / systemd credential), derived keys, file encryption, hashing
│   ├── secrets.mjs               Gmail broker: secrets.sqlite (accounts, API keys, sessions, audit, watches, mail events, sealed values, settings, scheduled mail + log, notifications)
│   ├── auth.mjs                  Gmail broker: API keys, scopes, Host/Origin checks, dashboard cookie
│   ├── http.mjs                  shared send/readJson/redirect helpers
│   ├── mail.mjs                  Gmail broker: every mail action + policy (scope, account, cap, recipients, audit)
│   ├── watch.mjs                 Gmail broker: polls Gmail history, matches watches, events, webhooks, live subscribers; mail_queue for the new-mail consumers (retries)
│   ├── mail-alerts.mjs           important new mail to a Discord reminder: job rules, then AI; Draft reply (draft only), Mute sender
│   ├── job-links.mjs             Check <company> after an application, interview prep, assessment deadlines (from the log and mail alerts)
│   ├── delivery.mjs              nags and digests to Discord (bot or webhook), last delivery, Telegram alert after 3 failures; 9:00 / 20:00 digests
│   ├── alerts.mjs                health alerts: failing/stale/needs-reconnect accounts, failed backups; once per problem + recovery
│   ├── telegram.mjs              send-only Telegram bot (sealed token, plain text; a chat or forum topic per channel)
│   ├── notify.mjs                notifications by channel (health, sent, replies, failures): stored, then sent to Telegram
│   ├── schedule.mjs              scheduled mail + follow-ups: timer, reply/bounce/auto-reply detection, retries, log
│   ├── contacted.mjs             contacted index: who each account wrote to / heard from (own sends, watcher, Sent-folder backfill)
│   ├── backup.mjs                daily encrypted VACUUM INTO backups of both SQLite files, keep newest N
│   ├── attachments.mjs           uploaded attachments stored once per name + content (id att_<16 hex>), with details
│   ├── attach-cli.mjs            npm run attach -- <file>: upload with resume-library details, print the att_ id
│   ├── applog.mjs                the one job-search log and its standard (events, statuses): sends, scheduling, replies, extension applications, manual rows, imports
│   ├── log-cli.mjs               npm run log -- import <file.jsonl> | search
│   ├── offsite.mjs               offsite copy of backups and data files to S3 / Cloudflare R2 (SigV4, encrypted)
│   ├── backup-cli.mjs            npm run backup: list / now / decrypt
│   ├── discord.mjs               send-only Discord webhook for agents (sealed URL, scope discord:send, no pings, audited)
│   ├── discord-cli.mjs           npm run discord: set (stdin) / status / test / remove
│   ├── reminders.mjs             reminders that nag in Discord until you act (30 s ticker, quiet hours, repeats, snooze; docs/plans/discord-bot)
│   ├── discord-bot.mjs           two-way Discord bot: /discord/interactions (Ed25519-checked, owner only), slash commands, buttons, one message per reminder
│   ├── remind-parse.mjs          /remind text to time, nag interval, repeat: fixed rules, then AI when unsure (parseWhen: one time for MCP/REST)
│   ├── reminder-api.mjs          reminders for agents: MCP tools and /api/reminders (scope reminders, audited)
│   ├── ai.mjs                    the one AI function (Claude Haiku, JSON schema, daily cap, rules-only fallback)
│   ├── ai-cli.mjs                npm run ai: set (stdin) / status / test / remove
│   ├── harden.mjs                owner-only permissions on secrets, key, databases, backups
│   ├── mcp.mjs                   Gmail broker: MCP tools at /mcp (stateless Streamable HTTP)
│   ├── routes.mjs                Gmail broker: /app, /auth/google/*, /api/admin/*, /api/mail/*, /mcp
│   ├── cli.mjs                   npm run keys: list/create/revoke API keys; mail-queue [retry]; mutes [remove]
│   ├── web/                      dashboard (index.html, app.js; plain JS, no build)
│   ├── gmail/                    Gmail broker: oauth.mjs, client.mjs (incl. history), mime.mjs, humanize.mjs (human text, Gmail-style reply quote), sanitize.mjs (allowlist for the quoted original's HTML)
│   └── data/                     git-ignored: jobhunt.sqlite, samples/
├── src/
│   ├── shared/
│   │   ├── types.ts              ExtractedPost, WhatsAppPost, Application, FillReport, Settings, DEFAULT_SETTINGS
│   │   ├── messages.ts           MessageMap, sendToTab, sendToRuntime, onMessage
│   │   ├── posts.ts              mergePost, applyKeywords, mergeCapturedPosts, rematchAllPosts (LinkedIn)
│   │   ├── contacts.ts           Network tab: profileSlug, companyFromHeadline, looksLikeRecruiter, newContact, contactFromPost, setStage, mergeContact, followUpQueue, reviewCutoff, mergeConnections (pure)
│   │   ├── searches.ts           LinkedIn search URLs: normalizeSearchUrl, searchIdOf, searchBook, legacy sourceUrl migration (pure)
│   │   ├── whatsapp.ts           mergeWhatsAppPost (sightings), mergeCapturedWhatsApp, rematchAllWhatsApp
│   │   ├── storage/              Repository.ts, LocalRepository.ts, ApiRepository.ts (HTTP), index.ts (ServerRepository, server only)
│   │   └── utils/                url.ts (cleanLink), email.ts, phone.ts, jobtext.ts (isJobPost, parseExperience), hash.ts, csv.ts, dom.ts (incl. pickPause), keywords.ts, log.ts
│   ├── background/index.ts       service worker: router, side panel behaviour
│   ├── content/
│   │   ├── linkedin/
│   │   │   ├── selectors.ts      EVERY LinkedIn selector, incl. fallback lists
│   │   │   ├── expand.ts         click "...more", scroll, "Show more results"
│   │   │   ├── parse.ts          pure DOM -> ExtractedPost (unit-tested), with fallbacks
│   │   │   ├── diagnose.ts       page structure report for fixing selectors (no text)
│   │   │   ├── profile.ts        reads a profile page (name, headline, current company, degree, Pending) for the Network tab
│   │   │   ├── connections.ts    reads the connection cards on the connections page (daily review), parseConnectedOn
│   │   │   ├── structure.ts      class-free card/author/text/time detection for the newer markup
│   │   │   ├── sample.ts         full page sample (HTML + id scan) sent to the server
│   │   │   ├── extract.ts        extraction loop: Extract / More, page session, random pause (unit-tested)
│   │   │   └── index.ts          entry: messages, wires extract.ts to chrome messaging
│   │   ├── whatsapp/
│   │   │   ├── selectors.ts      EVERY WhatsApp Web hook (data-id, data-pre-plain-text, body spans, Read more)
│   │   │   ├── parse.ts          pure DOM -> WhatsAppPost: data-id, stamp, body text with emoji, contacts, content id
│   │   │   ├── page.ts           the only page actions: click "Read more", scroll the message list up
│   │   │   ├── extract.ts        extraction loop: Extract / More, chat session, age limit (unit-tested)
│   │   │   ├── diagnose.ts       chat structure report, no text/names/numbers
│   │   │   └── index.ts          entry: messages, wires extract.ts to chrome messaging
│   │   └── autofill/
│   │       ├── adapters/         Adapter.ts (interface + locators), greenhouse.ts, lever.ts, workday.ts, index.ts (registry)
│   │       ├── setters.ts        text / select / checkbox / radio / combobox
│   │       ├── engine.ts         runFill, collectUnknownFields, labelFor
│   │       ├── ai/semanticMatch.ts   AI hook (returns [])
│   │       └── index.ts          entry: detect + run messages
│   └── sidepanel/
│       ├── index.html, main.tsx, App.tsx, styles.css
│       ├── lib/                  hooks.ts, export.ts (CSV/JSON/text/clipboard), tabs.ts, server.ts (status), samples.ts (upload)
│       ├── components/           PostCard.tsx (LinkedIn), ContactCard.tsx (Network), WhatsAppCard.tsx
│       └── pages/                PostsPage, NetworkPage, WhatsAppPage, AutofillPage, ProfilePage, LogPage, SettingsPage
├── tests/
│   ├── fixtures/linkedin-post.ts synthetic LinkedIn markup built from selectors.ts
│   ├── fixtures/whatsapp-chat.ts synthetic WhatsApp Web chat built from whatsapp/selectors.ts (fake names and numbers)
│   ├── fixtures/gmail-nested-reply.ts both MIME parts of a real Gmail-app reply three quotes deep (names and addresses replaced)
│   ├── whatsapp.test.ts          stamps, data-ids, parsing, Read more, job/experience/phone heuristics, merge, loop, diagnose privacy
│   ├── linkedin.parse.test.ts
│   ├── linkedin.structure.test.ts class-less markup fixture: cards, author, text, ids, expand, diagnose privacy
│   ├── linkedin.sample.test.ts   full page capture, scripts disabled, id scan
│   ├── autofill.engine.test.ts
│   ├── searches.test.ts          search URL ids, searches table, legacy migration, mergeCapturedPosts
│   ├── contacts.test.ts          Network: profile ids, company/recruiter guesses, stages, merge, typed details, follow-up queue, profile page reader
│   ├── url.test.ts               cleanLink: tracking params, missing scheme, LinkedIn post and job links, Glassdoor/Indeed ids
│   ├── server.test.ts            starts the real server on a random port
│   └── utils.test.ts
└── docs/
    ├── ARCHITECTURE.md
    ├── ADDING_AN_ADAPTER.md
    ├── AI_EXTENSION_POINTS.md
    ├── LIVE_TEST.md              step-by-step live test for a person or agent (Codex etc.)
    ├── plans/network/README.md   Network tab plan: decisions, parts, lightweight rules, changelog
    └── research/
        ├── llm-choice-outreach.md  Gemini vs Claude (MWAPI) for the outreach classifier: accuracy, latency, credits
        └── bench-llm-mail.mjs      the benchmark behind it (spends Gemini quota and MWAPI credit)
```

Path aliases: `@shared/*` -> `src/shared/*`, `@profile/*` -> `profile/*` (set in tsconfig, vite and vitest configs).

---

## Message bus

`src/shared/messages.ts` declares a `MessageMap` with `{ req, res }` per message. Senders and handlers are generic over it, so a typo or payload mismatch fails at compile time. `onMessage` only answers message types it has a handler for, which lets background and side panel listen on the same channel.

| Message | From -> To | Purpose |
| --- | --- | --- |
| `PING` | any | liveness check, returns where it answered |
| `LINKEDIN_EXTRACT_START` | panel -> LinkedIn content | start with `ExtractOptions` and `mode` (`fresh` = Extract, `more` = More) |
| `LINKEDIN_EXTRACT_STOP` | panel -> LinkedIn content | stop after the current round |
| `LINKEDIN_STATUS` | panel -> LinkedIn content | running flag + post count on page |
| `LINKEDIN_DIAGNOSE` | panel -> LinkedIn content | selector hit counts + structural outline of the first cards (no text), for fixing selectors |
| `LINKEDIN_SAMPLE` | panel -> LinkedIn content | full page HTML (scripts disabled) plus every post-id location; the panel POSTs it to the server's `/samples`, or downloads it if the server is down |
| `LINKEDIN_PROFILE_READ` | panel -> LinkedIn content | name, headline, current company, degree and whether the Connect button shows "Pending" on the open profile page (`content/linkedin/profile.ts`); `null` elsewhere. Reads only |
| `LINKEDIN_CONNECTIONS_READ` | panel -> LinkedIn content | the connection cards already on the connections page: slug, name, headline, "Connected on" day (`content/linkedin/connections.ts`). Never scrolls; the panel merges the rows with `mergeConnections` |
| `DATA_CHANGED` | any writer -> everyone | a collection changed; panel refetches (needed in server mode, which cannot push) |
| `LINKEDIN_EXTRACT_PROGRESS` | content -> panel | progress broadcast |
| `POSTS_CAPTURED` | content -> background | batch of parsed posts plus `pageUrl` (the search/feed page, stored once in `searches`); returns stored/dropped counts |
| `WHATSAPP_EXTRACT_START` | panel -> WhatsApp content | start with `WhatsAppExtractOptions` (`settings.whatsapp`) and `mode` (`fresh` = Extract, `more` = More) |
| `WHATSAPP_EXTRACT_STOP` | panel -> WhatsApp content | stop after the current round |
| `WHATSAPP_STATUS` | panel -> WhatsApp content | running flag, open chat name, messages loaded (polled every 4 s; WhatsApp Web has one URL for all chats) |
| `WHATSAPP_DIAGNOSE` | panel -> WhatsApp content | counts, masked data-id/stamp shapes, scroller, one message's tag outline; no text, names or numbers |
| `WHATSAPP_EXTRACT_PROGRESS` | WhatsApp content -> panel | progress broadcast |
| `WHATSAPP_CAPTURED` | WhatsApp content -> background | batch of job posts; merged into `whatsappPosts`, returns stored/dropped counts |
| `AUTOFILL_DETECT` | panel -> autofill content | adapter name + visible known fields |
| `AUTOFILL_RUN` | panel -> autofill content | profile + options; returns `FillReport` |

To add a message: add a key to `MessageMap`, a handler in the receiving context, and a sender call. Nothing else.

---

## LinkedIn extraction internals

1. The panel reads `settings.extract` (with the Posts-tab number as `maxPosts`) and sends `LINKEDIN_EXTRACT_START` with `mode` `fresh` (Extract) or `more` (More).
2. The content script runs `runExtraction()` (`extract.ts`). A page session (`id -> text length sent`) lives in the content script until the URL changes or the tab reloads. `fresh` clears it and counts up to `maxPosts`; `more` keeps it and counts only posts not in it, up to `moreBatch`. Re-sent posts (text grew) never count. Each round: `expandAll()` clicks each "...more" button (by class, by aria-label, or by button text as a fallback) that still hides text: toggles inside `SEL.fullTextInDom` (`data-testid="expandable-text-box"`/`-button`) are skipped because the full text is already in the DOM, hidden only by CSS, and LinkedIn logs every click to its tracking endpoint. The rest are clicked once each, 0.4-1.2 s apart, remembered in a WeakSet (no attribute is written to LinkedIn's DOM); `findPostCards()` returns top-level cards (nested reshares excluded), `parsePostCard()` builds an `ExtractedPost`.
3. A post is re-sent when its text grew since the last send (it was expanded). The background `mergePost` keeps the longest text, unions emails, takes the links from the parse with the longest text (so re-extracting after a parser fix replaces wrong links; a shorter parse only adds links), keeps the first captured status and notes, unions `searchIds`, and re-applies keyword tags. Before the posts, the background writes the batch's `pageUrl` to `searches` (new page, or a later lastSeenAt). Re-extracting never removes a stored post: a post whose id changes (its text changed) is stored as a new row next to the old one.
4. `scrollForMore()` scrolls the window to the bottom and scrolls the last post into view (which also scrolls an inner results container, if LinkedIn uses one), clicks any "Show more results" button (known selectors, else a button in `<main>` whose text or aria-label matches `SEL.loadMoreTextPattern`, e.g. "Show more results", "Load more posts"), and waits up to `scrollDelayMs` for growth. Growth = page height, `<main>` height or `<main>` link count went up. Before each scroll the loop pauses a random `pauseMinMs`..`pauseMaxMs` (default 3-7 s), checking Stop every 250 ms.
5. Stops on: post limit, three idle rounds with no growth, stop request, or error. Every stop reports a message to the panel.

Post id and URL come from the `data-urn` / `data-id` / `componentkey` / `data-entity-urn` attribute (`urn:li:activity:<id>`, also inside `urn:li:aggregate:(...)` wrappers). The timestamp is `Number(BigInt(id) >> 22n)` milliseconds since epoch (ids are 63 bits; the top 41 are the time).

**Fallbacks when LinkedIn renames classes** (`parse.ts`): if no card selector matches, any element whose data attribute carries a post URN is treated as a card (outermost only). If no text selector matches, the longest text block among `[class*="commentary"]`, `[class*="break-words"]`, `[class*="description"]`, `[dir="ltr"]` wins, excluding actor/social/comment blocks and the video player (`.video-js`, `vjs-*`; its control bar also has `dir="ltr"`).

**Structural fallback for the class-less markup** (`structure.ts`, patterns in `STRUCT` in `selectors.ts`). Used when neither of the above finds cards. LinkedIn's content search switched to this markup by 2026-11-12.

- **Cards:** the list whose children each have an author link (`/in/`, `/company/`, `/school/`), at least 60 characters of text, and a social button (Like/Comment/Repost/Send) or three buttons. The list with the most such children wins. Other non-overlapping lists are kept for results loaded in chunks. Comment lists inside a card and "people you may know" blocks are dropped.
- **Author:** the first profile link in the card; the name is its first text that is not a degree marker like "• 3rd+". The headline is the next header line before the time label and post body. The profile URL has its tracking query removed.
- **Time:** the first "2d", "1w", "5h", "1mo", "2 days ago" text in the card. `postedAt` is then estimated from it and `postedAtApprox` is true.
- **Body:** a `data-testid` text box if present, else the longest block made only of text markup after the time label, before the Like button, outside the author links and outside the video player. "…more" toggles inside it are skipped.
- **Id and link:** a post URN in any attribute (plain, or URL-encoded such as a group link's `highlightedUpdateUrn=urn%3Ali%3Aactivity%3A…`) or a `/posts/...-activity-<id>` link if one exists. Otherwise the id is `text:<hash>` of the author plus the first 40 letters of the text, which stays stable when "…more" expands it, and `url` points at the author's activity page (`urlKind: "author-activity"`). The panel labels that link "author's posts".
- **"…more":** besides `<button>`, small `span`/`div`/`[role=button]` elements inside `<main>` whose text is "…more" are clicked, innermost first, once each, except inside `SEL.fullTextInDom`. Checked on the 2026-11-16 content-search sample: 41 posts parsed with full text (434-1606 chars) and zero clicks.

**Diagnose page** (Posts tab) sends `LINKEDIN_DIAGNOSE` and copies a JSON report to the clipboard: which strategy found cards (`class`, `urn-attribute`, `structure`, `none`), hit counts for every selector, generic probes, which attributes carry post ids, `componentkey`/`data-testid`/role inventories, button labels, non-button "more" toggles, and an outline of the first two cards. Names, headlines and text appear only masked (lowercase letters become `x`), profile slugs as `/in/*`, so the report is safe to paste into a chat. Paste it to whoever is fixing `selectors.ts`. Full procedure in `docs/LIVE_TEST.md`.

**Save page sample** (Posts tab > Page sample) goes further: it captures the **full page HTML** and sends it to the local server, which saves `server/data/samples/<id>.html` and `<id>.json`. In the saved copy, executable scripts are turned into inert text (content kept for analysis), external script sources and iframes are removed, CSRF meta tags are dropped, and a `<base>` points at linkedin.com so the page renders. The `.json` holds every attribute, link and inline script containing a post id, `componentkey`/`data-testid`/role inventories, button labels and a notes field for ground truth such as real post links. Browse samples at `http://127.0.0.1:4777/samples` while logged in to the dashboard (`/app`) in the same browser; pages are served with scripts blocked. If the server is down the panel downloads one JSON file to Downloads instead. Samples contain other people's post text and your own LinkedIn page chrome, so they stay on the laptop (git-ignored).

---

## WhatsApp extraction internals

WhatsApp Web hashes its class names and dropped most `data-testid`s in 2023, so `src/content/whatsapp/selectors.ts` (`W`) uses the hooks WhatsApp's own copy/paste keeps stable:

| Hook | Used for |
| --- | --- |
| `#main`, `#main header` | the open chat and its name (first header text that is not the member list, "online" or "typing") |
| `data-id="false_<chat>@g.us_<msgId>_<sender>@c.us"` | one element per message (outermost carrier); `true_` = sent by you, skipped; chat id keys the session; `<sender>@c.us` gives the sender's number, `@lid` hides it |
| `data-pre-plain-text="[2:48 pm, 13/11/2026] Sender: "` | message time and sender. Day/month order: a first part above 12 means day first, a second part above 12 month first, else the browser locale (US = month first) |
| `span.selectable-text` (fallbacks in `W.body`) | the body; the longest one not inside a quoted reply |
| `<img alt="🔥">` | emoji, read as their alt text |
| text "Read more" on `[role=button]` / `.read-more-button` | clicked once, innermost element first |
| `[data-icon*="forward"]` | the sighting's `forwarded` flag |

The loop (`extract.ts`, `runWhatsAppExtraction`):

1. `expandReadMore()` clicks every new "Read more" and returns the expanded messages' data-ids, so they are re-read. Clicked toggles are kept in a WeakSet; nothing is written to WhatsApp's DOM.
2. `findMessageElements()` lists messages oldest first; the loop reads them **newest first**. Each message is parsed once per run. `parseMessage()` returns null for your own messages, system notices (no body) and media without a caption.
3. A message older than `maxAgeDays` is skipped and ends the run after this round. `isJobPost()` (40+ characters and three of: hiring/recruit, job/opening/vacancy/position, role, experience/years, CTC/LPA/salary, apply/CV/resume/JD, walk-in/interview/notice period, location/remote/WFH/WFO/hybrid, full-time/contract/internship/fresher, developer/engineer/architect/..., skills/requirements/responsibilities, an email, a phone) decides what is kept. Only kept posts count towards the run's number.
4. The chat session (`data-id -> text length sent`) lives in the content script. `fresh` clears it; `more` keeps it; opening another chat resets it. A post already sent is re-sent only if "Read more" made it longer.
5. Each batch goes to the background (`WHATSAPP_CAPTURED`), which merges by content id: same text = same row, one more sighting.
6. `loadOlder()` clicks any "older messages" button in the chat, nudges the message list (first scrollable ancestor of a message, else `W.scrollerFallbacks`) down then to the top, and waits up to `scrollDelayMs` for the oldest loaded message to change. Three scrolls with no change end the run.

**Experience** (`parseExperience` in `src/shared/utils/jobtext.ts`): the number(s) right after "Experience"/"Exp"/"YOE" ("Experience: 8+", "Exp - 2-4"), plus "N years", "N+ yrs", "N to M years" anywhere. Months ("12 months"), versions ("Node.js 18") and CTC figures are ignored. Several roles give the lowest minimum, so the **my years** filter errs towards showing a post. "Fresher" alone = 0.

**Phones** (`extractPhones` in `src/shared/utils/phone.ts`): runs of digits with spaces/dashes/brackets, not inside links or emails; +CC numbers of 10-15 digits, Indian 10-digit mobiles (6-9 first), 0-prefixed 11-digit numbers, 91-prefixed 12-digit numbers. Dates, salaries and ids do not match.

**Diagnose chat** (WhatsApp tab) copies a JSON report: counts per hook, masked data-id and stamp shapes (`false_9@g.us_X_9@c.us`, `[9:99 pm, 99/99/9999] <sender>: `), which scroller was found, how many messages parsed / had a date / looked like job posts, and a tag/attribute outline of the newest incoming message. No message text, names or numbers. Paste it to whoever fixes `selectors.ts`; procedure in `docs/LIVE_TEST.md` 2c.

---

## Autofill internals

`FieldSpec` = `{ key, label, locate(doc), value(profile), kind?, match?, typeToSearch? }`. Locators compose: `byId`, `byName`, `byAutomationId`, `byLabel(/re/)`, `byAria(/re/)`, `byQuestion(/re/)`, `firstOf(...)`.

`runFill` for each spec: locate -> value -> `resolveKind` (select, text, checkbox, radio, combobox from the element unless forced) -> setter. Outcomes: filled, skipped (with reason), unmatched. Then `collectUnknownFields` lists visible controls no spec claimed, and `semanticMatch` (AI hook) is asked for proposals, which are listed but not applied.

Setters use the native value setter plus `input`/`change` events so React-controlled inputs keep the value. Comboboxes are opened (click, or type when `typeToSearch`) and an option is clicked, matching text exact -> startsWith -> includes.

Adapter coverage:

| Adapter | Hosts | Fields |
| --- | --- | --- |
| greenhouse | boards.greenhouse.io, job-boards.greenhouse.io, job-boards.eu.greenhouse.io | name, email, phone, location, LinkedIn/GitHub/portfolio, current company, work auth, sponsorship, school/degree/discipline (react-select), how did you hear |
| lever | jobs.lever.co | full name, email, phone, current company, location, LinkedIn/GitHub/portfolio URLs, work auth, sponsorship, notice period, expected/current compensation (custom questions by label) |
| workday | *.myworkdayjobs.com, *.myworkdaysite.com | legal/preferred name, address, email, phone device type / country code / number, previous worker, first experience entry (title, company, location, current, start/end month/year, description), first education entry (school, degree, field, GPA), LinkedIn/website, work auth, sponsorship, relocate, notice period, expected salary, how did you hear. Per-tenant overrides via `TENANT_OVERRIDES` |

See `docs/ADDING_AN_ADAPTER.md` for the step-by-step.

---

## Testing

```bash
npm test
```

- `tests/linkedin.parse.test.ts`: card discovery, nested reshare exclusion, author/text/email/link/timestamp parsing, URN reading.
- `tests/linkedin.structure.test.ts`: class-less markup: three posts found among comments and a people suggestion, person and company authors, approximate dates, URN from a permalink, stable text ids, span "…more" clicks (spaced, no DOM marker), no clicks inside `expandable-text-box`, Diagnose masking.
- `tests/linkedin.sample.test.ts`: full page capture with scripts disabled and the id scan.
- `tests/whatsapp.test.ts`: data-id and stamp parsing (both date orders, am/pm, 2-digit years), chat name, message body with emoji/line breaks, quoted replies, Read more (expanded id is re-read, content id unchanged), own/system messages skipped, job-post/experience/phone heuristics, merging sightings across groups, the loop (newest first, More, age limit, chat switch, job filter off), loadOlder, and that Diagnose leaks no names, numbers or text.
- `tests/searches.test.ts`: search URL normalization (sid/origin dropped, encoding kept), stable ids, first/last seen, legacy `sourceUrl` migration, export URL resolution, and `mergeCapturedPosts` writing one search row for many posts (storage mocked in memory).
- `tests/contacts.test.ts`: profile ids from URLs (vanity lower-cased, `ACoA` ids kept), company from headline, recruiter guess, contact from a post author (company pages skipped), stages only moving forward unless forced, merging, the follow-up queue (accepted / new connections / waiting, dismissed hidden), the profile page reader on classic and class-free markup, "Connected on" date parsing, the connections page reader on markup shaped like the live page, the review cutoff, and `mergeConnections` (tracked people accept with LinkedIn's date, new ones added, older and undated only counted, a second read writes nothing), typed details (trimmed, post link cleaned, fresh values win on merge, stored ones survive, createdAt earliest with a savedAt fallback), moving a stage back clearing later dates, `companyKey` / `knownCompanies` / `companyPeers` (company spellings grouped, other people at a company and their links). Fake people only.
- `tests/url.test.ts`: `cleanLink` drops `#hash` and tracking params (Google Forms `usp`, `utm_*`, `gclid`), adds a missing https, rejects text and non-http links, strips LinkedIn queries and turns LinkedIn job links (`/jobs/view/<slug>-<id>`, `currentJobId=`) into `/jobs/view/<id>/`, keeps only `jl` on Glassdoor and `jk` on Indeed.
- `tests/server.test.ts`: real HTTP round trip for collections (including `whatsappPosts` and the `whatsapp_posts` view, `contacts` and its view, `searches` and the URL columns of the `posts` view) and the page samples API, including path-traversal rejection.
- `tests/mail.test.ts`: Gmail broker end to end over HTTP against a fake Google (`tests/fixtures/fake-google.ts`): Host/Origin guard, key and admin checks, connecting two accounts, forged OAuth state, revoked token -> needs_reauth -> reconnect, disconnect revokes, per-account key limits, reply headers (To/Cc/Re:/In-Reply-To/thread), send cap, recipient rules, pause, attachments folder escape, uploaded attachments (same name + content stored once, details, attach by id, type and scope checks, usage), the job-search log (automatic send/reply rows, thread inheritance, recruiter replies, manual rows, JSONL import dedupe, account limits), labels, watches (match once, HMAC webhook, per-key event filtering, SSE, expired history), MCP tool list per scope and calls.
- `tests/offsite.test.ts`: offsite backup: SigV4 against the AWS test vector, env config (none/all/half, https only), upload of db backups and encrypted data files to a fake S3 bucket, unchanged files skipped, changed ones re-sent, remote pruning, download and decrypt.
- `tests/schedule.test.ts`: scheduled send at its time as the scheduling key; follow-ups in the same thread with the earlier mail quoted; stopped by a reply in the thread (watcher), a colleague in a new thread (domain rule, pre-send search), you writing yourself, a bounce; not stopped by out-of-office or a free-mail neighbour; follow-up of a mail sent from Gmail; working hours; retry with backoff, permanent failure, unknown after a crash, failed reply check; pause and send late; revoked key; per-channel Telegram routing; REST and MCP.
- `tests/humanize.test.ts`: dash, markdown, smart-quote, invisible-character and hard-wrap clean-up; plain + HTML parts; Gmail-style quote under replies.
- `tests/reply-quote.test.ts`: the quoted history under a reply, parsed as a mail client would (`tests/fixtures/gmail-nested-reply.ts`): nested Gmail blockquotes kept, no `>` text in the HTML part, mailto link in every attribution, an attribution wrapped after `<` rejoined in the plain part, a plain-text-only original, hostile HTML (script, handlers, `javascript:` links, stray closing tags) cannot act or leave the quote. `tests/mail.test.ts` and `tests/schedule.test.ts` check the same through the reply API (draft and send), a scheduled reply and its follow-up.
- `tests/autofill.engine.test.ts`: fills text, select, radio, checkbox on a jsdom form; skip reasons; unmatched; unknown fields; overwrite mode; adapter host detection; unique spec keys.
- `tests/utils.test.ts`: email extraction and de-obfuscation, CSV quoting, keyword matching, doubled-label collapse, post merging.

The LinkedIn and WhatsApp fixtures are **synthetic**, built from each site's `selectors.ts`. It proves `parse.ts` works against the selectors, not that the selectors match LinkedIn today. A LinkedIn redesign will not fail tests; it shows up as zero posts captured.

---

## Roadmap

| Phase | Scope | State |
| --- | --- | --- |
| 0 | Scaffold, typed messages, storage layer, profile schema and import | done |
| 1a | LinkedIn extractor, keyword filters, review UI, export | built, unverified live |
| 1b | Autofill engine, Greenhouse and Lever adapters | built, unverified live |
| 1c | Workday adapter (multi-step, comboboxes, tenant overrides) | built, unverified live; first entry only |
| 1d | Application log, fill reports, tests, docs | done |
| 1e | WhatsApp group job posts (read-only extractor, own collection and tab, phone and experience parsing) | built, unverified live |
| 1f | Network tab: save LinkedIn profiles, track sent requests from job posts, follow-up list, daily connections review (Parts 1-3 of `docs/plans/network/README.md`) | built, unverified live; 5A contact details + post to discuss and 5A.1 company suggestions / same-company links built 2026-11-23; check-later list (5B), profile reader fix (5C) and referral matching next |
| 2 | Remote backend (Express + Mongo or keep SQLite), auth, sync. `ApiRepository` already speaks the route shape; point it at the remote URL and add auth headers in `src/shared/storage/index.ts` | not started |
| 2b | Gmail broker: several Gmail logins behind one local server, reached by AI agents over MCP (`/mcp`) or REST (`/api/mail/*`) with per-agent API keys and scopes, new-mail notifications, plus a web dashboard | built, unverified live; job-data API key + extension Settings field done 2026-11-21 |
| 3 | AI: semantic field matching, post ranking and summaries, outreach drafts, profile extraction from the handoff | hooks only |

---

## AI extension points

Documented in `docs/AI_EXTENSION_POINTS.md`. In short:

1. `src/content/autofill/ai/semanticMatch.ts`: unknown fields + profile -> proposed mappings (stub exists, wired into the report).
2. Post ranking and one-line summaries on `ExtractedPost` (after `applyKeywords` in `src/shared/posts.ts`).
3. `draftOutreach(post, profile)` behind a button on `PostCard`.
4. One-off profile extraction from the prose handoff into `profile.json`.
5. Adapter generation from a fill report's unknown fields.

Call models from the Phase 2 backend, never from the extension with a raw API key.

---

## Known limits and caveats

- **Scraping LinkedIn is against its user agreement.** Keep it manual, slow, and on your own account. Do not automate beyond a button press.
- **What LinkedIn can see** (checked live 2026-11-16): loading more results calls its pagination endpoint, the same for a manual or an extension scroll; clicking "…more" sends a tracking beacon (`/li/tscp/sct`) but no content request, which is why the extractor no longer clicks it where the text is already in the page; reading the DOM sends nothing. The safest run is: scroll the results yourself, turn off **Scroll to load more**, press **Extract**. Checked live 2026-11-16 on content search: LinkedIn keeps every loaded post on the page (84 after 32 manual scrolls, about 3 new posts per scroll, first post still present), so one Extract after a long manual scroll gets them all; the page scrolls an inner `<main>` panel, which `scrollForMore()` already reaches through `scrollIntoView` on the last post. From the linkedin.com page, `fetch("http://127.0.0.1:4777/health")` failed (blocked by Chrome), so LinkedIn's code could not reach the storage server; since 2026-11-17 the server also answers other web origins with 403 and echoes only allowed origins in CORS.
- **LinkedIn pauses search when it sees too much of it** (seen live 2026-11-22). After an Extract of 18 posts on a content search, the results page was replaced by "Our systems have detected unusual search traffic coming from your account … search activity on your account has been paused. Try again later." The extension did not see it as an error: the panel still said "Captured 18 of 18". When this appears, stop: no Extract, More or new searches on that account until LinkedIn search works again by hand, and do not reload the page to force it. Afterwards run fewer searches per day, keep the posts number small, and prefer the manual-scroll run above (scroll yourself, **Scroll to load more** off, one Extract).
- **LinkedIn markup drifts.** All selectors are in `src/content/linkedin/selectors.ts` as ordered fallback lists. Fix there only.
- **The Discord bot only receives where Discord can reach the server.** Slash commands and buttons need the public server (`https://jobhunt.brijeshhq.com/discord/interactions`); a laptop server can still post nags with the bot token, but its buttons would go to whichever server the Interactions URL names. Run reminders on one server only.
- **Mail alerts start from now, and only with a bot or an approved webhook.** Mail that arrived before, or while neither the bot nor a webhook was set, is not alerted (it still reaches the job-search log and the other consumers). The rules are tuned for job mail; a sender wrongly alerted can be muted, and one missed needs AI (`npm run ai -- set`) or a log entry for their company. Failure counts for the Telegram alert are kept in memory, so a restart starts counting again.
- **ATS adapters are unverified.** They were written from each platform's known field ids and labels. The fill report shows exactly which specs missed; tune the adapter file.
- **Workday** fills only the first education and experience entry (Workday repeats automation ids per entry). Country and phone-code prompts are long lists; if the prefix match fails, add a tenant override.
- **Pages loaded before the extension** do not have the content script. Reload the tab; the panel says so.
- **Extraction runs only while the tab is visible and the loop is active.** Switching tabs mid-run is fine; closing the tab ends it.
- **Most content-search posts have no post link in the page.** LinkedIn's class-less markup carries no post URN for ordinary posts (the 2026-11-13 run found one only on group posts). Those posts get a `text:<hash>` id, a link to the author's activity page instead of the post, and a `postedAt` estimated from "5h"-style labels (`postedAtApprox`). A page sample may show where the real link lives.
- **WhatsApp extraction is unverified live.** It was written from WhatsApp Web's known markup without a live page. If it captures nothing, use Diagnose chat (`docs/LIVE_TEST.md` 2c) and fix `src/content/whatsapp/selectors.ts`.
- **Automating WhatsApp Web is against WhatsApp's terms too.** The extension only reads and scrolls your own chats at a reading pace and never types or sends; keep runs manual, one button press at a time.
- **WhatsApp: image-only posts are skipped.** Many recruiters post a JD as an image or PDF; without a caption there is no text to keep (no OCR).
- **WhatsApp: history depth is what WhatsApp Web has.** Older messages may live only on the phone; WhatsApp then shows a button to fetch them. The loop clicks a button whose text mentions "older messages", but the phone must be online.
- **WhatsApp: senders behind LIDs** (`...@lid`, WhatsApp's phone-number privacy) have no number unless their name is one.
- **WhatsApp: the job filter is a heuristic.** A referral request with three job words passes; a terse post may not. Turn off "store only job-like messages" in Settings to keep everything.
- **Server deployment is not live-tested yet** (2026-12-11). The image was built and run locally in box mode, but the extension has not been tried against `https://jobhunt.brijeshhq.com`: `host_permissions` list only 127.0.0.1/localhost, so side-panel calls rely on CORS for the configured `JOBHUNT_EXTENSION_ORIGINS`. Opening a sample link from the side panel on the https server may show the login page first (cross-site navigation does not send the `SameSite=Strict` cookie); its "open this page again" link works once logged in.
- **Network: profile reading is unverified live.** `PROFILE` in `src/content/linkedin/selectors.ts` was written from LinkedIn's usual profile top card without a saved profile page; the name falls back to the page title and the headline to the first text after the name, and every field is editable before saving. The "Pending" and "1st" hints may be missing on the new markup. If fields are wrong, save a sample on a profile page (Posts > Save page sample) and fix `PROFILE`.
- **Network: accepts are found only when you open the connections page.** Nothing checks LinkedIn in the background (on purpose), and the review reads only the cards already loaded: someone who accepted weeks ago and is far down the list is found only after you scroll to them. The "Connected on" date is read in English only; other UI languages store new people without a date as "not stored" (tracked people still move to connected, dated today).
- **No icons** are bundled yet; Chrome shows a default.
- **Gmail broker is not yet tried with a real Google account.** The tests use a fake Google. Its secrets (Gmail refresh tokens, `master.key`, API key hashes, watches, mail events) live outside the repo in `~/.config/jobhunt` (`%LOCALAPPDATA%\jobhunt` on Windows, override with `JOBHUNT_SECRETS_DIR`), never in `server/data/`.
- **Alerts cannot report a stopped server.** If the server or the machine is off, nothing sends an alert. Alert state is in memory, so a problem that is still open after a restart alerts once more. On a VM, add an outside check (`docs/GMAIL_SETUP.md`, Security).
- **Backups need the master key.** They are encrypted with a key derived from it. Keep a copy of `master.key` apart from the backups, or a lost key loses the backups too. The job posts, audit log and mail event subjects inside the live SQLite files are protected by file permissions only; use full-disk encryption for those.
- **Gmail: "Testing" OAuth apps expire tokens after 7 days.** The account then shows *needs reconnect* and agents get 409 until you press Reconnect. Publishing the consent screen avoids it (`docs/GMAIL_SETUP.md`).
- **Scheduled mail needs the server running.** Gmail's own Schedule send works with the laptop off, but its API cannot set it, so the local server sends. A mail due while it was off goes out when it starts again, however late. Replies are noticed within one poll (60 s) and again right before each follow-up; an answer from an unrelated address in a new thread is missed unless the stop rule is `domain` and it is from their company. Out-of-office detection relies on headers and subjects (`Auto-Submitted`, "Automatic reply", "Out of office"), so an unusual auto-reply could count as a reply and stop the follow-ups (the safe direction).
- **Gmail notifications poll** every 60 s (Settings), not Gmail push, because push needs a public HTTPS endpoint. A watch reports mail that arrives after the account was connected (no backfill). Webhooks are tried once (10 s timeout); failures are recorded on the event, which stays in the feed. Events are pruned after 30 days.
- **Job data needs an API key; only `/health` stays open.** `/api/posts` and the other collections need a key with `jobs:read`/`jobs:write` (since 2026-11-21), and so does reading saved page samples (since 2026-12-11; a browser tab uses the dashboard login). `GET /health` needs none (ok and the key's state, no data without a key). Every request must carry one of the server's Host names, and a browser request must come from the server's own pages or a `chrome-extension://` origin. Other web pages get 403. The extension's key sits in `chrome.storage.local` with the other settings. The first admin key is printed once in the server terminal; treat that output as secret.

---

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Red banner "Storage server not reachable" | Run `npm run server` in the project folder and keep that terminal open. There is no browser fallback: nothing can be stored while the server is down |
| Red banner "The storage server needs an API key", "… is read-only" or "… cannot do this (… lacks the "jobs:write" scope)" | Create a key with both job scopes: `npm run keys -- create extension --scopes jobs:read,jobs:write`. Paste it in Settings > Storage > API key, press **Save**, then **Test connection**. A revoked key gives the same message as a missing one |
| "The page has not loaded the extension script" | Reload the LinkedIn/ATS tab after installing or rebuilding |
| Extract captures 0 posts | Press **Diagnose page**, paste the report to the agent. Also open DevTools on the LinkedIn tab, filter console by `[JobHunt]` |
| Posts captured but text is short | "...more" button selector changed; see `SEL.seeMoreButtons` and the text-pattern fallback in `expand.ts`. If LinkedIn starts truncating text inside `expandable-text-box` for real, remove that entry from `SEL.fullTextInDom` |
| Author missing | `SEL.authorName` / `SEL.authorLink` |
| Fill reports "dropdown did not open" | The combobox is not a button/input the setter recognises; force `kind: 'combobox'` or inspect option markup (`optionSelector` in `setters.ts`) |
| Fill reports "no option matching" | Change `match` to `includes` or adjust the profile value |
| Side panel blank | Check `chrome://extensions` > extension card > Errors; rebuild |
| WhatsApp tab says the page has not loaded the extension script | Reload the WhatsApp Web tab after installing or reloading the extension |
| WhatsApp tab says "No chat open" while a chat is open, or Extract captures 0 | Press **Diagnose chat** and paste the report to the agent; `docs/LIVE_TEST.md` 2c |
| WhatsApp run stops early with "No older messages loaded" | WhatsApp Web has no older history loaded. Click WhatsApp's own "older messages" link in the chat if shown, then **More**; raise "wait for older messages" in Settings on a slow connection |
| WhatsApp posts dated wrong by days/months | The date order guess failed. Diagnose chat shows `dayFirst`; tell the agent your WhatsApp date format |
| WhatsApp tab: "storage server is an older version without WhatsApp posts" | The server was started before this feature. Stop it (Ctrl+C) and run `npm run server` again |
| Any tab or extraction run: "The storage server at … is an older version without the "searches" collection" (or another name); Chrome Errors list showing `unknown collection` | Same cause: the running server predates a collection the extension now uses (`/health` still answers, so the banner stays green). Restart `npm run server`. A LinkedIn run stops at the first batch it cannot store, and nothing from that batch is lost: **Extract** or **More** captures those posts again |
| `whatsapp_posts` view missing in the SQLite file | Restart `npm run server`; views are created on start |
| Settings or posts vanished | Profile and settings live in `chrome.storage.local`, which is per Chrome profile and cleared when the extension is removed. Job data survives in `server/data/jobhunt.sqlite` (with encrypted daily backups). Export regularly |

---

## Rules for making changes

These apply to **every agent and every person** who edits this repository, including AI coding agents (Claude Code, Codex, Cursor, Copilot) and anyone opening a pull request.

1. **Update this README in the same change.** If you add, remove, or change a feature, setting, message, storage key, file, script, adapter, host, or limitation, edit the matching section here. Add a line to the [Change log](#change-log) with the date, what changed, and who or what made the change (person or agent name). A change without a README update is incomplete.
2. **Keep `docs/` in sync** when the change touches architecture (`ARCHITECTURE.md`), adapters (`ADDING_AN_ADAPTER.md`), or AI hooks (`AI_EXTENSION_POINTS.md`).
3. **Never commit personal data.** `profile/profile.json` stays git-ignored. Do not paste real names, phone numbers, emails, or salary figures into tests, fixtures, docs, or the example profile.
4. **Respect the layer rules.** Content scripts never touch storage. Adapters never mutate the DOM. All LinkedIn selectors go in `src/content/linkedin/selectors.ts`, all WhatsApp selectors in `src/content/whatsapp/selectors.ts`. WhatsApp posts stay in their own `whatsappPosts` collection. New ATS hosts go in `ATS_HOSTS` in `manifest.config.ts`. New messages go in `MessageMap`.
5. **Run before finishing:** `npm run typecheck`, `npm test`, `npm run build`. All three must pass. Report the results honestly; if something fails, say so.
6. **Add or update tests** for parsers, setters, engine behaviour, and utilities. If you change the LinkedIn selectors, update `tests/fixtures/linkedin-post.ts` to match.
7. **Do not widen scope silently.** Do what was asked; note anything else you noticed as a suggestion, not as a change.
8. **Do not commit or push unless asked.** Leave changes in the working tree and describe them.
9. **Prefer small, readable code with comments that explain why.** This project is also a learning codebase.
10. **When a live site breaks the extension** (LinkedIn redesign, ATS change), fix the selector or adapter file, record the date and what changed in the change log, and update the Status table.

---

## Change log

| Date | Change | By |
| --- | --- | --- |
| 2026-11-12 | Phase 1 built: scaffold (Vite 7, CRXJS 2, TS, React 19, Zod 4), typed message bus, local storage repositories, profile schema + import UI, LinkedIn extractor with full post capture, keyword tagging and filters, review/notes/status, CSV/JSON/text export, autofill engine with Greenhouse/Lever/Workday adapters, fill reports, application log, 20 unit tests, docs. Not yet verified on live sites. | Claude Fable 5.1 (Claude Code), requested by Ayush |
| 2026-11-12 | README rewritten as the full project reference; added rules for agents and contributors; added CLAUDE.md. | Claude Fable 5.1 (Claude Code), requested by Ayush |
| 2026-11-12 | Storage moved out of the browser: zero-dependency local server (`server/`, Node `node:sqlite`, `npm run server`) with SQLite file and SQL views; `ApiRepository` implemented; `SwitchingRepository` routes by Settings > Storage (default server); `DATA_CHANGED` message; server status banner and extract guard. Added **Diagnose page** (`LINKEDIN_DIAGNOSE`) and parser fallbacks (URN carriers, longest text block, first profile link) because the first live run captured nothing. Added `docs/LIVE_TEST.md` for human/agent testers. Tests: 25. | Claude Fable 5.1 (Claude Code), requested by Ayush |
| 2026-11-12 | Added **Save page sample** (`LINKEDIN_SAMPLE`, `src/content/linkedin/sample.ts`): downloads sanitized page HTML plus a scan of every post-id location, for fixing extraction against LinkedIn's new class-less markup. LIVE_TEST.md section 2b describes how to capture samples. Tests: 26. | Claude Opus 5.5 (Claude Code), requested by Ayush |
| 2026-11-13 | LinkedIn extraction: structural fallback for the class-less markup (`structure.ts`, `STRUCT` patterns): list-based card detection, author/headline/time/body without classes, URN from any attribute or permalink, else `text:<hash>` id with `urlKind` and approximate `postedAt`; span/role=button "…more" toggles. Diagnose: strategy, id-attribute and inventory sections, masked parsed fields, fixed attribute counts. Page samples now capture the full page and are saved by the server (`server/samples.mjs`, `/samples` routes, browser index) instead of downloaded. Tests: 34. | Claude Opus 5.5 (Claude Code), requested by Ayush |
| 2026-11-13 | Checked the first live extraction (37 posts in SQLite) and fixed what it showed: video posts took the video.js control bar (`dir="ltr"`, "Current Time 0:00 / Duration…") as the body, which also split one post into two ids, so the player is now excluded (`MEDIA_PLAYER` in `selectors.ts`); post URNs are read from URL-encoded attributes (group links); `/safety/go` links are unwrapped (`REDIRECT_PATHS`); group/services links and auto-linked words (B.Tech, Node.js) are dropped; `urnToDate` shifted by 23 bits instead of 22, which dated every real URN to 1998 and left `postedAt` empty. Tests: 38. | Claude Opus 5.5 (Claude Code), requested by Ayush |
| 2026-11-13 | Second live run (01:06 IST) re-saved 21 of the 37 posts under the same ids (ids stable across runs) with the new build, but old wrapped links stayed because `mergePost` unioned links. `mergePost` now takes links from the parse with the most text and unions only for shorter parses. Tests: 39. | Claude Opus 5.5 (Claude Code), requested by Ayush |
| 2026-11-13 | Posts now record `lastSeenAt` and `sourceUrls[]` (every search that showed the post; `capturedAt`/`sourceUrl` stay the first). CSV adds `urlKind`, `postedAtApprox`, `lastSeenAt`, `sourceUrls`; "Copy all details" adds capture/last-seen time and searches; SQL `posts` view adds `url_kind`, `posted_at_approx`, `posted_label`, `captured_at`, `last_seen_at`, `source_urls` and is recreated on server start. Scrolling: last post scrolled into view (inner scroll containers), "Show more results" also found by text/aria-label (`SEL.loadMoreTextPattern`), growth measured on `<main>` too. Tests: 42. | Claude Opus 5.5 (Claude Code), requested by Ayush |
| 2026-11-13 | Posts tab: number box + **Extract** (capture N from the top, saved to `settings.extract.maxPosts`) and **More (+20)** (next `moreBatch` posts not yet captured on the page); random pause between scrolls (`pauseMinMs`/`pauseMaxMs`, default 3-7 s) and new Settings fields; loop moved to `src/content/linkedin/extract.ts` (`runExtraction`, page session, `pickPause`); `LINKEDIN_EXTRACT_START` takes `mode`. Contact filter (any / email or link / email / link / neither) replaces "has email"; stored counts show posts with link and with neither; links shown open on cards. Tests: 46. | Claude Opus 5.5 (Claude Code), requested by Ayush |
| 2026-11-13 | **WhatsApp group job posts** (`src/content/whatsapp/`, new `web.whatsapp.com` host): read-only extractor that reads the open chat newest first, clicks "Read more", scrolls up with a random 1.5-4 s pause, keeps job-like messages (`isJobPost`), and stops at a count of job posts, an age limit (default 30 days) or the start of the loaded history. New `whatsappPosts` collection + `whatsapp_posts` SQL view, separate from LinkedIn `posts`; one row per text (`wa:<hash>`) with a sighting per group/sender/time. Phone extraction (`utils/phone.ts`, wa.me links) and experience parsing (`utils/jobtext.ts`) with a "my years" fit filter. New WhatsApp side-panel tab (Extract / More / Diagnose chat, filters by contact, group, years, keyword, status; CSV/JSON/text export), `settings.whatsapp`, messages `WHATSAPP_EXTRACT_START/STOP/STATUS/DIAGNOSE/EXTRACT_PROGRESS/CAPTURED`. `fnv1a` moved to `utils/hash.ts` and `pickPause` to `utils/dom.ts` (LinkedIn ids unchanged). Not yet tried on a live WhatsApp page. Also recorded: LinkedIn Extract/More worked live (37 -> 239 posts). Tests: 67. | Claude Opus 5.5 (Claude Code), requested by Ayush |
| 2026-11-13 | LinkedIn search URLs stored once: new `searches` collection (SQL view `searches`, browser key `collection:searches`, `SearchPage` type, `src/shared/searches.ts`); posts keep `searchIds[]` instead of `sourceUrl`/`sourceUrls`; `POSTS_CAPTURED` carries `pageUrl`; per-visit params (`sid`, `origin`, ...) removed so one search is one row. The first capture after the update migrates every stored post's URLs (dry run on a copy of the live DB: 239 posts, 2 searches, post JSON 597 KB -> 486 KB). CSV/JSON/text exports and the `posts` view resolve ids back to URLs. Posts tab: search filter with post counts and **open search** link. Coordination with the WhatsApp agent in `AGENTS_COORDINATION.md`. Tests: 77 (all agents). | Claude Opus 5.5 (Claude Code), requested by Ayush |
| 2026-11-13 | Stale storage server handled: `ApiRepository` turns `404 unknown collection` into "older version, restart npm run server" (and `get()` no longer reads it as a missing item); the LinkedIn content script stops the run when `POSTS_CAPTURED` returns an error instead of counting the batch as stored, and forgets that batch from the page session so Extract/More retries it; Posts tab **Extract** checks the `searches` collection first; `useRepository` logs a failed first load instead of an uncaught error. Found because the running server predated `searches` and `whatsappPosts`. Troubleshooting row added. Tests: 79. | Claude Opus 5.5 (Claude Code), requested by Ayush |
| 2026-11-13 | Live verification: LinkedIn extraction reached **714 posts across 3 searches** (MERN, React, RAG) in local SQLite. Handled stale storage server errors gracefully across all tabs and content scripts. Tests: 79. | Ayush & Antigravity |
| 2026-11-16 | Gmail broker building blocks committed, not wired in: `server/{config,crypto,secrets,auth,http}.mjs`, `server/gmail/{oauth,client,mime}.mjs`, `@modelcontextprotocol/sdk` dependency. README Status, Roadmap (2b), Folder structure and Known limits updated with the current state; test row notes the Node 22.5+ requirement. | Claude Opus 5.5 (Claude Code), requested by Ayush |
| 2026-11-16 | LinkedIn "…more": `expandAll()` no longer clicks toggles inside `SEL.fullTextInDom` (`data-testid="expandable-text-box"`/`-button`), because a content-search sample showed the full text is already in the DOM and a live network check showed each click sends a tracking beacon; remaining clicks are spaced 0.4-1.2 s (`gapMs`, injectable) instead of a burst; clicked toggles kept in a WeakSet instead of a `data-jh-expanded` attribute. Known limits: what LinkedIn can see, plus live checks (posts are not removed while scrolling; the LinkedIn page cannot reach the local server; no `chrome-extension://` loads visible to the page). Tests: 80. | Claude Opus 5.5 (Claude Code), requested by Ayush |
| 2026-11-17 | **Gmail broker wired in.** Multiple Gmail accounts connect, test, reconnect (same consent flow with `login_hint`; `needs_reauth` after `invalid_grant`) and disconnect (revoked at Google) from a new dashboard at `/app` (`server/web/`, plain JS) with admin-key login. New `server/{mail,watch,mcp,routes,cli}.mjs`: mail actions with one policy layer (scopes, per-key accounts, daily send cap, recipient allow/block, pause switch, `AI/<key>` label, audit); REST `/api/mail/*` (search, read, thread, labels, draft, reply as draft or send, send, send draft, modify, trash, events, SSE stream); MCP `/mcp` with tools filtered by scope; watches that poll Gmail history and report new matching mail as events, SSE and HMAC-signed webhooks, plus browser notifications; `npm run keys`; first admin key printed on first start. `secrets.mjs` gains `watches`, `mail_events`, `pollSeconds`; `gmail/client.mjs` gains `history`, `listIds`, `getSummary`; `config.webDir` is `server/web`. `app.mjs`: with `security` (as `index.mjs` passes) it checks Host/Origin on every request (other web pages 403, CORS echoes only allowed origins), runs broker routes first and maps `HttpError` statuses; job-data routes need no key yet. New docs `GMAIL_SETUP.md`, `AGENTS_MCP.md`; ARCHITECTURE and AI_EXTENSION_POINTS updated. Not yet run against a real Google account. Tests: 98. | Claude Opus 5.5 (Claude Code), requested by Ayush |
| 2026-11-17 | **Health alerts, Telegram, encrypted backups, file hardening.** `server/alerts.mjs`: alert once (then once on recovery) when an account fails `alertAfterFailures` checks in a row (3), has no successful check for `alertStaleHours` (24, also checked hourly outside the poll loop), needs reconnecting, or a backup fails; recent alerts in the dashboard. `server/telegram.mjs`: send-only bot, token checked with `getMe` and sealed in the new `sealed_values` table, never returned or logged, plain text only, one chat; "Find my chat id" via one `getUpdates`. `server/backup.mjs` + `npm run backup` (`backup-cli.mjs`): daily `VACUUM INTO` of both databases, AES-256-GCM with a key derived from the master key (`deriveKey`, `sealBytes`), mode 600, newest `backupKeep` (7) kept, decrypt to restore. `server/harden.mjs` + umask 077: secrets folder, backups, `server/data` 700, databases and keys 600. Master key can come from `JOBHUNT_MASTER_KEY_FILE` or a systemd credential (`jobhunt-master-key`). `watch.mjs` reports `ok` accounts and calls `onRun`. New admin routes `/api/admin/telegram`, `/telegram/chats`, `/alerts/test`, `/backups`, `/backups/run`; Settings tab has Telegram alerts and Backups. `GMAIL_SETUP.md` sections 6-7 and Security (VM with systemd). Tests: 111. | Claude Opus 5.5 (Claude Code), requested by Ayush |
| 2026-11-19 | Research only, no app code: `docs/research/llm-choice-outreach.md` and `docs/research/bench-llm-mail.mjs` compare Gemini and Claude-through-MWAPI for the planned incoming-mail classifier (14 synthetic emails, follow-up draft check). Recommendation: `gemini-3.5-flash-lite` (minimal thinking, JSON schema) primary, `claude-sonnet-5-5` via MWAPI as fallback; avoid Haiku on MWAPI (hidden ~4.1k input tokens, schema ignored, 5.5 served by 4.5). Folder structure updated. | Claude Opus 5.5 (Claude Code) |
| 2026-11-21 | **Job data needs an API key.** With the server's security on (`npm run server`), `/api/:collection` needs `Authorization: Bearer jh_...` with `jobs:read` (GET) or `jobs:write` (PUT/POST/DELETE); `admin` keys and dashboard sessions also work. `/health` stays open, returns `keyRequired` and `key` (`missing`/`unknown`/`no-jobs-scope`/`read-only`/`ok`), and shows `db`/`counts` only with `jobs:read`. Saving/deleting page samples needs `jobs:write`; viewing them stays open. Extension: new `settings.storage.apiKey` (Settings > Storage > API key, password field), sent by `ApiRepository` (via `serverKey()`), `checkServer(url, key)` and Save page sample; 401/403 become instructions to create a key (`keyProblem`). `createApp` without `security` (tests) unchanged. Tests: 114 (3 new in `tests/mail.test.ts`, the guard test no longer expects keyless job data). Also: `src/shared/storage/index.ts` back to LF line endings. | Claude Opus 5.5 (Claude Code), requested by Ayush |
| 2026-11-22 | **Network tab, Parts 1-2** (`docs/plans/network/README.md`): new `contacts` collection (`Contact`, `CONTACT_STAGES`, SQL view `contacts`, browser key `collection:contacts`, server `ALLOWED`), `src/shared/contacts.ts`; profile page reader `src/content/linkedin/profile.ts` with `PROFILE` selectors and message `LINKEDIN_PROFILE_READ`; side panel **Network** tab (`NetworkPage`, `ContactCard`: this profile, follow-up list, all contacts) and **Request sent** on Posts cards; the panel opens Network on profile and My Network pages (auto-switch now keyed on host + suggested tab). No new permissions, content scripts, alarms or timers. Tests: 134. Not yet tried in Chrome. Followed the session rules of `../oasisNep` / `../abstrabit-multi-workspace-asistant` (plan file first, part by part). | Claude Opus 5.5 (Claude Code), requested by Ayush |
| 2026-11-22 | Posts tab hides the post cards by default: it shows **N post(s) match the filters** and a **show posts** checkbox (off on each panel open) that lists the cards. Contact and status filter options now show how many stored posts each one has (search options already did). Only `src/sidepanel/pages/PostsPage.tsx` changed. | Claude Opus 5.5 (Claude Code), requested by Ayush |
| 2026-11-22 | Live check (no code change). (1) LinkedIn paused search on the account after an 18-post Extract on a content search ("unusual search traffic"); recorded in Known limits and `docs/LIVE_TEST.md` 2. (2) The run was in **browser** storage mode (`chrome.storage.local`: 410 posts, 4 searches), so it never reached SQLite. SQLite (`server/data/jobhunt.sqlite`) holds 1,228 posts (608 with email, 547 with link, 251 with neither; 1,216 new, 12 contacted) and 9 searches; newest capture 2026-11-17. All 1,228 rows show `updated_at` 2026-11-22 16:07 IST from Settings **Re-match keywords** (`rematchAllPosts`), not new posts; an encrypted backup was taken at 16:04. Switching modes does not move data, so the two stores now differ. | Claude Opus 5.5 (Claude Code), requested by Ayush |
| 2026-11-22 | **Browser storage mode removed; job data is server-only.** `settings.storage.mode` is gone (an old saved value is ignored) and Settings > Storage has no mode choice; `SwitchingRepository` became `ServerRepository` (always `ApiRepository`); the status banner no longer has a browser case. New `src/shared/moveToServer.ts` + Settings **Move to server**: shown while `chrome.storage.local` still holds `collection:*` rows, merges them into SQLite (searches widen, posts merge keeping server status/notes, other collections add missing rows), then deletes the browser copy. Banners say "Settings > Storage" instead of "change storage mode". Tests: 140 (6 new in `tests/moveToServer.test.ts`). | Claude Opus 5.5 (Claude Code), requested by Ayush |
| 2026-11-22 | **Network tab, Part 3: daily review on the connections page.** `src/content/linkedin/connections.ts` (`readConnections`, `parseConnectedOn`) with `CONNECTIONS` selectors (`componentkey="ConnectionCard_<n>-<slug>"`, checked against the saved page in `server/data/manual/`: 360 of 360 people read) and message `LINKEDIN_CONNECTIONS_READ`; `mergeConnections` / `reviewCutoff` in `src/shared/contacts.ts`: tracked people become connected with LinkedIn's date, new connections since the cutoff are added (first review: 14 days), older ones are only counted. `Contact.dismissedAt`; Follow up is split into accepted / new connections (with **Dismiss**) / waiting. The page is never scrolled by the extension (LinkedIn paused search on the account earlier today). Tests: 145. Not yet tried in Chrome. | Claude Opus 5.5 (Claude Code), requested by Ayush |
| 2026-11-23 | **Network tab, Part 5A: contact details and the post to discuss.** `Contact` gains `createdAt`, `postUrl`, `topic`, `email`, `phone`, `hiringFor`, `location` (`CONTACT_DETAIL_FIELDS`); new `cleanLink` in `src/shared/utils/url.ts`; `contactDetails` and merge rules in `src/shared/contacts.ts`; `contactFromPost` fills `postUrl`. "This profile" gets **Post to discuss** / **To discuss** boxes, plus **Hiring for** / **Location** / **Email** / **Phone** when recruiter is ticked; the contact card shows them with **created** / **updated** times and edits every field. `contacts` SQL view: `post_url`, `topic`, `email`, `phone`, `hiring_for`, `location`, `created` (restart the server to get them). Plan split Part 5 into 5A/5B/5C (`docs/plans/network/README.md`). No new messages, permissions or timers. Tests: 151. Not yet tried in Chrome. | Claude Opus 5.5 (Claude Code), requested by Ayush |
| 2026-11-23 | **Network tab, Part 5A.1: company box and same-company shortcuts.** Company inputs suggest companies already used (`<datalist>` from `knownCompanies`), a **last: <company>** chip, an **Add company** box on cards without one, a company filter in All contacts; "This profile" lists other saved people at the typed company (`companyPeers`, grouped by `companyKey`) and their post links with **use**. Saved banner on a stored profile; **Delete** renamed **Unsave**. Fix: moving a stage back with the stage menu clears later stage dates (`setStage` with force). `cleanLink` keeps only `jl` on Glassdoor and `jk` on Indeed. No new collection, message, permission or timer. Tests: 156. Not yet tried in Chrome. | Claude Opus 5.5 (Claude Code), requested by Ayush |
| 2026-11-27 | **Scheduled mail, follow-ups that stop on reply, human mail text, notification channels** (`docs/plans/scheduled-mail/README.md`, built all at once as asked). New `server/schedule.mjs` (30 s timer; sequences of a first mail or a mail you sent from Gmail plus up to 5 follow-ups in the same thread; reply detection via a `watch.mjs` `onNewMail` hook, a pre-send thread read and a `from:` search; stop rule `domain` by default with free-mail providers falling back to the sender; auto-replies ignored, bounces and your own messages stop it; retries 1 m to 24 h on retryable errors, permanent errors fail and cancel later steps, `sending` at start becomes `unknown`; mail due while the server was off is sent late; optional weekday working hours). New `server/notify.mjs` (channels `health`, `sent`, `replies`, `failures`, every notification stored in `notifications`; alerts now go through it). New `server/gmail/humanize.mjs` + `mailBody`/`replyBody` in `mail.mjs`: every send/reply/draft loses em/en dashes, markdown, smart quotes, invisible characters and hard wraps, gets a Gmail-like HTML part, and replies quote the original like Gmail (`exact`, `quote` options). `secrets.sqlite`: tables `scheduled_mail` (sealed bodies), `scheduled_log`, `notifications`; settings `followupSnap`, `workStartHour`, `workEndHour`. Telegram: per-channel chat/topic routes, `findChats` lists groups and forum topics. Gmail client: `getMeta`, auto-reply headers. REST `/api/mail/scheduled*`, `/api/mail/notifications`, `/api/admin/notify/test`, `/api/admin/notifications`; MCP `schedule_mail`, `schedule_followup`, `list_scheduled`, `get_scheduled`, `scheduled_history`, `cancel_scheduled`, `send_scheduled_now`, `list_notifications`, writing guidance in mail tool descriptions. Dashboard: Scheduled tab, Notification log, Telegram channels, working hours (basic; agents are the main way in). Docs: AGENTS_MCP, GMAIL_SETUP, ARCHITECTURE. Tests: 187 (`tests/schedule.test.ts`, `tests/humanize.test.ts`; fake Google keeps sent mail with `keepSent`). Not yet tried with a real Gmail account. | Claude Opus 5.5 (Claude Code), requested by Ayush |
| 2026-11-27 | **Replies keep the quoted history nested (fix).** A reply sent through MCP showed the earlier replies as lines starting with `>` and one "wrote:" line broken after `<`, because `quoteHtml` rebuilt the quote from the original's plain-text part. Now `mail.mjs` fetches the original with `getMessage(email, id, { forReply: true })` (`parseFullMessage` `withHtml`: untruncated text plus the raw HTML part; agents reading mail still get text only), `quoteHtml` quotes that HTML after `server/gmail/sanitize.mjs` (new, no dependency: allowlisted tags/attributes/style properties, http/https/mailto only, balanced tags), and a plain-text-only original becomes one blockquote per `>` level. Attributions: mailto link inside the angle brackets, a bare address is written `<a@b.com>` like Gmail, a wrapped "On ... <" / "a@b.com> wrote:" is rejoined; the plain part marks levels `>>` like Gmail instead of `> >`; a URL in `<https://...>` no longer swallows the bracket. One code path, so it covers the reply API (draft and send), MCP `reply`, `schedule_mail` with `replyToMessageId`, `schedule_followup` and follow-up steps; headers, thread id, recipients, `quote: false` and `exact` are unchanged. The extension and the dashboard build no replies of their own. Tests: 194 (`tests/reply-quote.test.ts`, `tests/fixtures/gmail-nested-reply.ts`; fake Google serves an HTML part). Checked offline against the exported thread; not yet re-sent to a real Gmail account. | Claude Fable 5.2 (Claude Code), requested by Ayush |
| 2026-11-27 | **Contacted index, Part 1** (`docs/plans/contacted-check/README.md`, part by part as asked). New `server/contacted.mjs` and tables `contact_index` (account, person, direction sent/received, first/last time, count, last message/thread/subject), `contact_seen` (each message counted once) and `contact_backfill` (resumable Sent-folder backfill) in `secrets.sqlite`. Filled by `mail.mjs` after every successful send/reply/draft send (`contacts` dep, no Gmail call), by the watcher's `onNewMail` (new SENT and personal INBOX mail; one metadata read each) before the scheduler hook, and by a background backfill of `in:sent newer_than:365d` on start and on account connect. Gmail client: `getParties`, `listPage`; `mapLimit` exported. Admin routes `GET /api/admin/contacted`, `POST /api/admin/accounts/:email/backfill`. Disconnect forgets the account's rows. Tests: `tests/contacted.test.ts` (12). | Claude Opus 5.5 (Claude Code), requested by Ayush |
| 2026-11-27 | **Replies: no `>` markers or lone `<` carried over, and From has your name (fix).** Checked the live test thread read-only through the server's Gmail client: a new reply to the newest message still showed `> ...` lines and "Brijesh Kushwaha <" / "address> wrote:" split over two lines, because that message's HTML (sent by the pre-fix code) held the quote as flat line divs and `quoteHtml` quoted it as it was. New `repairFlatQuotes` in `server/gmail/humanize.mjs` rebuilds such blocks as nested blockquotes. Our mail also went out as `From: address` with no name, so the next "wrote:" line read `<address> wrote:`; new `senderName` in `server/gmail/client.mjs` (send-as display name, else the name on the account's own Gmail-sent mail, cached an hour) and `fromOf` in `server/mail.mjs` give `"Name" <address>` on send, draft and reply, and name our own bare-address mail in the quote. `tests/fixtures/fake-google.ts` understands `in:sent`; 2 new tests (208). README, ARCHITECTURE, AGENTS_MCP updated. | Claude Opus 5.5 (Claude Code), requested by the user |
| 2026-12-08 | **Discord messages for agents** (`docs/plans/discord/README.md`, built in one pass as asked). New `server/discord.mjs` (webhook URL sealed in `secrets.sqlite` as `sealed_values` `discord`, checked with a GET to Discord on save, only `discord.com`/`discordapp.com` webhook URLs accepted, URL and token scrubbed from errors, `allowed_mentions` empty, split over up to 4 messages of 2000 characters, 429 reported with the wait) and `server/discord-cli.mjs` (`npm run discord -- set|status|test|remove`, URL read from stdin). New scope `discord:send` in `auth.mjs`. REST `POST /api/discord/send`, `GET /api/discord/status`; admin `GET/PUT/DELETE /api/admin/discord`, `POST /api/admin/discord/test`; overview gains `discord`. MCP tools `send_discord_message`, `discord_status` (only for keys with the scope). Dashboard Settings > **Discord** card. Each send audited as `discord_send` with length and a 120-character preview. `docs/AGENTS_MCP.md` and `docs/GMAIL_SETUP.md` scope list updated. Tests: 213 (`tests/discord.test.ts`). | Claude Opus 5.5 (Claude Code), requested by Ayush |
| 2026-12-11 | **Security fixes for running the server on the temp box, one user** (`docs/plans/server-deploy/README.md`; Claude Code session `10c3ae07-8509-4ccc-a8c6-8e9a40b32aaf`). Reading page samples (`GET /samples`, `/samples.json`, `/samples/<id>.html|json`) now needs `jobs:read` or the dashboard login; a tab without one gets a page linking to `/app`; sample responses are `private, no-store`. 500 errors show their text only to a caller with a valid key or login; bad JSON in `app.mjs` is 400 (was 500; it now uses `http.mjs` `readJson`). New `deploymentProblems()` in `server/config.mjs`: a non-loopback `HOST` refuses to start without `JOBHUNT_MASTER_KEY`/`_FILE`, exact `JOBHUNT_EXTENSION_ORIGINS` and an https `PUBLIC_URL`. `npm start` script, `engines.node >=22.13`, `.dockerignore`. `npm audit fix` (cross-spawn, ws). README: Running on a server, samples, limits; `docs/ARCHITECTURE.md`; `CLAUDE.md` 127.0.0.1 rule notes the container exception. Infra drafted in `../infra/temp-box` (`jobhunt` service with its own env file and volumes, uid 1000, Caddy block, `deploy.sh` pulls Infisical `/jobhunt`). Tests: 217 (4 new in `tests/mail.test.ts`). Image built and run locally in box mode; not deployed. | Claude Opus 5.5 (Claude Code), requested by Ayush |
| 2026-12-17 | **Extension talks to the deployed server.** `SERVER_HOSTS` in `manifest.config.ts` adds `https://jobhunt.brijeshhq.com/*` (local hosts kept) and the default `settings.storage.serverUrl` is now `https://jobhunt.brijeshhq.com` (a saved URL is not changed: set it in Settings > Storage). Data model intro and `docs/plans/server-deploy/README.md` (status, Still open) updated after the 2026-12-15 deploy. Tests: 217. | Claude Opus 5.5 (Claude Code), requested by Ayush |
| 2026-12-17 | **Resume uploads, one job-search log, offsite backup.** (1) New `server/attachments.mjs`: `POST /api/mail/attachments?name=&details=` (raw bytes, mail:draft; pdf/doc/docx/txt/md/png/jpg, 20 MB, PDFs must start with `%PDF-`) stores a file at `<JOBHUNT_ATTACHMENTS_DIR>/by-id/att_<16 hex of SHA-256(name, NUL, bytes)>/<name>` + `.meta.json` (sha256, size, PDF pages/title, uploadedBy, details: label/note/source/category/role/link/tags/skills); the same name + content again writes no file, merges new details and returns `existed: true`, so clients never check first. `GET /api/mail/attachments` and MCP `list_attachments` list them with `usage` from the log (only rows of accounts the key may use). Every `attachments` field takes an `att_` id as well as a file name; `schedule.mjs` checks attachments when a mail is scheduled. `server/attach-cli.mjs` + `npm run attach` (flags, and library path/category/skills from `resume_graph.json` when the file is in the resume library). (2) New `server/applog.mjs` + table `app_log` (secrets.sqlite): `mail.mjs` logs every successful send/reply/draft send with recipients, ids and attachment info, plus an optional `log` object (`event`, `company`, `role`, extra fields) on REST and MCP send tools and `schedule_mail` (sealed with the body; follow-ups logged as `follow_up`); replies inherit company/role from the thread; the watcher logs `recruiter_reply` for new mail in logged threads; `GET/POST /api/mail/log`, `POST /api/mail/log/import`, MCP `search_log` and `add_log_entry`; `server/log-cli.mjs` + `npm run log -- import/search`. The MCP server now sends `instructions` on connect (`INSTRUCTIONS` in `mcp.mjs`: how to attach, log in the same call, check the log first, add_log_entry, plain text, draft when unsure), so every agent gets the rules without reading this repo. (3) New `server/offsite.mjs`: with `JOBHUNT_S3_*`, each backup run uploads the encrypted db backups (newest 30 kept remotely) and every attachment, sample and manual file sealed with the backup key (only when changed), SigV4 without an SDK; failure fails the run (alert). `npm run backup -- offsite | offsite-list | offsite-get`. `http.mjs` `readBody`. Docs: AGENTS_MCP, ARCHITECTURE, GMAIL_SETUP (env, Offsite backup). Tests: 222 (`tests/offsite.test.ts` new, incl. the AWS SigV4 test vector). | Claude Opus 5.5 (Claude Code), requested by Ayush |
| 2026-12-17 | **One log standard; scheduling and extension applications logged automatically.** `server/applog.mjs`: fixed events (`LOG_EVENTS`: application, follow_up, reply, mail, recruiter_reply, scheduled, cancelled, delivery_failure, portal_application, interview, offer, rejection, call, note) and statuses (`LOG_STATUSES`: sent, received, scheduled, cancelled, failed, done); `log.event`/`status` outside them is a 400 (`cleanSendLog`: a mail may only be application/follow_up/reply/mail); imports map older spellings (`SYNONYMS`) and keep the original in `extra.original_event`/`original_status`, unknown events become `note` + `extra.kind`. `schedule.mjs` `recordLog` mirrors scheduler events into the log (`recordScheduled`: created / next follow-up timed -> scheduled with `sendAt`, `step`; cancelled / replied / you_wrote -> cancelled with `reason`; failed / bounced -> delivery_failure), with company/role from the sealed `log`. `app.mjs` `onPut` hook (PUT and bulk, never fails the request); `index.mjs` sends `applications` saves to `recordApplication` (applied -> portal_application, interview/offer/rejected -> interview/offer/rejection, once per status). MCP instructions name the events. Docs: AGENTS_MCP (standard table). Tests: 227 (`tests/applog.test.ts` new, scheduler log tests). | Claude Opus 5.5 (Claude Code), requested by Ayush |
| 2026-12-20 | **Download a received attachment (MCP only).** New MCP tool `download_attachment` {account?, messageId, attachmentId? or filename?} (scope mail:read): picks one attachment of the message (filename exact, then ignoring case; two with that name = 409, use attachmentId; an attachmentId from an earlier read that Gmail has since renumbered is matched by size), refuses over 25 MB before fetching, saves it into `JOBHUNT_DOWNLOADS_DIR` (default `~/Downloads/job-hunt-attachments` on a loopback server, `server/data/downloads` on a non-loopback `HOST`, so the temp box keeps it on its data volume) and returns {path, filename, mimeType, size, sha256}, never the content. A mail with several files is one call per file. New `server/downloads.mjs` (`safeFileName`: no separators, no `..`, no leading dot, no control/bidi characters; `saveDownload`: exclusive create mode 600, `-1`, `-2` for a taken name, never overwrites or follows a symlink). `gmail/client.mjs` `getAttachment` (messages.attachments.get, base64url decode; `gmail.modify` already allows it). `mail.mjs` `pickAttachment`, `downloadAttachment` (audited as `attachment_download` with message id, name, size, sha256); `act()` gains `resultDetail`. `config.mjs` `downloadsDir`, `index.mjs` passes it. MCP instructions rule 7. No REST route or CLI yet (agents only, as asked). Docs: AGENTS_MCP, ARCHITECTURE, GMAIL_SETUP (env). Tests: 242 (`tests/download.test.ts` new, Gmail mocked). | Claude Opus 5.5 (Claude Code), requested by Ayush |
| 2026-12-21 | **Plan only, no code: two-way Discord assistant** (`docs/plans/discord-bot/README.md`, from approved plan v3): reminders and important-mail alerts that nag until acted on, slash commands and buttons over an HTTP interactions endpoint, AI after fixed rules, watcher lost-mail fix in phase 4. Pace (part by part or all at once) not chosen yet. | Claude Opus 5.5 (Claude Code), requested by Ayush |
| 2026-12-21 | **Discord assistant, phase 1: reminder engine** (`docs/plans/discord-bot/README.md`, part by part as asked). New `server/reminders.mjs` and table `reminders` in `secrets.sqlite` (`secrets.reminders`: add, get, due, list, compare-and-set `update(id, version, fields)`, `note`, `counts`; `REMINDER_OPEN_STATES`). States pending, nagging, snoozed, quiet, seen, done, cancelled; no nag limit; default interval by priority (critical 15 min, high 1 h, normal 30 min, low digest only); quiet hours 23:00-08:00 India time, critical exempt (new settings `reminderQuietHours`, `reminderQuietStart`, `reminderQuietEnd`, hours checked 0-23 in `PATCH /api/admin/settings`); repeats every N hours/days/weeks or every weekday; actions done, seen, snooze, quiet (Stop nagging), cancel, interval; links http/https only, at most 5, domain shown, text/domain mismatch flagged. 30 s ticker started in `server/index.mjs`, nags sent through the existing webhook (held while none is set); start-up log shows active and quiet counts. No input path yet (phase 2 slash commands, phase 3 MCP/REST). Tests: `tests/reminders.test.ts` (19: quiet hours, recurrence, snooze, restart, failed send retry, two presses at once, input checks). typecheck, test (261) and build pass. | Claude Opus 5.5 (Claude Code), requested by Ayush |
| 2026-12-22 | **Discord assistant, phase 2: two-way bot and AI** (`docs/plans/discord-bot/README.md`, part by part as asked). New `server/discord-bot.mjs`: `POST /discord/interactions` (Ed25519 check against `DISCORD_PUBLIC_KEY`, 5-minute age limit, owner user id only, PING, slash commands, autocomplete, buttons, interval menu, deferred reply edited through the interaction webhook when AI reads `/remind`), slash commands `/remind` `/today` `/overdue` `/reminders` `/digest` `/snooze` `/done` (`COMMANDS`, registered with `npm run discord -- commands`), one main message per reminder edited in place plus a ping per nag (previous ping deleted), DMs by default; bot token, user id and target sealed as `sealed_values` `discord_bot` (`npm run discord -- set-bot | commands | bot-status | bot-test | remove-bot`); `config.discord` from `DISCORD_APPLICATION_ID` / `DISCORD_PUBLIC_KEY`; admin `GET /api/admin/discordbot` and `GET /api/admin/ai` (status, no secrets). New `server/remind-parse.mjs` (fixed rules, then AI when unsure, rules when AI is down) and `server/ai.mjs` (Claude Haiku 5.5 `claude-haiku-5-5` via `@anthropic-ai/sdk` `messages.parse` with a JSON schema, low effort, untrusted text wrapped as data, refusal / max_tokens / errors = unavailable, table `ai_usage`, setting `aiDailyCap` 300, key sealed as `anthropic` via `npm run ai -- set` or `ANTHROPIC_API_KEY`). `reminders.mjs`: `send` may return main/ping/channel ids, `onChange` hook, `note()`, `escapeMd` and `scheduleLine`; table `reminders` gains `discord_ping_id`, `discord_channel_id` (added to older databases on start). New dependency `@anthropic-ai/sdk`. Tests: `tests/discord-bot.test.ts` (11, fake Discord), `tests/remind-parse.test.ts` (9, fake AI client); typecheck, test (281) and build pass; a local server on scratch data answered a signed PING with PONG and a bad signature with 401. Not deployed; slash commands not registered. | Claude Opus 5.5 (Claude Code), requested by Ayush |
| 2026-12-22 | **Discord assistant, phase 3: reminders over MCP and REST** (`docs/plans/discord-bot/README.md`, part by part as asked). New scope `reminders` (`auth.mjs`; the dashboard and `npm run keys` pick it up). New `server/reminder-api.mjs` (`createReminderApi`: create, list, get, update, snooze, complete, cancel; scope check, audit rows `reminder_*` with the key, source `mcp`/`rest` and `sourceRef` `key:<name>`, `publicReminder` answer with `due`, `schedule`, `setBy` and no Discord ids, limit of 300 open reminders). MCP tools `create_reminder`, `list_reminders`, `get_reminder`, `update_reminder`, `snooze_reminder`, `complete_reminder`, `cancel_reminder` and rule 8 in the MCP instructions (set reminders only when the user asks or agrees; tell them the schedule). REST `GET/POST /api/reminders`, `GET/PATCH /api/reminders/:id`, `POST /api/reminders/:id/snooze | done | cancel`. `remind-parse.mjs`: new `parseWhen` (ISO with offset; ISO without offset and bare dates as India time; words through the rules, then AI when words are left over) and `plainParse` returns `rest`. Tests: `tests/reminder-api.test.ts` (15: parseWhen, API, scope, audit, AI only when unsure, MCP tool list, REST through the real app); typecheck, test (296) and build pass; a local server on scratch data listed only the 7 reminder tools for a reminders-only key, created one over MCP, listed it over REST, and refused mail routes (403). Not deployed. | Claude Opus 5.5 (Claude Code), requested by Ayush |
| 2026-12-22 | **Discord assistant, phase 4: no lost mail, important-mail alerts** (`docs/plans/discord-bot/README.md`, all remaining phases one by one as asked). Watcher fix: new table `mail_queue`; `watch.mjs` takes named `consumers` (`onNewMail` still works as one consumer), queues every added message and moves the history position in one transaction (`secrets.mailQueue.enqueueAndAdvance`), then `drain()` runs each consumer on its own messages, retries failures with backoff (`retryDelay`: 1 min doubling to 1 h; a failed batch retried message by message), marks rows `failed` after `MAX_ATTEMPTS` (20); `status()` shows queue counts; `server/index.mjs` passes `contacts`, `joblog`, `scheduler`, `alerts` as separate consumers without swallowing their errors. New `server/mail-alerts.mjs` (job rules, noise filter, AI `purpose` mail with cleaned text, `mail_triage` one row per message, reminder `source` mail with `sourceRef` `<account>:<message id>`, links from the mail, 30 alerts per hour then digest only, `draftReply` through `mail.reply` with a draft-only principal and AI `purpose` draft, `mute`); new tables `mail_triage`, `mail_mutes`; setting `mailAlerts`; `secrets.reminders.bySource`. Discord bot: mail alerts show a first bold line, Dismiss instead of Cancel, buttons Draft reply (deferred, private answer with a link to the draft) and Mute sender (confirm button); lists and autocomplete show the first line. `npm run keys -- mail-queue [retry]`, `mutes [remove <address>]`. Tests: `tests/mail-queue.test.ts` (5), `tests/mail-alerts.test.ts` (13); typecheck, test (314) and build pass. Not deployed. | Claude Opus 5.5 (Claude Code), requested by Ayush |
| 2026-12-22 | **Discord assistant, phase 5: reminders from the job search** (`docs/plans/discord-bot/README.md`, one by one as asked). New `server/job-links.mjs` (`createJobLinks`, 60 s tick started in `server/index.mjs`): Check <company> 2 working days after an application or portal application (`addWorkingDays`, 10:00 India time, `CHECK_NAG_MINUTES` 120, job post and Gmail thread links; skipped when follow-ups are scheduled to the same thread or people, when a check for the company is open, or when the 2-day mark is over a day old), closed with a note on a recruiter reply / rejection / interview / offer / call in the log or an important mail from the company's domain or thread; interview prep (evening before 19:00 high, 2 h before critical; from mail alerts with a time and `interview` log entries in the future); assessment reminder a day before the deadline, critical 6 h before (`stepKind`). New table `job_links` (`secrets.jobLinks`); every source is marked seen before its reminder is made, so nothing is made twice. Reminders use source `joblog`. Tests: `tests/job-links.test.ts` (9); typecheck, test (323) and build pass. Not deployed. | Claude Opus 5.5 (Claude Code), requested by Ayush |
| 2026-12-22 | **Discord assistant, phase 6: digests and health** (`docs/plans/discord-bot/README.md`, one by one as asked; all six phases built). New `server/delivery.mjs`: `createDelivery` (every nag and digest, bot else webhook; `ready`, `nag`, `post`, `status`; last delivery kept in the new table `assistant_state` (`secrets.state`); `FAIL_AFTER` 3 failures in a row send one `health` notification, recovery sends one more) and `createDigests` (minute tick; morning and evening slots from the new settings `reminderDigests`, `digestMorningHour` 9, `digestEveningHour` 20, hours checked 0-23; up to 3 h late; skipped when nothing is open; `digest:lastSlot`). `discord-bot.mjs`: `digestText` exported (used by `/digest` and the digests), `postText`. `server/index.mjs`: reminders send through `delivery.nag`, mail alerts need `delivery.ready()`, digests started. Admin overview gains `assistant` (delivery, bot, reminder counts, mail queue counts, muted senders, last digest, AI status); dashboard Settings has a read-only **Discord assistant** card. Tests: `tests/delivery.test.ts` (5); typecheck, test (328) and build pass; a local server on scratch data started cleanly and returned the new overview. Not deployed. | Claude Opus 5.5 (Claude Code), requested by Ayush |
| 2026-12-25 | **Discord assistant deployed to the temp box** (`be87ee8`; no code change): `DISCORD_APPLICATION_ID` and `DISCORD_PUBLIC_KEY` added to the box's `env/jobhunt.env`. Health 200, unsigned interactions refused. Not done yet: bot token (`set-bot`), slash commands, Interactions URL. | Claude Opus 5.6 (Claude Code), requested by Ayush |
| 2026-12-25 | **Mail alerts: missed ATS invitations and refused messages fixed.** An HCLTech invitation from `system@successfactors.com` was skipped (no rule matched, AI off): `mail-alerts.mjs` now also checks the Reply-To address against the log and contacts, and has `INVITE_WORDS` (invitation / invite / invited to apply, job invitation, your candidature, you have been referred, complete your application, apply for requisition). Alerts with a tracking link over 512 characters were refused by Discord (400 Invalid Form Body) and retried without end: `BUTTON_URL_MAX` in `reminders.mjs`; `mailLinks` skips such links, `linkRow` makes no button for them (stuck alerts go out after a deploy), and a plain reminder shows its own long link as text. 3 new tests in `tests/mail-alerts.test.ts`. Not deployed. | Claude Opus 5.6 (Claude Code), requested by Ayush |
