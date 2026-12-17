import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { createBackups, decryptBackup } from './backup.mjs';
import { loadConfig } from './config.mjs';
import { deriveKey, loadMasterKey, openBytes } from './crypto.mjs';
import { createS3, offsiteConfig, offsiteFor } from './offsite.mjs';
import { createSecretStore } from './secrets.mjs';

/**
 * Backups from the terminal. Works while the server runs (SQLite WAL).
 *
 *   npm run backup -- list
 *   npm run backup -- now
 *   npm run backup -- decrypt <file.sqlite.enc> <out.sqlite>
 *   npm run backup -- offsite                 back up now and copy everything to R2/S3 (JOBHUNT_S3_*)
 *   npm run backup -- offsite-list [prefix]   what is in the bucket
 *   npm run backup -- offsite-get <key> <out> download one object and decrypt it (db backups: then `decrypt` is not needed)
 *
 * To restore: stop the server, decrypt the backup, and put the result in place
 * of jobhunt.sqlite or secrets.sqlite (delete that file's -wal and -shm first).
 * Decrypting needs the same master key the backup was made with.
 */
process.umask(0o077);
const [cmd, ...rest] = process.argv.slice(2);
const config = loadConfig();
const key = () => deriveKey(loadMasterKey({ dir: config.secretsDir, envKey: config.masterKey, keyFile: config.masterKeyFile }), 'backup');

try {
  if (cmd === 'decrypt') {
    const [file, out] = rest;
    if (!file || !out) throw new Error('usage: decrypt <file.sqlite.enc> <out.sqlite>');
    decryptBackup(key(), path.resolve(file), path.resolve(out));
    console.log(`decrypted to ${path.resolve(out)} (mode 600). Treat it like the live database.`);
  } else if (cmd === 'offsite-list' || cmd === 'offsite-get') {
    const c = offsiteConfig();
    if (!c) throw new Error('offsite backup is not configured (JOBHUNT_S3_ENDPOINT, _BUCKET, _ACCESS_KEY_ID, _SECRET_ACCESS_KEY)');
    const s3 = createS3(c);
    if (cmd === 'offsite-list') {
      for (const k of await s3.list(rest[0] ?? c.prefix)) console.log(k);
    } else {
      const [k, out] = rest;
      if (!k || !out) throw new Error('usage: offsite-get <key> <out>');
      writeFileSync(path.resolve(out), openBytes(key(), await s3.get(k)), { mode: 0o600 });
      console.log(`decrypted ${k} to ${path.resolve(out)} (mode 600)`);
    }
  } else if (cmd === 'list' || cmd === 'now' || cmd === 'offsite') {
    const secrets = createSecretStore(config.secretsDbPath);
    try {
      const backups = createBackups({
        sources: [
          { name: 'jobhunt', path: config.dbPath },
          { name: 'secrets', path: config.secretsDbPath },
        ],
        dir: config.backupDir,
        key: key(),
        secrets,
        offsite: cmd === 'offsite' ? offsiteFor(config, key(), { log: console.log }) : undefined,
      });
      if (cmd === 'offsite' && !offsiteConfig()) throw new Error('offsite backup is not configured (JOBHUNT_S3_ENDPOINT, _BUCKET, _ACCESS_KEY_ID, _SECRET_ACCESS_KEY)');
      if (cmd === 'now' || cmd === 'offsite') {
        const r = await backups.runNow();
        if (!r.ok) throw new Error(r.error);
        console.log(`wrote ${r.files.join(', ')}`);
      }
      console.log(`backups in ${config.backupDir}:`);
      for (const f of backups.list()) console.log(`  ${f.file}  ${(f.bytes / 1024).toFixed(0)} KB`);
    } finally {
      secrets.close();
    }
  } else {
    console.log('usage: npm run backup -- list | now | decrypt <file.sqlite.enc> <out.sqlite> | offsite | offsite-list [prefix] | offsite-get <key> <out>');
    process.exitCode = cmd ? 1 : 0;
  }
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
}
