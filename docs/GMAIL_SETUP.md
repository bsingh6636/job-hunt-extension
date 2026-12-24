# Gmail broker setup

The local server can hold several Gmail accounts and let AI agents, workflows and scripts read, draft, reply to and send mail through them, and tell you when new mail arrives. You connect, reconnect and disconnect accounts in a web dashboard at `http://127.0.0.1:4777/app`.

Agents never see a Google password or token. Each agent gets its own API key. The key decides what the agent may do (scopes), which accounts it may use, how much it may send per day, and who it may send to. Every action goes to an audit log.

Agent usage (REST, MCP, notifications): [AGENTS_MCP.md](AGENTS_MCP.md).

## 1. Create a Google OAuth client (once)

You need a Google Cloud project. It's free and has no billing for this.

1. Open <https://console.cloud.google.com/>, create a project (for example "job-hunt-mail").
2. **APIs & Services > Library**: enable **Gmail API**.
3. **APIs & Services > OAuth consent screen** (also called "Google Auth Platform"):
   - User type **External**, app name anything, your own email as support and developer contact.
   - Scopes: add `https://www.googleapis.com/auth/gmail.modify`.
   - **Test users**: add every Gmail address you will connect. While the app is in "Testing", only these addresses can sign in.
4. **APIs & Services > Credentials > Create credentials > OAuth client ID**:
   - Application type **Web application**.
   - Authorized redirect URI: `http://127.0.0.1:4777/auth/google/callback`. Use your own port or `PUBLIC_URL` if you changed them; the dashboard shows the exact URI when the client is missing.
   - Download the JSON.
5. Save the JSON as `google-client.json` in the secrets folder:
   - Linux/macOS: `~/.config/jobhunt/google-client.json`
   - Windows: `%LOCALAPPDATA%\jobhunt\google-client.json`
   - Or set `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` in the environment instead.
6. Restart `npm run server`. The log line `Gmail OAuth client: loaded` confirms it.

**"Testing" apps and the 7-day limit.** Google expires refresh tokens after 7 days for apps left in "Testing" that use Gmail scopes. When that happens, the account shows **needs reconnect** in the dashboard and agents get HTTP 409. Press **Reconnect**. To avoid the weekly reconnect, publish the app (OAuth consent screen > Publish). Google then shows an "unverified app" warning on sign-in, which is fine for your own accounts.

## 2. Log in to the dashboard

On first start the server prints an admin key once:

```
[server] First run: created the dashboard admin key. It is shown ONCE:
[server]   jh_...
```

Open `http://127.0.0.1:4777/app` and paste it. Use `127.0.0.1`, not `localhost`: Google sends you back to the redirect URI's host, and the login cookie belongs to one host.

Lost the key? Run `npm run keys -- create admin2 --scopes admin`, then revoke the old one in the dashboard.

## 3. Connect accounts

**Accounts > + Connect a Gmail account** opens Google's consent screen. Pick the account, allow Gmail access, and you are sent back to the dashboard. Repeat for each account.

| Button | What it does |
| --- | --- |
| **Test** | Gets a fresh token and reads the mailbox size. Shows the error if Google refuses. |
| **Reconnect** | The same consent flow, pre-filled with that address. Use it when the status is **needs reconnect** (password change, revoked access, 7-day Testing expiry). Old history and keys keep working. |
| **Disconnect** | Revokes this app's access at Google and deletes the stored token. Agents get 404 for that account until you connect it again. |

## 4. Give agents keys

**API keys > New key**. Pick:

- **Scopes**: `mail:read` (search, read, labels, notifications), `mail:draft` (drafts and draft replies), `mail:send` (send now; the daily cap applies), `mail:organize` (labels, read/unread, archive, trash), `jobs:read` / `jobs:write` (LinkedIn/WhatsApp posts, searches, applications: the Chrome extension needs both, pasted in its Settings > Storage), `discord:send` (post to your Discord channel, see AGENTS_MCP.md > Discord), `reminders` (reminders that nag you on Discord, see AGENTS_MCP.md > Reminders), `admin` (dashboard, and every other scope).
- **Accounts**: all accounts, or only some.
- **Daily send cap**: per key, per account, rolling 24 hours. Empty uses the default (Settings, 50). `0` means the key can never send.
- **Only send to / never send to**: `@company.com` (domain and subdomains) or exact addresses.

A safe start for an AI agent is `mail:read` + `mail:draft`. It writes draft replies and you press Send in Gmail.

