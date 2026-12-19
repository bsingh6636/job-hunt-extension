# Architecture

```
manifest.config.ts        typed MV3 manifest (CRXJS builds every entry it references)
profile/                  candidate profile schema (Zod) + example + real file (git-ignored)
src/shared/               code every context may import; never touches the DOM of a page
  types.ts                ExtractedPost, WhatsAppPost, Contact, Application, FillReport, Settings
  messages.ts             typed message bus (MessageMap + sendToTab/sendToRuntime/onMessage)
  storage/                Repository interface; ApiRepository (HTTP to local server); ServerRepository wraps it (server only); LocalRepository only for moving old browser data
  posts.ts                merge + keyword tagging for captured LinkedIn posts
  whatsapp.ts             merge (sightings across groups) + keyword tagging for WhatsApp posts
  contacts.ts             Network tab: profile ids, company/recruiter guesses, company grouping, stage changes, typed details, merge, follow-up queue (pure)
  utils/                  email, phone, job-post/experience heuristics (jobtext), hash, csv, dom helpers, keyword matching, logging
src/background/           service worker: message router, stores captured LinkedIn and WhatsApp posts
src/content/linkedin/     selectors.ts (all selectors + STRUCT + PROFILE patterns), profile.ts (profile page reader), connections.ts (connections page reader), expand.ts, parse.ts, structure.ts (class-free), extract.ts (loop), diagnose.ts, sample.ts, index.ts
src/content/whatsapp/     selectors.ts (all WhatsApp Web hooks), parse.ts, page.ts (Read more, scroll up), extract.ts (loop), diagnose.ts, index.ts
src/content/autofill/     adapters/ (data), setters.ts (mutation), engine.ts (orchestration), ai/ (hooks), index.ts
src/sidepanel/            React UI: Posts (LinkedIn), Network (LinkedIn contacts), WhatsApp, Autofill, Profile, Log, Settings
server/                   local storage server: node:sqlite + node:http, 127.0.0.1:4777; page sample files; Gmail broker (see below)
tests/                    vitest + jsdom (extension) and node (server); fixtures are synthetic
```

## Contexts and who talks to whom

| Context | Runs where | Reads/writes storage | Talks to |
| --- | --- | --- | --- |
| Content script (LinkedIn) | linkedin.com tab | no | background (`POSTS_CAPTURED`), side panel (`LINKEDIN_EXTRACT_PROGRESS`); answers `LINKEDIN_PROFILE_READ`, `LINKEDIN_CONNECTIONS_READ` |
| Content script (WhatsApp) | web.whatsapp.com tab | no | background (`WHATSAPP_CAPTURED`), side panel (`WHATSAPP_EXTRACT_PROGRESS`) |
| Content script (autofill) | ATS tab | no | answers side panel (`AUTOFILL_DETECT`, `AUTOFILL_RUN`) |
| Background service worker | extension | yes | merges LinkedIn posts into `postsRepo`, WhatsApp posts into `whatsappRepo` |
| Side panel | extension page | yes | asks content scripts via `chrome.tabs.sendMessage` |
| Local storage server | Node process on the laptop | owns the SQLite file | answers HTTP from background and panel in server mode |
| Gmail broker (same process) | Node process on the laptop | owns `secrets.sqlite` outside the repo | Google OAuth + Gmail REST; agents via `/mcp` and `/api/mail/*`; dashboard `/app` |

Content scripts never touch storage so that the storage backend can change without touching page code. The background owns every write that can happen while the panel is closed. The panel subscribes through `Repository.subscribe`: in browser mode that is `chrome.storage.onChanged`; in server mode the writer broadcasts a `DATA_CHANGED` runtime message after each write and the panel refetches, since an HTTP server cannot push.

## Messages

`src/shared/messages.ts` declares a `MessageMap` of `{ req, res }` per message type. `sendToTab`/`sendToRuntime` are generic over that map, and `onMessage` only answers types it has a handler for, so background and side panel can both listen to the same runtime channel without stealing each other's responses.

## Data layer

`Repository<T>` (get/list/put/putMany/remove/removeMany/clear/subscribe) and `ValueStore<T>` are the only storage APIs used by the UI and background. Implementations:

