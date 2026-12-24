import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { createAlerts } from './alerts.mjs';
import { createApp } from './app.mjs';
import { createAuth } from './auth.mjs';
import { createBackups } from './backup.mjs';
import { offsiteFor } from './offsite.mjs';
import { createContactIndex } from './contacted.mjs';
import { deploymentProblems, loadConfig, looksSynced } from './config.mjs';
import { createSealer, deriveKey, loadMasterKey } from './crypto.mjs';
import { createGmailClient } from './gmail/client.mjs';
import { createOAuth } from './gmail/oauth.mjs';
import { createMail } from './mail.mjs';
import { createMcpHandler } from './mcp.mjs';
import { createNotifier } from './notify.mjs';
import { createRoutes } from './routes.mjs';
import { createSampleStore } from './samples.mjs';
import { createScheduler } from './schedule.mjs';
import { createSecretStore } from './secrets.mjs';
import { tightenPermissions } from './harden.mjs';
import { createStore } from './store.mjs';
import { createTelegram } from './telegram.mjs';
import { createDiscord } from './discord.mjs';
import { createReminders } from './reminders.mjs';
import { createReminderApi } from './reminder-api.mjs';
import { createMailAlerts } from './mail-alerts.mjs';
import { createJobLinks } from './job-links.mjs';
import { createDelivery, createDigests } from './delivery.mjs';
import { createDiscordBot } from './discord-bot.mjs';
import { createAi } from './ai.mjs';
import { createWatcher } from './watch.mjs';

/**
 * Local server: job data for the extension, plus the Gmail broker (connected
 * Gmail accounts, mail API and MCP for agents, new-mail notifications,
 * dashboard at /app). Run with `npm run server`. Settings: see config.mjs.
 * Binds to 127.0.0.1 by default; nothing is reachable from the network. On a
 * box (HOST=0.0.0.0 in a container behind a TLS proxy, docs/plans/server-deploy)
 * it refuses to start until deploymentProblems() is empty.
 */
const config = loadConfig();
const log = (line) => console.log(`[server] ${line}`);
const problems = deploymentProblems(config);
if (problems.length) {
  console.error(`[server] HOST=${config.host} is not loopback, so this is a server deployment. Refusing to start until you:`);
  for (const p of problems) console.error(`[server]   - ${p}`);
  process.exit(1);
}
// Every file this process creates (SQLite -wal/-shm, backups, master.key) is readable by this user only.
process.umask(0o077);
mkdirSync(config.dataDir, { recursive: true });
mkdirSync(config.secretsDir, { recursive: true });

if (looksSynced(config.secretsDir)) {
  console.warn(`[server] WARNING: the secrets folder ${config.secretsDir} looks like a cloud-synced folder. Set JOBHUNT_SECRETS_DIR to a local folder.`);
}

