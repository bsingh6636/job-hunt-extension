import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { HttpError } from './http.mjs';

/**
 * Uploaded attachments (resumes), stored once per file name + content.
 *
 * The id is `att_` + the first 16 hex digits of SHA-256(name, NUL, bytes), so the
 * same PDF under the same name always gets the same id, on any machine, and a
 * renamed copy is a different attachment (the recruiter sees the name).
 * Uploading a file the server already has writes no file and answers with the
 * stored copy (`existed: true`); new details sent with it are merged in. So a
 * client always just uploads: there is no separate "do you have it?" call.
 *
 * Layout: <attachmentsDir>/by-id/<id>/<file name>  and  .../<id>/.meta.json
 * Mail tools take the id wherever they take a file name (mail.mjs loadAttachments).
 */

export const ATTACHMENT_ID = /^att_[0-9a-f]{16}$/;
export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;

/** Upload types: what a job application needs. */
export const UPLOAD_TYPES = {
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
};

const META = '.meta.json';
const DETAIL_TEXT = ['label', 'note', 'source', 'category', 'role', 'link'];
const DETAIL_LISTS = ['tags', 'skills'];

export const sha256Hex = (data) => createHash('sha256').update(data).digest('hex');

/** Same name + same bytes = same id. */
export function attachmentIdOf(name, data) {
  return `att_${createHash('sha256').update(String(name)).update('\0').update(data).digest('hex').slice(0, 16)}`;
}