- `LocalRepository`: chrome.storage.local, key `collection:<name>`. No longer used for job data; `src/shared/moveToServer.ts` reads it once to move rows left by the removed browser mode to the server, then clears it.
- `ApiRepository`: HTTP against `GET/PUT/DELETE /api/:collection[/:id]`, `POST /api/:collection/bulk`, `POST /api/:collection/bulk-delete`. Fetch failures become "Storage server not reachable at <url>. Start it with: npm run server".
- `ServerRepository` (in `src/shared/storage/index.ts`): an `ApiRepository` that follows `settings.storage.serverUrl` and the API key, and sends `DATA_CHANGED` after writes. Job data is server-only (browser mode removed 2026-11-22); nothing is cached in the browser.

Profile and settings always use `LocalValueStore`, because the settings hold the server URL and key.

The server (`server/`) stores every collection in one `documents(collection, id, data JSON, created_at, updated_at)` table and exposes `posts`, `searches`, `whatsapp_posts`, `contacts` and `applications` SQL views for humans. Network tab people live in `contacts` (`Contact`, id `li:<profile slug>`); the side panel writes them directly (user actions only), the background does not touch them. LinkedIn posts (`posts`) and WhatsApp posts (`whatsappPosts`) are separate collections and never mixed. LinkedIn search/feed URLs live once each in `searches` (`SearchPage`, id = `search:<hash>` of the URL without per-visit params); a post keeps only `searchIds`, and the `posts` view joins the URLs back in. The background writes the page from `POSTS_CAPTURED.pageUrl` before the posts, so a stored post never points at a missing page. It binds 127.0.0.1 by default. Started by `index.mjs`, every request must carry one of the server's Host names (DNS-rebinding guard), and a browser `Origin` must be the server itself or `chrome-extension://*` (`JOBHUNT_EXTENSION_ORIGINS`); CORS echoes only that origin. `createApp(store)` without `security` (tests) keeps the old open CORS. Job-data routes (`/api/:collection`) need an API key with `jobs:read` (GET) or `jobs:write` (changes); the extension sends `settings.storage.apiKey` as a Bearer token from `ApiRepository`, `checkServer` and the sample upload. Only `/health` stays keyless (it shows data only to a jobs key); reading samples needs `jobs:read` or the dashboard login (2026-12-11). A non-loopback `HOST` (the temp-box container) refuses to start until `deploymentProblems()` in `config.mjs` is empty (outside master key, exact extension origins, https `PUBLIC_URL`); see `docs/plans/server-deploy/README.md`. Phase 2 reuses `ApiRepository` against a remote host with auth added.

## Gmail broker

One server process holds several Gmail accounts for agents, workflows and the dashboard. Setup: `GMAIL_SETUP.md`; API: `AGENTS_MCP.md`.

```
browser /app ──cookie──┐
agent  /mcp ───key─────┤ app.mjs (Host/Origin guard) → routes.mjs → auth.mjs (principal: scopes, accounts, cap, rules)
script /api/mail ─key──┘                                   │
                                                           ▼
                         mail.mjs (scope + account + send policy + audit) → gmail/client.mjs → oauth.mjs → Google
                         watch.mjs (poll history → watches → mail_events → SSE subscribers + webhooks)
                             └─ onRun(result) → alerts.mjs (failing / stale / needs_reauth) → telegram.mjs → api.telegram.org
                             └─ onNewMail(email, added) → contacted.mjs (new SENT / personal INBOX → contact_index)
                                                        → schedule.mjs (reply in thread / from their company → stop follow-ups)
                         contacted.mjs (contact_index: who each account wrote to / heard from; Sent-folder backfill on start)
                         schedule.mjs (30 s timer: due rows → reply check → mail.send/reply as the scheduling key → next step)
                         notify.mjs (channel health|sent|replies|failures → notifications table → telegram.mjs chat/topic per channel)
                         backup.mjs (daily VACUUM INTO → encrypt → backups/) ─ onRun → alerts.mjs
                         secrets.mjs = secrets.sqlite (accounts w/ sealed refresh tokens, keys, sessions, audit, watches, events, sealed values, settings)
```

