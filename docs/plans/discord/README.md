# Plan: send Discord messages from agents (MCP and REST)

Started 2026-12-08 by Claude Opus 5.5 (Claude Code), requested by Ayush. Status: **built 2026-12-08 in one pass (user said "proceed", single user).**

## Goal

Any agent or script with an API key can post a message to your Discord channel through the local server, without ever seeing the webhook URL.

## Design (same security as Telegram and mail)

- **Webhook URL is a secret.** Anyone holding it can post to the channel. It is sealed in `secrets.sqlite` (`sealed_values` name `discord`, crypto.mjs), never returned by the API, and scrubbed from error messages. The dashboard and `status()` show only the webhook name, channel id and webhook id.
- **New scope `discord:send`.** Only keys with it (or `admin`) see the MCP tools or can call the REST route. A mail-only agent cannot post to Discord, and a Discord-only key cannot read mail.
- **No pings.** Every message is sent with `allowed_mentions: { parse: [] }`, so text like `@everyone` or `<@id>` shows as text and notifies nobody.
- **Audit log.** Each send writes `discord_send` (key, via mcp/rest/dashboard, ok/error, length and a 120-character preview).
- **Limits.** Up to 8000 characters. Text over Discord's 2000 limit is split at line breaks into up to 4 messages. Discord's own rate limit (about 30 a minute per webhook) comes back as an error with the wait time.
- Outbound HTTPS only. The server still listens on 127.0.0.1.

## Parts

1. `server/discord.mjs`: save (checks the URL with a GET to Discord first), status, clear, send, `sendAs(principal, via, input)` with scope check and audit.
2. Wiring: scope in `auth.mjs`; REST `POST /api/discord/send`, `GET /api/discord/status`; admin `GET/PUT/DELETE /api/admin/discord`, `POST /api/admin/discord/test`; MCP tools `send_discord_message`, `discord_status`; dashboard card in Settings; `npm run discord` CLI (URL read from stdin, so it stays out of shell history).
3. Tests (`tests/discord.test.ts`) with a fake Discord.
4. Docs: README, `docs/AGENTS_MCP.md`, `docs/GMAIL_SETUP.md` scope list.

## Open / later

- Route notification channels (sent, replies, failures, health) to Discord as well as Telegram.
- Several webhooks (one per channel) chosen by name.

## Changelog

| Date | Change |
| --- | --- |
| 2026-12-08 | Plan written and Parts 1-4 built. |