The key is shown once. Mail an agent sends gets the Gmail label `AI/<key name>` (Settings can turn this off).

## 5. Get told about new mail

**Notifications > New watch**:

- **Gmail search query**, using the same syntax as the Gmail search box. Empty means every new inbox message. Examples:
  - `from:(greenhouse.io OR lever.co OR ashbyhq.com OR myworkday.com)`
  - `subject:(interview OR "next steps" OR offer OR assessment) -category:promotions`
- **Accounts** it covers.
- **Webhook URL** (optional): gets a signed JSON POST for each match. Slack and Discord incoming webhooks show it as a message as-is. ntfy, n8n, Zapier, Make, Pipedream and your own scripts can take it directly.

The server checks every account every 60 seconds (Settings > Check for new mail every N seconds). **Check now** runs a check at once. Each match appears in the dashboard's **Recent mail events**, in the agent event feed and stream, and on the webhook. Turn on **Desktop notifications** for browser pop-ups while the dashboard tab is open.

A watch reports mail that arrives after the account was connected. It does not backfill older mail.

## 6. Get told when something breaks (Telegram)

The server sends you an alert when a Gmail account fails 3 checks in a row, has had no successful check for 24 hours, needs reconnecting, or a backup fails. When the problem clears, you get one "recovered" message. Each problem alerts once, not on every poll. Alerts always show in **Settings > Telegram alerts > Recent alerts** and the server log. With Telegram set up, they also reach your phone.

1. In Telegram, open **@BotFather**, send `/newbot`, pick a name, and copy the token. **Make a new bot just for this server.** Telegram lets only one program poll a bot, so reusing a bot from another project breaks one of them later.
2. Dashboard **Settings > Telegram alerts**: paste the token and press **Save**. The server checks the token with Telegram and saves it encrypted. The dashboard never shows the token again.
3. Open your new bot in Telegram and press **Start**.
4. Press **Find my chat id**, then pick yourself. Press **Send test alert**.

**Channels.** Messages come in four kinds so each is easy to read on its own: **Server health** (the alerts above), **Mail sent** (a scheduled mail or follow-up went out), **Replies** (someone answered and their follow-ups were stopped; out-of-office replies that were ignored) and **Send failures** (retrying, failed, bounced, or unknown after a crash). Under **Settings > Telegram alerts > Channels** give each one its own chat id, a topic id, or tick **Off** (then it is only kept in the dashboard **Notification log**). The tidy way: make a Telegram group, turn on **Topics**, add your bot, create one topic per channel and post one message in each, press **Find my chat id**, then press the channel buttons next to each topic. **Test** sends a test message on one channel. Every notification, delivered or not, is stored in `secrets.sqlite` table `notifications`.

Thresholds are in **Settings**: failed checks in a row (3), hours without a successful check (24), and backups to keep (7). Set any of them to 0 to turn it off.

What a message contains: account addresses, recipient addresses, subjects and error text, never mail bodies. Telegram bot chats are not end-to-end encrypted, so treat them like email.

The server only sends; it does not listen for Telegram messages, so it stays on 127.0.0.1. Telegram buttons and commands, for example approving a draft, come later.

## 7. Backups

Once a day (checked hourly, first check a minute after start) the server copies `jobhunt.sqlite` and `secrets.sqlite` with SQLite `VACUUM INTO`, which is safe while the server is writing. It **encrypts** each copy (AES-256-GCM, with a key derived from the master key) and writes `<name>-<UTC time>.sqlite.enc` to `<secrets folder>/backups` (`JOBHUNT_BACKUP_DIR`). It keeps the newest 7 per database. **Back up now** in Settings, or `npm run backup -- now`.

```bash
npm run backup -- list
npm run backup -- now
npm run backup -- decrypt <file.sqlite.enc> restored.sqlite
```

To restore: stop the server, decrypt the backup, then replace `jobhunt.sqlite` or `secrets.sqlite` with it. Delete that file's `-wal` and `-shm` first.

**A backup is useless without the master key.** Keep a copy of `master.key` in a password manager, separate from the backups. Then a stolen backup reveals nothing, and a lost laptop does not lose your data.

## Security

What protects what:

