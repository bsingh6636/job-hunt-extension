# Plan: run the server on the temp box, for one user

Started 2026-12-11 by Claude Opus 5.5 (Claude Code, session `10c3ae07-8509-4ccc-a8c6-8e9a40b32aaf`), requested by Ayush. Status: **deployed 2026-12-15** at `190e244` (see `../infra/readme/LIVE_SERVER_STATE.md`). Clients switched 2026-12-17. Google redirect URI (runbook step 3) still to add.

## Goal

Move the job-data and Gmail server from the laptop to the temp box (`../infra/temp-box`: Cloudflare Tunnel → Caddy → container) at one hostname, `https://jobhunt.brijeshhq.com`, so the extension and agents use it from anywhere. One user. Nobody else may read job data, samples or mail.

## Security review findings (2026-12-11) and what fixes each

| # | Finding | Fix |
| --- | --- | --- |
| 1 | `GET /samples`, `/samples.json`, `/samples/<id>.html` needed no key. On a public host anyone could read saved LinkedIn pages. | Reading samples now needs `jobs:read` (key) or the dashboard login. A browser tab without a login gets a small page linking to `/app`. Sample responses are `cache-control: private, no-store`, so Cloudflare never caches them. |
| 2 | Every backend on the box gets the same `env/secrets.env` (Infisical prod `/`). Gmail secrets there would reach every other app. | The `jobhunt` service does not use `*app`. It reads only `env/jobhunt.env`, which `deploy.sh` pulls from Infisical prod **`/jobhunt`**. Nothing job-hunt goes in Infisical `/`. |
| 3 | The default `master.key` sits next to `secrets.sqlite` and the backups. | On a non-loopback `HOST` the server refuses to start unless the master key comes from `JOBHUNT_MASTER_KEY` or `JOBHUNT_MASTER_KEY_FILE`. |
| 4 | `JOBHUNT_EXTENSION_ORIGINS` defaults to `chrome-extension://*`. | Same start-up check: on a non-loopback `HOST` it must be set to exact origins (no `*`). |
| 5 | `PUBLIC_URL` over http would send the session cookie without `Secure`. | Same start-up check: `PUBLIC_URL` must be `https://`. |
| 6 | No `npm start`; the box's `Dockerfile.node` runs it. Node 20 has no `node:sqlite`. | `start` script added; `engines.node >=22.13`; compose builds with `NODE_VERSION: "22"`. |
| 7 | Data would live inside the container and vanish on every rebuild. | Volumes `data/jobhunt/data` → `server/data`, `data/jobhunt/secrets` → secrets dir. Container runs as uid 1000, not root. |
| 8 | A 500 sent the raw error text, even to callers without a key. | Unknown errors say `internal error` unless the caller has a valid key or login. Bad JSON in `app.mjs` is now a 400 (it was a 500). |
| 9 | First admin key is printed to stdout, so `docker logs` keeps it. | Runbook step: after the first login, create a new admin key and revoke the first. |
| 10 | `npm audit`: critical in `cross-spawn` (Windows only). | `npm audit fix`. |

The rule "server stays on 127.0.0.1" still holds for the laptop. In the container `HOST=0.0.0.0` is needed so Caddy can reach it; the service publishes no ports, so it is reachable only from the box's Docker network (Caddy) and, through Caddy, from the tunnel.

## Runbook (owner runs these; nothing here was run by the agent)

1. **Extension id.** `chrome://extensions` → Job Hunt → copy the ID.
2. **Infisical prod, folder `/jobhunt`** (create it), keys:
   - `JOBHUNT_MASTER_KEY`: to keep your connected Gmail accounts, Telegram and Discord settings, use the laptop's existing key: the content of `~/.config/jobhunt/master.key` (Windows: `%LOCALAPPDATA%\jobhunt\master.key`). Otherwise a new one: `openssl rand -base64 32`. Never change it later: it decrypts every stored token and backup.
   - `JOBHUNT_EXTENSION_ORIGINS=chrome-extension://<id from step 1>`
   - `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` (from `google-client.json`).