const store = createStore(config.dbPath);
const samples = createSampleStore(config.samplesDir);
const secrets = createSecretStore(config.secretsDbPath);
const masterKey = loadMasterKey({ dir: config.secretsDir, envKey: config.masterKey, keyFile: config.masterKeyFile });
const sealer = createSealer(masterKey);
for (const line of tightenPermissions({
  dirs: [config.secretsDir, config.backupDir, path.dirname(config.dbPath)],
  files: [config.secretsDbPath, path.join(config.secretsDir, 'master.key'), path.join(config.secretsDir, 'google-client.json'), config.dbPath],
})) log(`permissions tightened: ${line}`);
const oauth = createOAuth({ client: config.google, redirectUri: config.googleRedirectUri, secrets, sealer });
const gmail = createGmailClient({ oauth });
// Who each account already mailed, for one-call "have I contacted them?" checks (docs/plans/contacted-check).
const contacts = createContactIndex({ secrets, gmail, log });
const mail = createMail({ secrets, gmail, attachmentsDir: config.attachmentsDir, downloadsDir: config.downloadsDir, contacts });
const telegram = createTelegram({ secrets, sealer });
// Agents post to your Discord channel through this (scope discord:send); see docs/plans/discord.
const discord = createDiscord({ secrets, sealer });
// The one AI function (Claude Haiku), behind a daily cap; everything works without it.
const ai = createAi({ secrets, sealer, log });
// Reminders that nag in Discord until you act (docs/plans/discord-bot). With the bot set up, each
// reminder is one message with buttons, edited in place; otherwise nags go through an approved webhook as
// plain text; with neither they wait, nothing is lost.
/** @type {ReturnType<typeof createReminders>} */
let reminders;
/** @type {ReturnType<typeof createMailAlerts>} */
let mailAlerts;
const discordBot = createDiscordBot({ secrets, sealer, ...config.discord, reminders: () => reminders, mail: () => mailAlerts, ai, log });
// Every nag and digest goes through delivery.mjs: last delivery time, and a Telegram health alert
// (notifier, below) when Discord fails 3 times in a row.
const delivery = createDelivery({ secrets, bot: discordBot, webhook: discord, notify: (channel, text) => notifier.send(channel, text), log });
reminders = createReminders({
  secrets,
  ready: delivery.ready,
  send: delivery.nag,
  onChange: (r, via) => discordBot.onChange(r, via),
  log,
});
// 9:00 and 20:00 India time: a digest of open, overdue and quiet reminders.
const digests = createDigests({ secrets, delivery, log });
// Agents and scripts set and close reminders through MCP and /api/reminders (scope reminders).
const reminderApi = createReminderApi({ reminders, secrets, ai });
// Important new mail becomes a reminder that nags in Discord (rules first, then AI); see mail-alerts.mjs.
mailAlerts = createMailAlerts({ secrets, gmail, mail, reminders: () => reminders, ai, enabled: () => secrets.settings.get().mailAlerts && delivery.ready(), log });
// Check-a-company, interview prep and assessment reminders from the job-search log and mail alerts.
const jobLinks = createJobLinks({ secrets, reminders: () => reminders, log });
// Every notification is stored, then sent to the Telegram chat/topic of its channel.
const notifier = createNotifier({ secrets, telegram, log });
const alerts = createAlerts({ secrets, telegram: { send: (text) => notifier.send('health', text) }, log });
const scheduler = createScheduler({ secrets, gmail, mail, sealer, notify: notifier.send, log });
// New mail goes through a queue in secrets.sqlite (mail_queue): each consumer below runs on
// its own and is retried for the messages it failed on, so a failure never loses mail.
const watcher = createWatcher({
  secrets,
  gmail,
  log,
  onRun: (r) => alerts.watchRun(r),
  consumers: {
    contacts: (email, added) => contacts.onNewMail(email, added), // who you wrote to / heard from
    joblog: (email, added) => mail.logIncoming(email, added), // recruiter replies in logged threads
    scheduler: (email, added) => scheduler.onNewMail(email, added), // stop follow-ups on a reply
    alerts: (email, added) => mailAlerts.onNewMail(email, added), // important mail to Discord
  },
});
const backups = createBackups({
  sources: [
    { name: 'jobhunt', path: config.dbPath },
    { name: 'secrets', path: config.secretsDbPath },
  ],
  dir: config.backupDir,
  key: deriveKey(masterKey, 'backup'),
  secrets,
  onRun: (r) => alerts.backupRun(r),
  offsite: offsiteFor(config, deriveKey(masterKey, 'backup'), { log }), // JOBHUNT_S3_* set: copy everything to R2/S3 after each backup
  log,
});
const auth = createAuth({ secrets, config });
const routes = createRoutes({ config, secrets, auth, oauth, gmail, mail, contacts, watcher, mcp: createMcpHandler({ mail, scheduler, notifier, discord, reminderApi }), telegram, alerts, backups, scheduler, notifier, discord, discordBot, ai, reminderApi, assistant: { delivery, digests, reminders, jobLinks }, log });
// Extension applications (new, or a status change) also go into the job-search log.
const app = createApp(store, { samples, log, security: { auth, routes }, onPut: (collection, item, prev) => collection === 'applications' && mail.logApplication(item, prev) });