| Data | Protection |
| --- | --- |
| Gmail refresh tokens, Telegram bot token | Encrypted (AES-256-GCM) with the master key, in `secrets.sqlite`. A copy of the database alone cannot use them. |
| API keys | Only their SHA-256 hash is stored. |
| Backups | Encrypted files, mode 600. |
| Everything else (job posts, audit log, mail event subjects and snippets) | Plain SQLite. Only file permissions protect it: the server sets umask 077, and on every start it tightens the secrets folder, the backups folder and `server/data` to 700 and the database and key files to 600. Its log lists what it changed. |

Two more layers are worth having:

- **Full-disk encryption** (LUKS on Linux, BitLocker, FileVault). It covers the plain parts above when the disk or laptop is stolen. File encryption inside SQLite would add little on top of it, because the server must hold the key to work.
- **Keep the master key off the data disk** when you run this on a VM. Otherwise a disk snapshot or backup of the VM contains both the database and its key.

### Running on a VM later

The code is ready for it. Only the setup changes:

1. Keep `HOST=127.0.0.1`. Reach the dashboard through an SSH tunnel (`ssh -L 4777:127.0.0.1:4777 vm`), not a public port. Gmail polling and Telegram alerts only make outbound calls, so the VM needs no open inbound ports except SSH.
2. Run the server under its own user with a systemd unit, and pass the master key as a credential so it never sits next to the database:

   ```ini
   [Service]
   User=jobhunt
   ExecStart=/usr/bin/node --no-warnings=ExperimentalWarning /opt/jobhunt/server/index.mjs
   Environment=JOBHUNT_SECRETS_DIR=/var/lib/jobhunt
   # Encrypted with the VM's TPM or host key: systemd-creds encrypt master.key /etc/credstore.encrypted/jobhunt-master-key
   LoadCredentialEncrypted=jobhunt-master-key
   NoNewPrivileges=yes
   ProtectSystem=strict
   ProtectHome=yes
   ReadWritePaths=/var/lib/jobhunt /opt/jobhunt/server/data
   PrivateTmp=yes
   Restart=on-failure
   ```

   The server reads `$CREDENTIALS_DIRECTORY/jobhunt-master-key` automatically. Without systemd, set `JOBHUNT_MASTER_KEY_FILE` to a file outside the data folder.
3. Copy `<secrets folder>/backups` off the VM (they are already encrypted). Do not copy `master.key` with them.
4. A stopped server cannot alert you. Add an outside check, for example a free healthchecks.io ping, when you move to the VM.

## Where things are stored

| What | Where |
| --- | --- |
| Refresh tokens (AES-256-GCM encrypted), API key hashes, sessions, watches, mail events, audit log, settings | `secrets.sqlite` in the secrets folder |
| Telegram bot token, chat ids and per-channel routes (encrypted) | `secrets.sqlite`, table `sealed_values` |
| Scheduled mail and follow-ups (bodies encrypted), what happened to them, every notification | `secrets.sqlite`, tables `scheduled_mail`, `scheduled_log`, `notifications` (queries: `AGENTS_MCP.md`) |
| Encryption key | `master.key` in the secrets folder, `JOBHUNT_MASTER_KEY_FILE`, a systemd credential `jobhunt-master-key`, or `JOBHUNT_MASTER_KEY` (base64, 32 bytes). Losing it means reconnecting every account and losing every backup. |
| Encrypted backups | `backups/` in the secrets folder, or `JOBHUNT_BACKUP_DIR` |
| OAuth client | `google-client.json` in the secrets folder, or env |

The secrets folder is `~/.config/jobhunt` (Windows: `%LOCALAPPDATA%\jobhunt`). Override it with `JOBHUNT_SECRETS_DIR`. Keep it out of OneDrive or Dropbox; the server warns if it looks synced. None of this is in the repo or in `server/data/`.

