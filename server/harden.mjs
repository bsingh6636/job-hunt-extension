import { chmodSync, existsSync, statSync } from 'node:fs';

/**
 * File permissions for everything sensitive: only the user running the server
 * may read it. On a shared machine or a VM with other accounts and services,
 * a world-readable secrets.sqlite or master.key would hand out your Gmail.
 *
 * index.mjs also sets umask 077, so files created later (SQLite -wal/-shm,
 * backups) start private. This fixes files created before that, or by an
 * older version. Windows has no POSIX modes; your profile folder's ACL is what
 * protects %LOCALAPPDATA%\jobhunt, so this does nothing there.
 *
 * @param {{ dirs: string[], files: string[] }} targets
 * @returns {string[]} what was tightened, for the start-up log
 */
export function tightenPermissions({ dirs, files }, platform = process.platform) {
  if (platform === 'win32') return [];
  const fixed = [];
  const fix = (p, mode) => {
    if (!existsSync(p)) return;
    const current = statSync(p).mode & 0o777;
    if ((current & ~mode) === 0) return; // already as strict or stricter
    chmodSync(p, mode);
    fixed.push(`${p} ${current.toString(8)} -> ${mode.toString(8)}`);
  };
  for (const d of dirs) fix(d, 0o700);
  for (const f of files) for (const p of [f, `${f}-wal`, `${f}-shm`]) fix(p, 0o600);
  return fixed;
}
