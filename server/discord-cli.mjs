import { loadConfig } from './config.mjs';
import { createSealer, loadMasterKey } from './crypto.mjs';
import { createDiscord } from './discord.mjs';
import { createDiscordBot } from './discord-bot.mjs';
import { createSecretStore } from './secrets.mjs';

/**
 * The Discord webhook from the terminal, for when the dashboard is not handy.
 * Works while the server runs (SQLite WAL). The URL is read from stdin so it
 * never lands in shell history or the process list.
 *
 *   npm run discord -- set < webhook.txt     (or run it and paste the URL, then Enter and Ctrl-D)
 *   npm run discord -- status
 *   npm run discord -- test ["message"]
 *   npm run discord -- remove
 *
 * The two-way bot (docs/plans/discord-bot). Token, your user id and optionally a
 * channel id are read from stdin, one per line (no channel id = your DMs):
 *
 *   npm run discord -- set-bot          paste: bot token, Enter, your user id, Enter, then Ctrl-D
 *   npm run discord -- commands         register the slash commands (after set-bot)
 *   npm run discord -- bot-status
 *   npm run discord -- bot-test ["message"]
 *   npm run discord -- remove-bot
 */
const [cmd, ...rest] = process.argv.slice(2);

async function readStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString('utf8').trim();
}

const config = loadConfig();
const secrets = createSecretStore(config.secretsDbPath);
const sealer = createSealer(loadMasterKey({ dir: config.secretsDir, envKey: config.masterKey, keyFile: config.masterKeyFile }));
const discord = createDiscord({ secrets, sealer });
const bot = createDiscordBot({ secrets, sealer, ...config.discord, reminders: () => { throw new Error('not used here'); } });

try {
  if (cmd === 'set') {
    if (process.stdin.isTTY) console.error('Paste the webhook URL, then Enter and Ctrl-D:');
    const s = await discord.save({ webhookUrl: await readStdin() });
    secrets.audit.add({ via: 'cli', action: 'discord_save', target: s.name ?? null, ok: true });
    console.log(`saved webhook "${s.name ?? '?'}" (channel ${s.channelId ?? '?'})`);
  } else if (cmd === 'status') {
    const s = discord.status();
    console.log(s.configured ? `on: webhook "${s.name ?? '?'}", channel ${s.channelId ?? '?'}, id ${s.webhookId}` : 'off: not set up');
  } else if (cmd === 'test') {
    const r = await discord.sendAs({ name: 'cli', scopes: ['admin'] }, 'cli', { content: rest.join(' ') || 'Test message from the Job Hunt server.', username: 'Job Hunt' });
    console.log(`sent (${r.parts} message${r.parts === 1 ? '' : 's'})`);
  } else if (cmd === 'set-bot') {
    if (process.stdin.isTTY) console.error('Paste the bot token, Enter, your Discord user id, Enter (optionally a channel id, Enter), then Ctrl-D:');
    const [botToken, userId, channelId] = (await readStdin()).split(/\s+/).filter(Boolean);
    const s = await bot.save({ botToken, userId, channelId });
    secrets.audit.add({ via: 'cli', action: 'discord_bot_save', target: s.bot?.name ?? null, ok: true });
    console.log(`saved bot "${s.bot?.name ?? '?'}", posts to ${s.target}`);
    if (!s.applicationId || !s.publicKey) console.log('note: DISCORD_APPLICATION_ID and DISCORD_PUBLIC_KEY must be set in the server environment too');
    console.log('next: npm run discord -- commands');
  } else if (cmd === 'commands') {
    const names = await bot.registerCommands();
    secrets.audit.add({ via: 'cli', action: 'discord_commands', target: names.join(','), ok: true });
    console.log(`registered: ${names.map((n) => `/${n}`).join(' ')}`);
  } else if (cmd === 'bot-status') {
    const s = bot.status();
    console.log(s.bot ? `bot "${s.bot.name ?? '?'}", posts to ${s.target}; application id ${s.applicationId ? 'set' : 'MISSING'}, public key ${s.publicKey ? 'set' : 'MISSING'}` : 'off: not set up (npm run discord -- set-bot)');
  } else if (cmd === 'bot-test') {
    await bot.test(rest.join(' ') || undefined);
    console.log('sent');
  } else if (cmd === 'remove-bot') {
    bot.clear();
    secrets.audit.add({ via: 'cli', action: 'discord_bot_remove', ok: true });
    console.log('removed');
  } else if (cmd === 'remove') {
    discord.clear();
    secrets.audit.add({ via: 'cli', action: 'discord_remove', ok: true });
    console.log('removed');
  } else {
    console.log('usage: npm run discord -- set (URL on stdin) | status | test ["message"] | remove');
    console.log('       npm run discord -- set-bot (token, user id[, channel id] on stdin) | commands | bot-status | bot-test ["message"] | remove-bot');
    process.exitCode = cmd ? 1 : 0;
  }
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
} finally {
  secrets.close();
}