## Settings (environment)

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `4777` | |
| `PUBLIC_URL` | `http://127.0.0.1:<PORT>` | Base of the OAuth redirect URI and dashboard links |
| `JOBHUNT_SECRETS_DIR` | see above | |
| `JOBHUNT_MASTER_KEY` | `master.key` file | Base64 key itself (avoid on shared machines; env is visible to the same user's processes) |
| `JOBHUNT_MASTER_KEY_FILE` | unset | File holding the key, kept outside the secrets folder. A systemd credential named `jobhunt-master-key` works the same way |
| `JOBHUNT_BACKUP_DIR` | `<secrets folder>/backups` | Where encrypted backups go |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | `google-client.json` | |
| `JOBHUNT_DOWNLOADS_DIR` | `~/Downloads/job-hunt-attachments`; `server/data/downloads` when `HOST` is not loopback | The only folder MCP `download_attachment` saves received attachments to (on the machine running the server) |
| `JOBHUNT_ATTACHMENTS_DIR` | unset (attachments off) | The only folder agents may attach files from, for example your CV folder. Uploads (`npm run attach`) are stored under its `by-id/` folder |
| `JOBHUNT_S3_ENDPOINT`, `JOBHUNT_S3_BUCKET`, `JOBHUNT_S3_ACCESS_KEY_ID`, `JOBHUNT_S3_SECRET_ACCESS_KEY` | unset (no offsite copy) | Offsite backup to S3-compatible storage (Cloudflare R2), see Offsite backup below. All four or none |
| `JOBHUNT_S3_REGION`, `JOBHUNT_S3_PREFIX`, `JOBHUNT_S3_KEEP` | `auto`, `jobhunt/`, `30` | Region (R2: auto), key prefix in the bucket, daily database backups kept remotely per database |
| `JOBHUNT_EXTENSION_ORIGINS` | `chrome-extension://*` | Browser origins allowed to call the server besides its own pages |
| `JOBHUNT_ALLOWED_HOSTS` | `127.0.0.1:<PORT>`, `localhost:<PORT>`, `[::1]:<PORT>` | Extra Host header values to accept |

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `redirect_uri_mismatch` on Google's page | The redirect URI in the OAuth client must equal the one shown in the dashboard, character for character. |
| `access_denied` / "app has not completed verification" | Add the address under **Test users** on the consent screen. |
| "Gmail access was not granted" | Tick the Gmail permission on the consent screen. |
| "Google returned no refresh token" | Remove the app at <https://myaccount.google.com/permissions>, then connect again. |
| Account shows **needs reconnect** | Press **Reconnect**. |
| Dashboard keeps asking to log in after connecting | You opened it on `localhost`; use `127.0.0.1`. |
| Webhook shows `failed: ...` | The event is still in the feed. Fix the URL, then press **Test** on the watch. |
| Telegram "Unauthorized" when saving | The token is wrong or was revoked in @BotFather. Copy it again. |
| **Find my chat id** finds nothing | Open the bot in Telegram, press **Start** or send any message, then press it again. |
| Test alert says `chat not found` | You have not pressed Start in the bot yet, or the chat id is from another bot. |
| `npm run backup -- decrypt` says "wrong master key" | The backup was made with a different `master.key`. Use the key from when the backup was made. |

## Offsite backup (Cloudflare R2, free)

The daily encrypted backup (section 7) stays on the same disk as the data. With `JOBHUNT_S3_*` set, each daily run also copies to S3-compatible storage (`server/offsite.mjs`):

- `jobhunt/db/<name>-<stamp>.sqlite.enc`: both databases, as encrypted locally; the newest `JOBHUNT_S3_KEEP` (30) per database stay.
- `jobhunt/files/{attachments,samples,manual}/<path>.enc`: every data file, each encrypted with the backup key (AES-256-GCM, from the master key) before upload; a file is uploaded again only when it changed. Files deleted locally stay in the bucket.

A failed upload fails the backup run, so the backup alert (Telegram) fires.

Cloudflare R2 (10 GB storage, 1 million writes a month free, no egress fees; a payment card is needed to enable R2):

1. Cloudflare dashboard > R2 > Create bucket, e.g. `jobhunt-backup` (location: automatic). Leave public access off.
2. R2 > Manage R2 API tokens > Create API token: permission **Object Read & Write**, only that bucket. Copy the Access Key ID, Secret Access Key and the S3 endpoint `https://<account id>.r2.cloudflarestorage.com`.
3. Put them in the server's env (temp box: `/opt/apps/env/jobhunt.env`, mode 600):
   ```
   JOBHUNT_S3_ENDPOINT=https://<account id>.r2.cloudflarestorage.com
   JOBHUNT_S3_BUCKET=jobhunt-backup
   JOBHUNT_S3_ACCESS_KEY_ID=...
   JOBHUNT_S3_SECRET_ACCESS_KEY=...
   ```
4. Restart the server, then run one now: `npm run backup -- offsite` (box: `docker compose exec jobhunt npm run backup -- offsite`).

Restore: `npm run backup -- offsite-list` shows the keys; `npm run backup -- offsite-get <key> <out>` downloads one and decrypts it (a database comes out as a plain `.sqlite`). Both need the same master key: keep a copy of it in a password manager, never in the bucket.
