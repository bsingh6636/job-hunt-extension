import { loadConfig } from './config.mjs';
import { createSealer, loadMasterKey } from './crypto.mjs';
import { createDiscord } from './discord.mjs';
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
  } else if (cmd === 'remove') {
    discord.clear();
    secrets.audit.add({ via: 'cli', action: 'discord_remove', ok: true });
    console.log('removed');
  } else {
    console.log('usage: npm run discord -- set (URL on stdin) | status | test ["message"] | remove');
    process.exitCode = cmd ? 1 : 0;
  }
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
} finally {
  secrets.close();
}
