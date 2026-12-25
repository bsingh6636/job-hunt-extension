# Plan: two-way Discord assistant (reminders and important mail that nag until you act)

Started 2026-12-21 by Claude Opus 5.5 (Claude Code), requested by Ayush. Copied from the approved plan v3 and the decisions given with it. Status: **all six phases built (2026-12-21, 2026-12-22); deployed to the temp box 2026-12-25 (`be87ee8`); bot token, slash commands and Interactions URL still to do, see "Going live" under phase 2.** Pace: **part by part** (chosen 2026-12-21): the agent stops after each phase for review.

## Goal

Reminders and important-mail alerts arrive in Discord and keep nagging at their interval until you act on them with a button or a slash command. The Discord side is two-way: slash commands and buttons come back to the server through an HTTP interactions endpoint.

## Starting point (already in the repo)

- `server/discord.mjs`, `server/discord-cli.mjs`: send-only webhook ("Spidey Bot"), URL sealed in `secrets.sqlite` (`sealed_values` name `discord`), scope `discord:send`, mentions off, audit `discord_send`. A test send worked on 2026-12-21. It cannot receive. See `docs/plans/discord/README.md`.
- `server/watch.mjs`: Gmail history polling; hands new messages to `onNewMail` (contacted index, scheduler).
- `server/schedule.mjs`: scheduled mail and follow-ups (30 s timer, stop on reply).
- `server/notify.mjs`, `server/telegram.mjs`: notification channels.
- `server/applog.mjs`: the one job-search log (applications, recruiter replies, interviews...).
- `server/mcp.mjs`, `server/auth.mjs` (`SCOPES`).
- `.env` has `DISCORD_APPLICATION_ID` and `DISCORD_PUBLIC_KEY` (no code uses them yet). The bot token and your Discord user id come at phase 2.

## Decisions (Ayush, v3 + 2026-12-21)

- **No nag limit.** An item repeats at its interval until you press Done, Seen, Snooze, Stop nagging or Cancel. Snooze pauses it and it starts nagging again when the snooze ends. Stop nagging keeps the item open but quiet (still in the digest).
- **Quiet hours 23:00-08:00 IST.** Nags due then are held until 08:00. Critical items ignore quiet hours. Quiet hours can be turned off.
- **Slash commands and buttons through an HTTP interactions endpoint.** No gateway connection, no Message Content intent.
- **Links:** Discord link buttons for Open in Gmail, links found in the mail, your own `link:` and the job post. http/https only, at most 5 per message, each labelled with its domain. A link whose shown text and target domain differ is flagged "check before opening".
- **AI from the start, after the fixed rules:** mail sorting, summary, deadline, links, priority, and reading `/remind` text. Privacy approved. Anthropic Haiku-class model, picked from current models and prices (claude-api skill) when the code is written. AI sits behind one function, with a daily cap, and everything keeps working on rules alone when AI is down or the cap is reached. Mail text is untrusted data, never instructions.
- **Never send mail automatically.** "Draft reply" only creates a Gmail draft.
- **Job rules beat noise filters.** No-reply senders and Promotions are not skipped when the mail matches a job rule (interview, assessment, offer, a known company from the log).

## Rules followed while building

- This file is kept current: phases marked done, drift fixed, Changelog appended.
- Each change updates `README.md` in the same change and adds a dated change-log row naming the agent. `docs/ARCHITECTURE.md`, `docs/AGENTS_MCP.md` and `docs/AI_EXTENSION_POINTS.md` stay in sync.
- Edits by exact text (other agents share the tree).
- `npm run typecheck`, `npm test`, `npm run build` pass before a part is reported done; failures reported as they are.
- No commit or push unless asked. Secrets never in git, chat or logs: sealed in `secrets.sqlite`, entered on stdin. `.env` values are never printed (key names only).
- Server stays on 127.0.0.1 except the temp-box container as already allowed. Each deploy is logged in `../infra/readme/LIVE_SERVER_STATE.md`.

## Phase 1: reminder engine (no Discord input yet): built 2026-12-21

- New table `reminders` in `secrets.sqlite`: text, due time, repeat rule, priority, nag interval, state (`pending`, `nagging`, `snoozed`, `quiet`, `seen`, `done`, `cancelled`), snooze-until, links, source (manual, mail, job log), Discord message ids, last nag time, created/updated times.
- New `server/reminders.mjs`: create / list / update / snooze / complete / cancel, and a 30-second ticker that picks up where it left off after a restart and never sends the same nag twice (each nag claims its slot in one SQLite update before sending).
- Priority sets the default nag interval: critical 15m, high 1h, normal 30m, low digest only. Per-item override.
- Quiet hours 23:00-08:00 IST, critical exempt.
- Sending goes through the existing webhook until phase 2 gives the bot.
- Tests (`tests/reminders.test.ts`): recurrence, snooze, quiet hours, restart, two button presses at once.