// First run: no admin key yet, so nobody could log in to the dashboard. Make one and show it once.
const hasAdmin = auth.listKeys().some((k) => !k.revokedAt && k.scopes.includes('admin'));
let firstAdminKey;
if (!hasAdmin) firstAdminKey = auth.createKey({ name: 'admin', scopes: ['admin'], accounts: ['*'] }).key;

app.listen(config.port, config.host, () => {
  log(`Job Hunt storage listening on http://${config.host}:${config.port}`);
  log(`SQLite file: ${config.dbPath}`);
  log(`Page samples: ${config.samplesDir}  (browse ${config.publicUrl}/samples)`);
  log(`counts: ${JSON.stringify(store.counts())}`);
  log(`Gmail dashboard: ${config.publicUrl}/app   secrets: ${config.secretsDir}`);
  log(`master key: ${config.masterKey ? 'JOBHUNT_MASTER_KEY' : config.masterKeyFile ?? path.join(config.secretsDir, 'master.key')}   backups: ${config.backupDir}`);
  log(`Telegram alerts: ${telegram.status().chatId ? 'on' : 'off (set up in the dashboard, Settings)'}`);
  log(`Discord: ${discord.configured() ? `on (${discord.status().name ?? 'webhook'})` : 'off (dashboard Settings, or npm run discord -- set)'}`);
  const bot = discordBot.status();
  log(`Discord bot: ${bot.configured ? `on (${bot.bot?.name ?? 'bot'}, posts to ${bot.target})` : `off (${!bot.applicationId || !bot.publicKey ? 'DISCORD_APPLICATION_ID / DISCORD_PUBLIC_KEY missing, ' : ''}${bot.bot ? '' : 'npm run discord -- set-bot'})`}`);
  log(`AI: ${ai.configured() ? `on (${ai.model}, ${secrets.settings.get().aiDailyCap} calls a day)` : 'off (npm run ai -- set); rules only'}`);
  log(`Gmail OAuth client: ${config.google ? `loaded (${config.google.source === 'env' ? 'env' : 'google-client.json'})` : 'NOT configured, see docs/GMAIL_SETUP.md'}`);
  const accounts = secrets.accounts.list();
  log(`Gmail accounts: ${accounts.length ? accounts.map((a) => `${a.email} (${a.status})`).join(', ') : 'none yet'}`);
  if (firstAdminKey) {
    console.log('');
    console.log('[server] ================================================================');
    console.log('[server] First run: created the dashboard admin key. It is shown ONCE:');
    console.log(`[server]   ${firstAdminKey}`);
    console.log(`[server] Open ${config.publicUrl}/app and paste it to log in.`);
    console.log('[server] Lost it? npm run keys -- create admin2 --scopes admin');
    console.log('[server] ================================================================');
    console.log('');
  }
  const pending = secrets.scheduled.counts();
  const rem = secrets.reminders.counts();
  log(`reminders: ${(rem.pending ?? 0) + (rem.nagging ?? 0) + (rem.snoozed ?? 0)} active, ${rem.quiet ?? 0} quiet${delivery.ready() ? '' : ' (held: set up the bot or approve a webhook)'}`);
  log(`scheduled mail: ${(pending.scheduled ?? 0) + (pending.retry ?? 0)} due later, ${pending.waiting ?? 0} follow-ups waiting`);
  watcher.start();
  alerts.start();
  backups.start();
  scheduler.start().catch((err) => log(`schedule: ${err.message}`));
  reminders.start();
  jobLinks.start();
  digests.start();
  // Sent-folder backfill for accounts never indexed (or interrupted by a restart), in the background.
  contacts.backfillPending().catch((err) => log(`contacted: ${err.message}`));
});

const shutdown = () => {
  log('shutting down');
  watcher.stop();
  alerts.stop();
  backups.stop();
  scheduler.stop();
  reminders.stop();
  jobLinks.stop();
  digests.stop();
  app.close(() => {
    store.close();
    secrets.close();
    process.exit(0);
  });
  // open event streams keep close() waiting; don't hang on them
  setTimeout(() => process.exit(0), 2000).unref();
  app.closeAllConnections?.();
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
