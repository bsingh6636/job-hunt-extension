#!/usr/bin/env node
/**
 * The job-search log on the server, from the laptop.
 *
 *   npm run log -- import <file.jsonl>     bring in an older log (one JSON object per line); safe to run again
 *   npm run log -- search [text] [--company X] [--to X] [--event X] [--limit N]
 *
 * Server and key as for `npm run attach` (JOBHUNT_URL, JOBHUNT_KEY / JOBHUNT_KEY_FILE /
 * ~/.config/jobhunt/claude-code.key). Import needs mail:draft, search mail:read.
 */
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

const base = (process.env.JOBHUNT_URL || 'https://jobhunt.brijeshhq.com').replace(/\/+$/, '');
const here = process.env.INIT_CWD || process.cwd();
const [cmd, ...rest] = process.argv.slice(2).filter((a) => a !== '--');

function apiKey() {
  if (process.env.JOBHUNT_KEY) return process.env.JOBHUNT_KEY.trim();
  const file = process.env.JOBHUNT_KEY_FILE || path.join(homedir(), '.config', 'jobhunt', 'claude-code.key');
  if (existsSync(file)) return readFileSync(file, 'utf8').trim();
  throw new Error(`no API key: set JOBHUNT_KEY or JOBHUNT_KEY_FILE (looked for ${file})`);
}

async function api(method, p, body) {
  const res = await fetch(base + p, {
    method,
    headers: { authorization: `Bearer ${apiKey()}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const out = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(out.error || `HTTP ${res.status}`);
  return out;
}

try {
  if (cmd === 'import' && rest[0]) {
    const lines = readFileSync(path.resolve(here, rest[0]), 'utf8').split('\n');
    const rows = [];
    const bad = [];
    lines.forEach((l, i) => {
      if (!l.trim()) return;
      try {
        rows.push(JSON.parse(l));
      } catch {
        bad.push(i + 1);
      }
    });
    let added = 0;
    let skipped = 0;
    let total = 0;
    for (let i = 0; i < rows.length; i += 200) {
      const r = await api('POST', '/api/mail/log/import', { rows: rows.slice(i, i + 200) });
      added += r.added;
      skipped += r.skipped;
      total = r.total;
      for (const p of r.problems) console.error(`batch ${i / 200 + 1}: ${p}`);
    }
    console.log(`imported ${added} new, ${skipped} already there, ${bad.length ? `${bad.length} unreadable lines (${bad.slice(0, 10).join(', ')}), ` : ''}log now has ${total} rows`);
  } else if (cmd === 'search') {
    const qs = new URLSearchParams();
    const words = [];
    for (let i = 0; i < rest.length; i++) {
      const m = /^--([a-zA-Z]+)$/.exec(rest[i]);
      if (m) qs.set(m[1], rest[++i] ?? '');
      else words.push(rest[i]);
    }
    if (words.length) qs.set('q', words.join(' '));
    for (const r of await api('GET', `/api/mail/log?${qs}`)) {
      const files = r.attachments.map((a) => a.name).filter(Boolean).join(', ');
      console.log(`${r.at.slice(0, 16).replace('T', ' ')}  ${r.event.padEnd(16)} ${(r.company ?? '').padEnd(22)} ${r.recipients.join(', ')}  ${r.subject ?? ''}${files ? `  [${files}]` : ''}`);
    }
  } else {
    console.error('usage: npm run log -- import <file.jsonl> | search [text] [--company X] [--to X] [--event X] [--limit N]');
    process.exit(2);
  }
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