/** A file name safe for a mail header and a file system: base name only, no control or quote characters. */
export function cleanFileName(name) {
  const base = path.basename(String(name ?? '').replace(/\\/g, '/')).replace(/[\u0000-\u001f\u007f"<>|:*?]/g, '').replace(/\s+/g, ' ').trim();
  if (!base || base === '.' || base === '..' || base.startsWith('.')) throw new HttpError(400, 'name: give the file name, for example Brijesh_Resume.pdf');
  if (base.length > 150) throw new HttpError(400, 'name: at most 150 characters');
  const ext = path.extname(base).toLowerCase();
  if (!UPLOAD_TYPES[ext]) throw new HttpError(400, `name: allowed types are ${Object.keys(UPLOAD_TYPES).join(' ')}`);
  return base;
}

/**
 * Optional details about a file, for agents choosing what to attach:
 * label, note, source (path in the resume library), category, role, link (a hosted copy), tags[], skills[].
 */
export function cleanDetails(input) {
  if (input === undefined || input === null || input === '') return {};
  let d = input;
  if (typeof d === 'string') {
    try {
      d = JSON.parse(d);
    } catch {
      throw new HttpError(400, 'details: a JSON object');
    }
  }
  if (typeof d !== 'object' || Array.isArray(d)) throw new HttpError(400, 'details: a JSON object');
  const out = {};
  for (const k of DETAIL_TEXT) {
    if (d[k] === undefined || d[k] === null || d[k] === '') continue;
    const v = String(d[k]).replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
    if (v.length > 500) throw new HttpError(400, `details.${k}: at most 500 characters`);
    if (v) out[k] = v;
  }
  for (const k of DETAIL_LISTS) {
    if (d[k] === undefined || d[k] === null) continue;
    const list = Array.isArray(d[k]) ? d[k] : String(d[k]).split(',');
    const clean = [...new Set(list.map((x) => String(x).trim()).filter(Boolean))];
    if (clean.length > 80 || clean.some((x) => x.length > 60)) throw new HttpError(400, `details.${k}: at most 80 items of 60 characters`);
    if (clean.length) out[k] = clean;
  }
  return out;
}

/** What can be read from a PDF without a parser: page count and the /Title, when not compressed away. */
function pdfFacts(data) {
  const s = data.toString('latin1');
  const pages = (s.match(/\/Type\s*\/Page(?![a-zA-Z])/g) ?? []).length;
  const title = /\/Title\s*\(([^)\\]{1,200})\)/.exec(s)?.[1]?.trim();
  return { ...(pages ? { pages } : {}), ...(title ? { title } : {}) };
}

/** @param {string | undefined} dir JOBHUNT_ATTACHMENTS_DIR; undefined = uploads off */
export function createAttachmentStore(dir) {
  const root = dir ? path.join(dir, 'by-id') : undefined;
  if (root) mkdirSync(root, { recursive: true, mode: 0o700 }); // a fresh box volume has no folder yet

  function need() {
    if (!root) throw new HttpError(400, 'attachments are off: set JOBHUNT_ATTACHMENTS_DIR to the folder they may come from');
    return root;
  }

  /** The one file in an id's folder, or undefined. */
  function fileIn(folder) {
    if (!existsSync(folder)) return undefined;
    const name = readdirSync(folder).find((f) => !f.startsWith('.'));
    return name ? path.join(folder, name) : undefined;
  }

  function readMeta(folder) {
    try {
      return JSON.parse(readFileSync(path.join(folder, META), 'utf8'));
    } catch {
      return {};
    }
  }

  /** Public view of one stored file. Files from before .meta.json existed get what stat can tell. */
  function info(id, full) {
    const folder = path.dirname(full);
    const meta = readMeta(folder);
    const st = statSync(full);
    return {
      id,
      name: path.basename(full),
      size: st.size,
      contentType: UPLOAD_TYPES[path.extname(full).toLowerCase()] ?? 'application/octet-stream',
      uploadedAt: st.birthtime?.getTime() ? st.birthtime.toISOString() : st.mtime.toISOString(),
      ...meta,
    };
  }

  return {
    enabled: Boolean(root),

    /**
     * Store `data` under its id. Same name + bytes again: no file written, `existed: true`,
     * and any new `details` are merged into the stored ones.
     */
    put(name, data, { details, by } = {}) {
      const r = need();
      const clean = cleanFileName(name);
      const extra = cleanDetails(details);
      if (!data?.length) throw new HttpError(400, 'empty file: send the file bytes as the request body');
      if (data.length > MAX_UPLOAD_BYTES) throw new HttpError(413, `file larger than ${MAX_UPLOAD_BYTES / 1024 / 1024} MB`);
      const isPdf = path.extname(clean).toLowerCase() === '.pdf';
      if (isPdf && !data.subarray(0, 1024).includes('%PDF-')) throw new HttpError(400, 'not a PDF: the file does not start with %PDF-');
      const id = attachmentIdOf(clean, data);
      const folder = path.join(r, id);
      const now = new Date().toISOString();

      const have = fileIn(folder);
      if (have) {
        const meta = readMeta(folder);
        const details = { ...(meta.details ?? {}), ...extra };
        if (JSON.stringify(details) !== JSON.stringify(meta.details ?? {})) {
          writeFileSync(path.join(folder, META), JSON.stringify({ ...meta, details, updatedAt: now }, null, 2), { mode: 0o600 });
        }
        return { ...info(id, have), existed: true };
      }

      const meta = {
        id,
        name: clean,
        sha256: sha256Hex(data),
        size: data.length,
        contentType: UPLOAD_TYPES[path.extname(clean).toLowerCase()],
        ...(isPdf ? pdfFacts(data) : {}),
        uploadedAt: now,
        ...(by ? { uploadedBy: by } : {}),
        details: extra,
      };
      mkdirSync(r, { recursive: true, mode: 0o700 });
      // Write into a temp folder, then rename it into place, so a half-written file never has the id.
      const tmp = path.join(r, `.tmp-${id}-${process.pid}-${Date.now()}`);
      mkdirSync(tmp, { mode: 0o700 });
      writeFileSync(path.join(tmp, clean), data, { mode: 0o600 });
      writeFileSync(path.join(tmp, META), JSON.stringify(meta, null, 2), { mode: 0o600 });
      try {
        renameSync(tmp, folder);
      } catch (err) {
        rmSync(tmp, { recursive: true, force: true });
        const won = fileIn(folder); // another upload of the same file got there first
        if (won) return { ...info(id, won), existed: true };
        throw err;
      }
      return { ...info(id, path.join(folder, clean)), existed: false };
    },

    /** Full path of an id's file; 404 when the server does not have it. */
    resolve(id) {
      const r = need();
      if (!ATTACHMENT_ID.test(id)) throw new HttpError(400, `"${id}" is not an attachment id (att_ + 16 hex digits)`);
      const full = fileIn(path.join(r, id));
      if (!full) throw new HttpError(404, `attachment ${id} is not on the server: upload it first (npm run attach -- <file>)`);
      return full;
    },

    /** Public details of one id, or undefined. */
    get(id) {
      if (!root || !ATTACHMENT_ID.test(id)) return undefined;
      const full = fileIn(path.join(root, id));
      return full ? info(id, full) : undefined;
    },

    /** Every stored attachment, newest first. */
    list() {
      if (!root || !existsSync(root)) return [];
      return readdirSync(root)
        .filter((id) => ATTACHMENT_ID.test(id))
        .map((id) => {
          const full = fileIn(path.join(root, id));
          return full ? info(id, full) : undefined;
        })
        .filter(Boolean)
        .sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt));
    },

    /** The folder backups copy (offsite.mjs). */
    root,
  };
}
