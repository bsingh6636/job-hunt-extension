import path from 'node:path';
import { createBackups, decryptBackup } from './backup.mjs';
import { loadConfig } from './config.mjs';
import { deriveKey, loadMasterKey } from './crypto.mjs';
import { createSecretStore } from './secrets.mjs';

/**
 * Backups from the terminal. Works while the server runs (SQLite WAL).
 *
 *   npm run backup -- list
 *   npm run backup -- now
 *   npm run backup -- decrypt <file.sqlite.enc> <out.sqlite>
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
  } else if (cmd === 'list' || cmd === 'now') {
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
      });
      if (cmd === 'now') {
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
    console.log('usage: npm run backup -- list | now | decrypt <file.sqlite.enc> <out.sqlite>');
    process.exitCode = cmd ? 1 : 0;
  }
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
}