- **Accounts**: `/auth/google/start` (admin only) → Google consent (PKCE, single-use `state`, `access_type=offline`, `prompt=consent`, scope `gmail.modify`) → `/auth/google/callback` stores the refresh token sealed with AES-256-GCM (`crypto.mjs`, key in `master.key`). Reconnect is the same flow with `login_hint`; an `invalid_grant` on refresh marks the account `needs_reauth` and calls get 409. Disconnect revokes at Google and deletes the row.
- **Keys**: `jh_` + 32 random bytes, stored as SHA-256, shown once. A principal is a key (Bearer) or a dashboard session (HttpOnly SameSite=Strict cookie, accepted only on same-origin requests, made by logging in with an admin key). The first admin key is created and printed on first start; `npm run keys` manages keys from the terminal.
- **Policy** lives only in `mail.mjs`, so REST and MCP cannot drift: scope, account allow-list, then for sends the pause switch, daily cap (audit rows of successful sends in 24 h, per key per account) and recipient allow/block rules. Every attempt is audited. Sent mail gets label `AI/<key name>`. Attachments are read only from `JOBHUNT_ATTACHMENTS_DIR` (realpath containment), by file name or by uploaded id: `attachments.mjs` stores `POST /api/mail/attachments` uploads at `by-id/att_<first 16 hex of SHA-256>/<name>`, writing no file when that name + content is already stored (id = SHA-256 of name, NUL, bytes; no separate existence check for clients), with `.meta.json` details (PDF pages/title, sha256, library path, category, skills). `applog.mjs` + table `app_log` (secrets.sqlite) is the one job-search log: `mail.mjs` writes a row after every successful send/reply/draft send (scheduled mail and follow-ups pass `log` through the sealed body), with the caller's optional `log` details; the watcher adds `recruiter_reply` for new mail in a logged thread (`mail.logIncoming`); manual rows and JSONL imports dedupe on account|message|event. `offsite.mjs` (SigV4, no SDK) copies the encrypted daily backups and every data file, sealed per file, to S3/R2 after each backup run. Received attachments go the other way only through MCP `download_attachment` (`mail.downloadAttachment` -> `client.mjs` `getAttachment` -> `downloads.mjs` `saveDownload`): one fixed folder (`JOBHUNT_DOWNLOADS_DIR`; `server/data/downloads` on the box, the persisted volume), cleaned name, exclusive create (never overwrite), 25 MB cap, audited with sha256; the content is never returned to the agent.
- **MCP**: stateless Streamable HTTP; a fresh `McpServer` per request registers only the tools the key's scopes allow.
- **Notifications**: `watch.mjs` polls `users.history.list` per account every `pollSeconds`; new INBOX messages are matched per watch (empty query = all; otherwise intersect with `messages.list q=<query>`), inserted into `mail_events` (unique per watch+account+message), then published to SSE subscribers and POSTed to the webhook with `X-Jobhunt-Signature` (HMAC-SHA256). The history position advances only after a successful check; an expired position restarts from the current profile `historyId`.
- **Alerts**: `watch.mjs` passes each run's result (`ok` accounts, `errors`) to `alerts.mjs`, which keeps per-account state in memory and raises each problem once and clears it with one recovery message. A separate hourly `tick()` catches a hung poll loop. Delivery is `telegram.mjs`: one outbound `sendMessage`, plain text, to the single configured chat, with the bot token sealed in `sealed_values` and scrubbed from errors. Nothing listens for Telegram, so the server stays on 127.0.0.1.
- **Scheduled mail** (`schedule.mjs`, tables `scheduled_mail` + `scheduled_log`): a sequence is step 0 (`send`, `reply`, or `external` = a mail you sent from Gmail) and follow-ups. Bodies are sealed with the master key and cleaned up (`humanize.mjs`) when scheduled. Every 30 s due rows (`scheduled`/`retry`, `due_at <= now`) are processed: the key is loaded again (revoked = cancel), follow-ups first run the reply check (thread read, then for `sender`/`domain` a `messages.list` search `from:(...) after:<step 0>`), the row moves to `sending` by compare-and-set, `mail.send`/`mail.reply` sends with all policy checks, then the next step gets `due_at = sent + afterDays` (snapped to working hours if set). Errors: retryable (no status, 409, 429, 5xx, paused) back off 1 m to 24 h over 8 tries; others fail and cancel later steps. `sending` rows found at start become `unknown`. `watch.mjs` calls `onNewMail` with every message Gmail added (no extra call), so a reply stops a sequence within one poll; auto-replies are ignored, bounces and your own messages in the thread stop it.
- **Contacted index** (`contacted.mjs`, tables `contact_index`, `contact_seen`, `contact_backfill`): one row per (account, other person, `sent`|`received`) with first/last time, count and the latest message/thread/subject, so "did any of my accounts already mail X?" is a DB query. `contact_seen` makes recording idempotent, so the three writers can overlap: `mail.mjs` records each successful send itself (no Gmail call, so the index is current before the next poll); `watch.mjs` `onNewMail` passes every added message, and messages labelled SENT or INBOX without a bulk category (and not DRAFT/SPAM/TRASH/CHAT) get one `format=metadata` read (`getParties`: From/To/Cc/Bcc/Subject, `internalDate`); the backfill pages `in:sent newer_than:<days>d` 100 ids at a time and saves the page token after each page, so a restart resumes. Your own connected addresses and no-reply senders are never stored. Disconnect deletes the account's rows.
- **Mail text** (`gmail/humanize.mjs`, used by `mail.mjs` `mailBody`/`replyBody`): agent text loses dashes, markdown, smart quotes, invisible characters and hard wraps; every mail gets a Gmail-like HTML part; replies quote the original in Gmail's `gmail_quote` format. The quote's HTML is the original's own HTML part (`client.mjs` `getMessage(..., { forReply: true })`, never returned to agents), passed through `gmail/sanitize.mjs` (allowlist tokenizer, balanced output) because it is untrusted; a plain-text-only original is converted with one blockquote per `>` level, and `repairFlatQuotes` does the same for blocks of plain line divs inside the HTML that hold `&gt;` markers or an attribution cut after `&lt;` (our pre-fix replies). From comes from `mail.mjs` `fromOf` (`client.mjs` `senderName`: send-as display name, else the name on the account's own sent mail, cached an hour; gmail.modify cannot read the Google profile). Every reply path (`mail.reply` from REST and MCP, and `schedule.mjs` for scheduled replies and follow-ups) goes through `replyBody`, so there is one formatter.
- **Notifications** (`notify.mjs`): one `send(channel, text)` stores a row in `notifications`, then asks `telegram.mjs` to deliver to that channel's chat/topic (`routes` in the sealed Telegram settings; empty = default chat, `off` = stored only). `alerts.mjs` goes through it as channel `health`.
- **Discord** (`discord.mjs`): send-only incoming webhook for agents. `sendAs(principal, via, input)` checks the `discord:send` scope, posts with empty `allowed_mentions` (split into up to 4 messages of 2000 characters), and writes `discord_send` to the audit log. Reached from REST `POST /api/discord/send` and MCP `send_discord_message`. The webhook URL is sealed in `sealed_values` (`discord`), never returned, and scrubbed from errors. Not wired into `notify.mjs` yet. Plan: `docs/plans/discord/README.md`.
- **Backups and key handling**: `backup.mjs` opens each database read-only, runs `VACUUM INTO` a temp file, encrypts it with `deriveKey(master, 'backup')` (AES-256-GCM, `JHE1` header as AAD), writes it with mode 600, deletes the plain copy and prunes to `backupKeep`. `index.mjs` sets umask 077 and runs `harden.mjs` on start. The master key comes from `JOBHUNT_MASTER_KEY`, `JOBHUNT_MASTER_KEY_FILE`, a systemd credential, or `master.key`, in that order.

