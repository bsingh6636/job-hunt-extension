#!/usr/bin/env node
/**
 * Upload files (resumes) to the job-hunt server and print their attachment ids.
 *
 *   npm run attach -- <file> [file...] [--label "MERN full stack"] [--role "Backend Engineer"] [--tags a,b] [--note "..."] [--link URL]
 *
 * Prints one line per file: `att_<16 hex>  <name>  new | already on server  (<pages> pages, <KB> KB)`.
 * Pass the id in `attachments` of send_mail, reply, create_draft or schedule_mail.
 * The id comes from the file name + content, so the same PDF under the same name
 * always has the same id; the server keeps one copy and answers "already on server"
 * for a repeat, so there is never a separate check call. File bytes go straight
 * from disk to the server and never through an agent's context.
 *
 * Details sent with the file, for agents choosing a resume: the flags above, plus,
 * when the file sits in a resume library that has 00_Master_Index/resume_graph.json
 * (~/Downloads/resume), its library path, category and skills from that index.
 *
 * Server: JOBHUNT_URL (default https://jobhunt.brijeshhq.com).
 * Key (needs mail:draft): JOBHUNT_KEY, else the file JOBHUNT_KEY_FILE, else ~/.config/jobhunt/claude-code.key.
 */
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

const base = (process.env.JOBHUNT_URL || 'https://jobhunt.brijeshhq.com').replace(/\/+$/, '');
// npm run changes the working folder to the package; INIT_CWD is where the command was typed.
const here = process.env.INIT_CWD || process.cwd();

const FLAGS = ['label', 'role', 'tags', 'note', 'link'];
const files = [];
const flags = {};
const argv = process.argv.slice(2).filter((a) => a !== '--');
for (let i = 0; i < argv.length; i++) {
  const m = /^--([a-z]+)(?:=(.*))?$/.exec(argv[i]);
  if (m && FLAGS.includes(m[1])) flags[m[1]] = m[2] ?? argv[++i];
  else files.push(path.resolve(here, argv[i]));
}

function apiKey() {
  if (process.env.JOBHUNT_KEY) return process.env.JOBHUNT_KEY.trim();
  const file = process.env.JOBHUNT_KEY_FILE || path.join(homedir(), '.config', 'jobhunt', 'claude-code.key');
  if (existsSync(file)) return readFileSync(file, 'utf8').trim();
  throw new Error(`no API key: set JOBHUNT_KEY or JOBHUNT_KEY_FILE (looked for ${file})`);
}

/** Library details for a file inside a resume library with a resume_graph.json index, else {}. */
const graphs = new Map();
function libraryDetails(file) {
  for (let dir = path.dirname(file); dir !== path.dirname(dir); dir = path.dirname(dir)) {
    const index = path.join(dir, '00_Master_Index', 'resume_graph.json');
    if (!existsSync(index)) continue;
    if (!graphs.has(index)) {
      try {
        graphs.set(index, JSON.parse(readFileSync(index, 'utf8')));
      } catch {
        graphs.set(index, {});
      }
    }
    const rel = path.relative(dir, file).split(path.sep).join('/');
    const r = graphs.get(index).resumes?.[rel];
    return { source: rel, ...(r?.category ? { category: r.category } : {}), ...(r?.skills?.length ? { skills: r.skills.slice(0, 80) } : {}) };
  }
  return {};
}

if (!files.length) {
  console.error('usage: npm run attach -- <file> [file...] [--label X] [--role X] [--tags a,b] [--note X] [--link URL]');
  process.exit(2);
}

const key = apiKey();
let failed = 0;
for (const file of files) {
  try {
    const data = readFileSync(file);
    const details = { ...libraryDetails(file), ...flags };
    const qs = new URLSearchParams({ name: path.basename(file) });
    if (Object.keys(details).length) qs.set('details', JSON.stringify(details));
    const res = await fetch(`${base}/api/mail/attachments?${qs}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/octet-stream' },
      body: data,
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
    const facts = [body.pages ? `${body.pages} pages` : '', `${Math.round(body.size / 1024)} KB`].filter(Boolean).join(', ');
    console.log(`${body.id}  ${body.name}  ${body.existed ? 'already on server' : 'new'}  (${facts})`);
  } catch (err) {
    failed += 1;
    console.error(`${file}: ${err.message}`);
  }
}
process.exit(failed ? 1 : 0);
