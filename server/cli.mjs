import { createAuth, SCOPES } from './auth.mjs';
import { loadConfig } from './config.mjs';
import { createSecretStore } from './secrets.mjs';

/**
 * API keys from the terminal, for when the dashboard is not an option (first
 * admin key lost, scripting). Works while the server runs (SQLite WAL).
 *
 *   npm run keys -- list
 *   npm run keys -- create <name> --scopes mail:read,mail:draft [--accounts a@x.com,b@y.com] [--cap 20]
 *   npm run keys -- revoke <id>
 *   npm run keys -- mail-queue [list | retry]     new mail waiting for its consumers (watch.mjs); retry = put failed rows back
 *   npm run keys -- mutes [list | remove <address>]   senders muted from mail alerts (Mute sender in Discord)
 */
const [cmd, ...rest] = process.argv.slice(2);
const flag = (name) => {
  const i = rest.indexOf(`--${name}`);
  return i >= 0 ? rest[i + 1] : undefined;
};
const csv = (v) => (v ? v.split(',').map((s) => s.trim()).filter(Boolean) : undefined);

const config = loadConfig();
const secrets = createSecretStore(config.secretsDbPath);
const auth = createAuth({ secrets, config });

try {
  if (cmd === 'list') {
    for (const k of auth.listKeys()) {
      console.log(`${k.id}  ${k.prefix}…  ${k.name.padEnd(20)} ${k.revokedAt ? 'REVOKED' : 'active '}  scopes=${k.scopes.join(',')}  accounts=${k.accounts.join(',')}  cap=${k.sendDailyCap ?? 'default'}`);
    }
  } else if (cmd === 'create') {
    const name = rest[0];
    const scopes = csv(flag('scopes'));
    if (!name || name.startsWith('--') || !scopes) throw new Error(`usage: create <name> --scopes ${SCOPES.join(',')} [--accounts ...] [--cap N]`);
    const cap = flag('cap');
    const { key, record } = auth.createKey({ name, scopes, accounts: csv(flag('accounts')), sendDailyCap: cap === undefined ? undefined : Number(cap) });
    console.log(`created ${record.id} (${record.name}). The key is shown once:\n\n  ${key}\n`);
  } else if (cmd === 'revoke') {
    auth.revokeKey(rest[0]);
    console.log(`revoked ${rest[0]}`);
  } else if (cmd === 'mail-queue') {
    if (rest[0] === 'retry') console.log(`${secrets.mailQueue.retryFailed()} failed message(s) queued again; the next mail check runs them`);
    else {
      console.log(`counts: ${JSON.stringify(secrets.mailQueue.counts())}`);
      for (const r of secrets.mailQueue.list({ limit: 50 })) console.log(`${r.state.padEnd(7)} ${r.account}  ${r.messageId}  tries=${r.attempts}  waiting for ${r.pending.join(',')}  next ${r.nextTryAt}  ${r.lastError ?? ''}`);
    }
  } else if (cmd === 'mutes') {
    if (rest[0] === 'remove') console.log(secrets.mailMutes.remove(rest[1] ?? '') ? `unmuted ${rest[1]}` : `${rest[1]} was not muted`);
    else for (const m of secrets.mailMutes.list()) console.log(`${m.address}  since ${m.createdAt}`);
  } else {
    console.log('usage: npm run keys -- list | create <name> --scopes a,b [--accounts x,y] [--cap N] | revoke <id> | mail-queue [list|retry] | mutes [list|remove <address>]');
    console.log(`scopes: ${SCOPES.join(', ')}`);
    process.exitCode = cmd ? 1 : 0;
  }
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
} finally {
  secrets.close();
}