## Diagnose

`LINKEDIN_DIAGNOSE` (Posts tab > Diagnose page) returns hit counts for every selector in `selectors.ts`, generic probes, and an outline of the first cards (tags, classes, data attributes, text lengths; never text). It exists because selectors can only be tuned from a live page, and the agent fixing them may not have a browser. `docs/LIVE_TEST.md` is the procedure.

`LINKEDIN_SAMPLE` (Posts tab > Page sample) is the heavier tool: the full page HTML with scripts made inert, plus every post-id location. The panel POSTs it to the local server, which writes `server/data/samples/<id>.html` + `.json` and serves them at `/samples` with a CSP that blocks scripts. It falls back to a download when the server is down. Use it when the Diagnose report shows the markup changed shape, not just class names.

## Class-less LinkedIn markup

`structure.ts` detects posts without class names: the list whose children each hold an author link, enough text and social buttons; the author from the first profile link; the time from a "2d"-style label; the body as the longest text-only block between the time label and the Like button. When no post URN is in the DOM the id is a hash of author + text prefix and the link points at the author's activity page. All patterns live in `STRUCT` in `selectors.ts`. `findPostCards` tries class selectors, then URN attributes, then structure; `parsePostCard` mixes per field, so a page with classes but no URN still works.

## LinkedIn extraction flow