3. **Google Cloud Console** → the OAuth client → add redirect URI `https://jobhunt.brijeshhq.com/auth/google/callback`.
4. **On the box:** clone and make the data folders (uid 1000 = `node` in the image):
   ```bash
   ssh -A root@172.236.95.72
   git clone git@github.com:bsingh6636/job-hunt-extension.git /opt/apps/src/job-hunt-extension
   mkdir -p /opt/apps/data/jobhunt/data /opt/apps/data/jobhunt/secrets
   chown -R 1000:1000 /opt/apps/data/jobhunt && chmod 700 /opt/apps/data/jobhunt/*
   ```
5. **Move data (optional).** Stop the laptop server first. Copy `server/data/jobhunt.sqlite` (and `server/data/samples/` if wanted) to `/opt/apps/data/jobhunt/data/`, and the laptop's `secrets.sqlite` to `/opt/apps/data/jobhunt/secrets/` (only together with the same master key, step 2). `chown -R 1000:1000` again. **Never run the laptop server and the box with the same `secrets.sqlite`:** both would send the same scheduled mail and follow-ups.
6. **Infra files:** from `../infra`: `rsync -av temp-box/ root@172.236.95.72:/opt/apps/`, then `ssh -A root@172.236.95.72 /opt/apps/deploy.sh jobhunt` and `ssh root@172.236.95.72 'cd /opt/apps && docker compose restart caddy'`.
7. **DNS:** on the box `cloudflared tunnel route dns temp-box jobhunt.brijeshhq.com`.
8. **Admin key.** With a fresh `secrets.sqlite`, the first admin key is in `docker compose logs jobhunt`. Log in at `https://jobhunt.brijeshhq.com/app`, create a new admin key in the dashboard, log in with it, revoke the first one. With a copied `secrets.sqlite`, your old keys keep working.
9. **Extension:** Settings > Storage → server URL `https://jobhunt.brijeshhq.com`, API key (create one with `jobs:read,jobs:write` in the dashboard), Save, Test connection. Agents: change their MCP/REST URL to `https://jobhunt.brijeshhq.com/mcp`.
10. **Check:** `curl -s https://jobhunt.brijeshhq.com/samples` → 401; `curl -s https://jobhunt.brijeshhq.com/api/posts` → 401; `curl -s https://jobhunt.brijeshhq.com/health` → `{"ok":true,"keyRequired":true,"key":"missing",...}`.

Optional extra layer: Cloudflare Access (allow only your email) on the paths `/app` and `/samples`. Leave `/api`, `/mcp`, `/health` and `/auth/google/callback` outside it: the extension and agents authenticate with keys and cannot pass Access.

## Still open

- Google Cloud Console redirect URI `https://jobhunt.brijeshhq.com/auth/google/callback` not added yet (runbook step 3). The 3 accounts already connected keep working (tokens came with `secrets.sqlite`); connecting or reconnecting an account fails until it is added.
- Box has no Infisical: `env/jobhunt.env` was written by hand from the laptop's `~/.config/jobhunt` (2026-12-15), not pulled from Infisical `/jobhunt`. `deploy.sh jobhunt` must not overwrite it.
- Extension against the https server: `host_permissions` now include `https://jobhunt.brijeshhq.com/*` and the default server URL is the box (2026-12-17); CORS preflight from the installed extension id returns that origin. Still to do in Chrome: reload the extension, Settings > Storage URL + key, Test connection, one LinkedIn capture.
- The Claude Code and Codex keys have mail scopes only (`/health` says `no-jobs-scope`). Give an agent a `jobs:read` key if it should read job data.
- Scheduled mail, follow-ups and alerts not yet seen working from the box (last mail use 2026-12-11, on the laptop).
- The other apps on the box share its Docker network and run as root. Keys protect the data if one of them is taken over; a takeover of the host itself would not be stopped.

## Changelog

| Date | Change |
| --- | --- |
| 2026-12-17 | Extension: `SERVER_HOSTS` + default `serverUrl` set to `https://jobhunt.brijeshhq.com` (local hosts kept), rebuilt. Claude Code (`~/.claude.json`) and Codex (`~/.codex/config.toml`) `jobhunt-mail` now use `https://jobhunt.brijeshhq.com/mcp`, same keys. "Still open" rewritten after the deploy. Claude Opus 5.5 (Claude Code) |
| 2026-12-11 | Plan written from the security review; fixes 1-8 and 10 built, infra files drafted in `../infra/temp-box` (compose service, Caddy block, `deploy.sh` pull of `/jobhunt`, README). Not deployed. |
