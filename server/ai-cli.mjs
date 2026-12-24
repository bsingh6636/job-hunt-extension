import { createAi } from './ai.mjs';
import { loadConfig } from './config.mjs';
import { createSealer, loadMasterKey } from './crypto.mjs';
import { createSecretStore } from './secrets.mjs';

/**
 * The Anthropic API key for the server's AI (ai.mjs), from the terminal.
 * The key is read from stdin so it never lands in shell history or the process list.
 *
 *   npm run ai -- set          paste the key, Enter, Ctrl-D
 *   npm run ai -- status       model, daily cap, today's calls (never the key)
 *   npm run ai -- test         one tiny call to check the key works
 *   npm run ai -- remove
 */
const [cmd] = process.argv.slice(2);

async function readStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString('utf8').trim();
}

const config = loadConfig();
const secrets = createSecretStore(config.secretsDbPath);
const sealer = createSealer(loadMasterKey({ dir: config.secretsDir, envKey: config.masterKey, keyFile: config.masterKeyFile }));
const ai = createAi({ secrets, sealer });

try {
  if (cmd === 'set') {
    if (process.stdin.isTTY) console.error('Paste the Anthropic API key, then Enter and Ctrl-D:');
    ai.save(await readStdin());
    secrets.audit.add({ via: 'cli', action: 'ai_key_save', ok: true });
    console.log('saved (sealed in secrets.sqlite)');
  } else if (cmd === 'status') {
    const s = ai.status();
    const calls = s.today.reduce((n, r) => n + r.calls, 0);
    console.log(s.configured ? `on: ${s.model}, key from ${s.source}, cap ${s.dailyCap} calls a day, ${calls} today` : 'off: no key (npm run ai -- set); the server uses rules only');
    for (const r of s.today) console.log(`  ${r.purpose}: ${r.calls} calls (${r.errors} failed), ${r.inputTokens} in / ${r.outputTokens} out tokens`);
  } else if (cmd === 'test') {
    const r = await ai.json({
      purpose: 'test',
      instructions: 'Say whether the data is a greeting.',
      data: 'hello there',
      schema: { type: 'object', properties: { greeting: { type: 'boolean' } }, required: ['greeting'], additionalProperties: false },
      maxTokens: 1000,
    });
    console.log(`ok: ${JSON.stringify(r)}`);
  } else if (cmd === 'remove') {
    ai.clear();
    secrets.audit.add({ via: 'cli', action: 'ai_key_remove', ok: true });
    console.log('removed');
  } else {
    console.log('usage: npm run ai -- set (key on stdin) | status | test | remove');
    process.exitCode = cmd ? 1 : 0;
  }
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
} finally {
  secrets.close();
}