1. Side panel sends `LINKEDIN_EXTRACT_START` with options from Settings and `mode`: `fresh` (Extract N from the top) or `more` (next `moreBatch` posts not yet sent from this page; the content script keeps a page session until the URL changes).
2. Content script (`extract.ts`, `runExtraction`) loops: `expandAll()` clicks "...more" only where text is really truncated (never inside `SEL.fullTextInDom`, whose full text is already in the DOM; others once each, 0.4-1.2 s apart, tracked in a WeakSet), `findPostCards()` returns top-level cards, `parsePostCard()` turns each into an `ExtractedPost`.
3. Posts whose text grew since last send are re-sent; background `mergePost` keeps the longest text, unions emails, takes links from the parse with the most text (unions them only for a shorter parse), and preserves `status` and `notes`.
4. `scrollForMore()` scrolls the window and the last post into view, clicks "Show more results" (by selector or by text), and waits for the page or `<main>` to grow, after a random `pauseMinMs`..`pauseMaxMs` pause. Each batch is stored as soon as it is parsed. Stops after the run's count, three idle rounds, or `LINKEDIN_EXTRACT_STOP`.

The post timestamp comes from the activity id (top 41 bits are epoch ms), which is exact where LinkedIn shows "3d".

## WhatsApp extraction flow

WhatsApp Web hashes its class names, so `src/content/whatsapp/selectors.ts` relies on the hooks WhatsApp's own copy/paste uses: `#main`, `data-id="false_<chat>@g.us_<msgId>_<sender>@c.us"` per message, `data-pre-plain-text="[2:48 pm, 13/11/2026] Sender: "` on the copyable block, and `span.selectable-text` for the body. Emoji are `<img alt>`, so `messageText` reads alt text.

1. Side panel (WhatsApp tab) sends `WHATSAPP_EXTRACT_START` with `settings.whatsapp` and `mode` (`fresh` = Extract, `more` = More). WhatsApp Web keeps one URL for every chat, so the chat session (data-id -> text length sent) is keyed by the chat id from the first message's data-id, not by URL.
2. `runWhatsAppExtraction` (`extract.ts`) loops: `expandReadMore()` clicks "Read more" (by text, innermost element, once each, remembered in a WeakSet so WhatsApp's DOM gets no extra attributes); `findMessageElements()` returns the outermost data-id element per message; messages are read newest first; `parseMessage()` skips your own messages, system notices and media without captions; `isJobPost()` keeps messages with 40+ characters and three job signals (hiring words, experience, location, CTC, email, phone, ...). Only job posts count towards the run's number; every message read counts towards the "messages read" figure.
3. Each post's id is `wa:<hash>` of the first 300 letters/digits of its text, so the same post forwarded into several groups is one row. Background `mergeWhatsAppPost` adds a sighting per message (group, sender, time; max 50), keeps the longest text, unions emails and phones, and keeps status/notes.
4. `loadOlder()` clicks any "older messages" button, scrolls the message list (first scrollable ancestor of a message, else a known container) down a little then to the top so WhatsApp sees a scroll event, and waits for the oldest loaded message to change. Stops after the run's count, at a message older than `maxAgeDays`, after three scrolls that load nothing, or on `WHATSAPP_EXTRACT_STOP`.

`WHATSAPP_DIAGNOSE` returns counts, masked data-id and stamp shapes and a tag outline of one message, with no text, names or numbers, for fixing selectors from a paste.

## Autofill flow

1. Side panel sends `AUTOFILL_DETECT`; the content script picks the first adapter whose `detect(url)` passes.
2. `AUTOFILL_RUN` carries the profile. `runFill` walks each `FieldSpec`: `locate(doc)` -> value from profile -> `resolveKind` -> setter. Every outcome lands in one of `filled`, `skipped` (with reason), `unmatched`.
3. `collectUnknownFields` lists visible controls no spec claimed. These go to `ai/semanticMatch.ts`, the first AI hook.
4. The side panel stores the `FillReport` and records an `Application` in the log.

Setters use the native value setter + `input`/`change` events so React-controlled inputs keep the value. Comboboxes are opened and an option is clicked, matching text by exact -> startsWith -> includes.

## Network tab (lightweight by design)

`NetworkPage` reads the open profile with `LINKEDIN_PROFILE_READ`, or the connections page with `LINKEDIN_CONNECTIONS_READ` (cards already loaded, never scrolled; one re-check after 2 s if the list had not rendered), only when the active tab's URL or load state changes, and checks the storage server once when the tab opens. There are no alarms, timers or background listeners for it: the service worker is unchanged, no new content script or permission was added, and the LinkedIn content script stays idle until asked. Writes come only from button presses in the panel (`contactsRepo.put`), plus the daily review, which the panel runs when it sees the connections page: the content script returns rows, the panel merges them with `mergeConnections` and stores only changed contacts with `putMany`. Single-contact edits are merged onto the latest stored copy (`updateContact`) so a debounced notes save cannot undo a stage change. Plan and later parts: `docs/plans/network/README.md`.