As built (details that the plan above left open):
- Table `reminders` lives in `secrets.mjs` with the other server tables; columns as above plus `version` (compare-and-set), `nag_count` per occurrence, `last_error`, `closed_at`. The store's only state write is `update(id, version, fields)`; the Discord message id and last error go through `note()` without a version bump.
- Repeat rules: `{every, unit}` with unit `hour`, `day`, `week` or `weekday` (Monday to Friday). Done or Seen on a repeating reminder starts the next occurrence after now; missed ones are skipped. Cancel ends the series.
- Low priority (or `nagMinutes: null`) becomes `quiet` when due and is never posted: it waits for the digest (phase 6).
- Change interval on a quiet or nagging reminder (re)starts nagging at the new interval.
- A failed send is tried again after 1 minute; at most 10 nags per 30 s tick (Discord's webhook rate limit is about 30 a minute).
- Quiet hours are settings `reminderQuietHours` (on), `reminderQuietStart` (23), `reminderQuietEnd` (8), India time, changed with `PUT /api/admin/settings`; no dashboard field yet.
- Nags are plain text through the existing webhook (no buttons until phase 2), and wait while no webhook is set.
- Links: http/https only, no user name or password, at most 5, 1000 characters each, shown with their domain; a label that names another site is flagged "check before opening".

## Phase 2: two-way Discord: built 2026-12-22 (not deployed)

- `POST /discord/interactions`: Ed25519 signature checked with `DISCORD_PUBLIC_KEY` (Node `crypto`, no new dependency), answers PING, obeys only your Discord user id. Must be public HTTPS, so it works on the deployed server (`https://jobhunt.brijeshhq.com`); you set the Interactions URL in the Developer Portal.
- Bot token and your user id sealed with `npm run discord -- set-bot` (read from stdin).
- Slash commands registered with the application id: `/remind text:"call Rahul tomorrow 10am every 20m" link:<optional>`, `/today`, `/overdue`, `/reminders`, `/digest`, `/snooze`, `/done`.
- `/remind` text is read by AI, or by a plain parser when AI is down. The reply echoes "Tue 22 Dec 10:00 IST, nag every 20m" so mistakes show at once. Slow AI calls use a deferred reply (Discord's 3-second limit).
- Buttons: Done, Seen, Snooze 1h / 3h / tomorrow 9am, Stop nagging, Cancel, Change interval.
- One main message per item, edited in place; the previous ping is deleted. Mentions off, so mail text cannot ping anyone.
- New `server/ai.mjs`: the one AI function (Haiku-class), daily cap, rules-only fallback.

As built:
- Files: `server/discord-bot.mjs` (endpoint, commands, buttons, posting), `server/remind-parse.mjs` (rules, then AI), `server/ai.mjs`, `server/ai-cli.mjs` (`npm run ai`), `set-bot | commands | bot-status | bot-test | remove-bot` in `npm run discord`. Route in `routes.mjs`; status at `GET /api/admin/discordbot` and `GET /api/admin/ai`.
- **Where messages go:** your DMs by default (a DM always notifies, and mail alerts in phase 4 stay private); a channel id given at set-bot posts there instead, and then each ping mentions only you.
- **One main message per reminder.** The first nag posts it (in a DM that notifies by itself). Each later nag edits it and posts a short ping replying to it; the previous ping is deleted. Button presses update the message in the interaction reply; slash commands (and later MCP/REST) edit it through the engine's `onChange` hook. A deleted main message is posted again at the next nag.
- **Buttons** carry `r:<code>:<id>:<due time base 36>`; the due time is checked (`expect.dueAt`), so an old button cannot act on a newer occurrence. "Nag again" on a quiet reminder opens the interval menu. Closed reminders keep only their link buttons.
- **Security:** Ed25519 check with Node's crypto (no new dependency for it), requests over 5 minutes old refused, only the sealed owner id obeyed (others get a private "only takes orders from its owner", logged as `discord_rejected`). Commands and buttons are audited (`discord_command`, `discord_button`). Reminder text has its markdown escaped (no hidden `[text](url)` links); mentions are off except the owner in a channel ping. Link buttons are http/https only and say ⚠ with the real domain when the label names another site.
- **AI:** Claude Haiku 5.5 (`claude-haiku-5-5`, $0.10 / $0.50 per million input / output tokens up to 100K-token prompts; checked with the claude-api skill on 2026-12-21) through `@anthropic-ai/sdk` (new dependency) `messages.parse` with a JSON schema, effort low. `/remind` uses it only when the rules find no time or leave time words; then the reply is deferred (Discord's 3-second limit) and edited when done. Daily cap `aiDailyCap` = 300 calls (0 = off). Key: `npm run ai -- set` (stdin, sealed) or `ANTHROPIC_API_KEY`.
- Not done in phase 2: dashboard fields for the bot, AI and quiet hours (CLI and admin settings route only).

### Going live (needs Ayush's go-ahead: deploy and Discord settings are outside this repo)

1. Deploy this version to the temp box (`docs/plans/server-deploy/README.md`), with `DISCORD_APPLICATION_ID` and `DISCORD_PUBLIC_KEY` added to the box's `env/jobhunt.env` (copied from the laptop `.env` without printing them). Log the deploy in `../infra/readme/LIVE_SERVER_STATE.md`.
2. On the box: `docker compose exec jobhunt npm run discord -- set-bot` (paste token, Enter, user id, Enter, Ctrl-D), then `docker compose exec jobhunt npm run discord -- commands`.
3. Developer Portal > the app > General Information > Interactions Endpoint URL: `https://jobhunt.brijeshhq.com/discord/interactions` (Discord sends a signed PING and a bad-signature check when you save).
4. Optional: `docker compose exec jobhunt npm run ai -- set`, then `npm run ai -- test`.
5. In Discord: `/remind text:test in 5m every 5m`, then try the buttons.

## Links (used by phases 2, 4 and 5)

- Link buttons: Open in Gmail (`gmailLink` in `watch.mjs`), links found in the mail (assessment, Meet or Zoom invite, job post, calendar), your own `link:`, and the job-post URL from the job-search log.
- http/https only, at most 5, each shows its domain; text/target domain mismatch flagged "check before opening".

## Phase 3: MCP and REST (built 2026-12-22, not deployed)

- create / list / update / snooze / complete / cancel reminder, under a new scope `reminders` in `auth.mjs`, so Claude or Codex can set reminders for you. REST routes and MCP tools; `docs/AGENTS_MCP.md` updated.

As built:
- `server/reminder-api.mjs` (`createReminderApi`), used by both MCP and REST: scope check, one audit row per change (ok or failed) with the key, answer with `schedule` / `due` / `setBy` and no Discord ids, 300 open reminders at most.
- MCP: `create_reminder`, `list_reminders`, `get_reminder`, `update_reminder`, `snooze_reminder`, `complete_reminder`, `cancel_reminder`; MCP rule 8 says set reminders only when the user asks or agrees and repeat the schedule to them.
- REST: `GET/POST /api/reminders`, `GET/PATCH /api/reminders/:id`, `POST /api/reminders/:id/snooze | done | cancel`.
- Times: `parseWhen` in `remind-parse.mjs` takes ISO (no offset = India time, bare date = 09:00) or words (rules, then AI when words are left over); or the time stays inside `text` like `/remind`.
- Changes made here go through the same state machine, so the Discord message updates too.
- Tests: `tests/reminder-api.test.ts` (15).

## Phase 4: important mail (rules + AI) (built 2026-12-22, not deployed)

- **Watcher bug fix first** (`server/watch.mjs`, around lines 108-146): today a failed `onNewMail` is only logged while the Gmail historyId still moves forward, so mail can be lost. New table queues `(account, messageId)` in SQLite before the historyId moves; the queue is processed with retries.
- Rules first: replies in your threads, companies and senders from the log, interview / assessment / offer keywords. No-reply senders and Promotions kept when a job rule matches.
- AI for the rest that is not obvious noise: reads cleaned text (quotes and signatures removed), returns important yes/no, priority, one-line summary, deadline, suggested action and links. Cached per message, daily cap. Mail text is data, never instructions.
- Alert: sender, subject, company and role from the log ("applied 3 days ago"), summary, deadline, link buttons, then Seen, Done, Snooze, Draft reply (Gmail draft only), Dismiss, Mute sender (asks to confirm).

As built:
- `watch.mjs`: table `mail_queue`, written with the history position in one transaction; named consumers (`contacts`, `joblog`, `scheduler`, `alerts`) each retried on their own (1 min doubling to 1 h, one by one after a batch failure, `failed` after 20 tries, `npm run keys -- mail-queue [retry]`).
- `server/mail-alerts.mjs`: skip own / muted / auto-reply / bounce; job rules (log thread, log sender or company, someone you wrote to, hiring-step and status words); noise stops before AI; AI (`purpose` mail) for the rest and for summary, deadline, next step; one `mail_triage` row per message; reminder `source` mail, due at once; links Open in Gmail, job post from the log, up to 3 from the mail; 30 alerts an hour, then digest only; setting `mailAlerts`; works only while Discord is set up.
- Discord: mail alerts get Dismiss (instead of Cancel), Draft reply (Gmail draft through `mail.reply` with only `mail:draft`; AI text when set up, else empty) and Mute sender (confirm; table `mail_mutes`, `npm run keys -- mutes remove <address>`).
- Tests: `tests/mail-queue.test.ts` (5), `tests/mail-alerts.test.ts` (13).

## Phase 5: job-search links (built 2026-12-22, not deployed)

- "Check Acme" reminder 2 working days after an application. Closes itself on a recruiter reply or rejection; works alongside existing follow-up mails (no duplicates).
- Interview invite creates prep reminders. Assessment creates a deadline reminder (critical as the deadline nears).

As built (`server/job-links.mjs`, table `job_links`, 60 s tick):
- Check <company>: 2 working days after the application at 10:00 IST, nags every 2 h; job post and Gmail thread buttons; not made when follow-ups are scheduled to the same thread or people, or a check for that company is open; closes itself on a recruiter reply, rejection, interview, offer or call in the log, or an important mail from the company's domain or thread.
- Interview (mail alert with a time, or an `interview` log entry in the future): prep the evening before at 19:00 (high) and 2 hours before (critical).
- Assessment with a deadline (mail alert): reminder a day before (high), critical 6 hours before.
- Tests: `tests/job-links.test.ts` (9).

## Phase 6: digests and health (built 2026-12-22, not deployed)

- 9am and 8pm digests of open, overdue and quiet items.
- Telegram alert if Discord delivery keeps failing; last-delivered time on the dashboard.

As built (`server/delivery.mjs`):
- Digests at `digestMorningHour` (9) and `digestEveningHour` (20) India time, setting `reminderDigests`; up to 3 h late after downtime; none when nothing is open; same text as `/digest` (`digestText`).
- One delivery path for nags and digests (bot, else webhook); last delivery kept in `assistant_state`; after 3 failures in a row one Telegram `health` alert, then one recovery message.
- Dashboard Settings: read-only Discord assistant card (delivery, bot, reminders, mail queue, muted senders, last digest, AI).
- Tests: `tests/delivery.test.ts` (5).

## Needed from you

- Phase 2: bot token and your Discord user id via `npm run discord -- set-bot` (stdin, never chat); set the Interactions URL in the Developer Portal after deploy.
- First AI use (phase 2, `/remind`): an Anthropic API key, sealed the same way (`npm run ai -- set`). Until then the plain parser is used.

## Changelog

| Date | Change |
| --- | --- |
| 2026-12-21 | Plan written from approved plan v3 and Ayush's decisions. No code yet. |
| 2026-12-21 | Ayush chose part by part. Phase 1 started. |
| 2026-12-21 | Phase 1 built (`server/reminders.mjs`, table `reminders`, quiet-hour settings, 19 tests). |
| 2026-12-22 | Phase 2 built: bot endpoint, slash commands, buttons, DMs by default, `/remind` rules then AI (Claude Haiku 5.5), `ai.mjs` with daily cap (20 new tests). Not deployed. |
| 2026-12-22 | Phase 3 built: scope `reminders`, `server/reminder-api.mjs`, 7 MCP tools, `/api/reminders`, `parseWhen`; 15 new tests (296 total); not deployed. |
| 2026-12-22 | Ayush: "complete all one by one". Phase 4 built: mail queue (no lost mail), important-mail alerts with Draft reply and Mute sender; 18 new tests (314 total); not deployed. |
| 2026-12-22 | Phase 5 built: Check <company>, interview prep, assessment deadlines; 9 new tests (323 total); not deployed. |
| 2026-12-22 | Phase 6 built: 9:00 / 20:00 digests, delivery health with Telegram alert, dashboard card; 5 new tests (328 total). All six phases built; nothing deployed or committed. |
| 2026-12-25 | Committed and deployed (`be87ee8`), Discord application id and public key set in the box's `env/jobhunt.env` (going-live step 1). Steps 2-5 still open. 331 tests pass. |
| 2026-12-25 | Fixed after a missed HCLTech invitation: Reply-To and invitation-to-apply rules; links over 512 characters no longer make Discord refuse an alert. Not deployed. |
