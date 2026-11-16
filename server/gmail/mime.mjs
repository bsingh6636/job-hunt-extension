import { randomBytes } from 'node:crypto';
import { HttpError } from '../http.mjs';

/**
 * Builds the RFC 2822 message Gmail's API wants as `raw` (base64url). Kept
 * pure so tests can read the exact bytes an agent's mail turns into.
 *
 * Agent input lands in headers (subject, recipients), so a CR or LF there is
 * rejected: otherwise "Subject: hi\r\nBcc: x@evil.com" would add a recipient.
 */
const CRLF = '\r\n';
const EMAIL = /^[^\s@<>,;:"()[\]\\]+@[^\s@<>,;:"()[\]\\]+\.[^\s@<>,;:"()[\]\\]+$/;
const ASCII_PRINTABLE = /^[\x20-\x7e]*$/;

export function assertHeaderSafe(label, value) {
  if (/[\r\n]/.test(String(value))) throw new HttpError(400, `${label} must not contain line breaks`);
}

/** RFC 2047 encoded-word for non-ASCII header text, split so no word exceeds 75 characters or cuts a character. */
export function encodeWord(text) {
  const s = String(text);
  if (ASCII_PRINTABLE.test(s)) return s;
  const words = [];
  let chunk = '';
  for (const ch of s) {
    if (Buffer.byteLength(chunk + ch) > 45) {
      words.push(chunk);
      chunk = '';
    }
    chunk += ch;
  }
  if (chunk) words.push(chunk);
  return words.map((w) => `=?UTF-8?B?${Buffer.from(w).toString('base64')}?=`).join(`${CRLF} `);
}

/** "a@x.com, Name <b@y.com>" or an array of those -> trimmed entries. Commas inside quotes are kept. */
export function parseAddressList(input) {
  if (input === undefined || input === null || input === '') return [];
  const items = Array.isArray(input) ? input : [input];
  const out = [];
  for (const item of items) {
    let current = '';
    let quoted = false;
    for (const ch of String(item)) {
      if (ch === '"') quoted = !quoted;
      if (ch === ',' && !quoted) {
        if (current.trim()) out.push(current.trim());
        current = '';
      } else current += ch;
    }
    if (current.trim()) out.push(current.trim());
  }
  return out;
}

/** The bare, lowercased address of "Name <a@b.com>" or "a@b.com". Throws on anything else. */
export function addressEmail(addr) {
  const m = /<([^<>]+)>\s*$/.exec(addr);
  const email = (m ? m[1] : addr).trim().toLowerCase();
  if (!EMAIL.test(email)) throw new HttpError(400, `"${addr}" is not an email address`);
  return email;
}

/** "Name <a@b.com>" with the name encoded when it is not ASCII. */
export function formatAddress(addr) {
  assertHeaderSafe('address', addr);
  const email = addressEmail(addr);
  const m = /^(.*)<[^<>]+>\s*$/.exec(addr);
  const name = m ? m[1].trim().replace(/^"(.*)"$/, '$1') : '';
  if (!name) return email;
  return ASCII_PRINTABLE.test(name) ? `"${name.replace(/["\\]/g, '')}" <${email}>` : `${encodeWord(name)} <${email}>`;
}

const wrap76 = (b64) => b64.replace(/.{76}/g, `$&${CRLF}`);
const boundary = () => `jh_${randomBytes(12).toString('hex')}`;

function textPart(type, content) {
  return [`Content-Type: ${type}; charset="UTF-8"`, 'Content-Transfer-Encoding: base64', '', wrap76(Buffer.from(content, 'utf8').toString('base64'))].join(CRLF);
}

function multipart(subtype, parts) {
  const b = boundary();
  return [`Content-Type: multipart/${subtype}; boundary="${b}"`, '', ...parts.flatMap((p) => [`--${b}`, p]), `--${b}--`].join(CRLF);
}

function filenameParams(name) {
  assertHeaderSafe('attachment name', name);
  if (ASCII_PRINTABLE.test(name)) {
    const safe = name.replace(/["\\]/g, '_');
    return { type: `; name="${safe}"`, disposition: `; filename="${safe}"` };
  }
  const encoded = encodeURIComponent(name);
  return { type: `; name="${encodeWord(name)}"`, disposition: `; filename*=UTF-8''${encoded}` };
}

function attachmentPart({ filename, contentType, data }) {
  const p = filenameParams(filename);
  return [`Content-Type: ${contentType}${p.type}`, `Content-Disposition: attachment${p.disposition}`, 'Content-Transfer-Encoding: base64', '', wrap76(Buffer.from(data).toString('base64'))].join(CRLF);
}

/**
 * @param {{
 *   from: string, to?: string[], cc?: string[], bcc?: string[], subject?: string,
 *   text?: string, html?: string, inReplyTo?: string, references?: string,
 *   attachments?: { filename: string, contentType: string, data: Buffer }[],
 *   date?: Date,
 * }} m
 * @returns {string} the message, CRLF line endings
 */
export function buildMime(m) {
  const to = (m.to ?? []).map(formatAddress);
  const cc = (m.cc ?? []).map(formatAddress);
  const bcc = (m.bcc ?? []).map(formatAddress);
  if (to.length + cc.length + bcc.length === 0) throw new HttpError(400, 'at least one recipient (to, cc or bcc) is required');
  const subject = m.subject ?? '';
  assertHeaderSafe('subject', subject);
  for (const h of [m.inReplyTo, m.references]) if (h) assertHeaderSafe('reply header', h);

  const headers = [`From: ${formatAddress(m.from)}`];
  if (to.length) headers.push(`To: ${to.join(', ')}`);
  if (cc.length) headers.push(`Cc: ${cc.join(', ')}`);
  // Gmail removes Bcc from the copy recipients see and delivers to these addresses.
  if (bcc.length) headers.push(`Bcc: ${bcc.join(', ')}`);
  headers.push(`Subject: ${encodeWord(subject)}`);
  headers.push(`Date: ${(m.date ?? new Date()).toUTCString().replace('GMT', '+0000')}`);
  if (m.inReplyTo) headers.push(`In-Reply-To: ${m.inReplyTo}`);
  if (m.references) headers.push(`References: ${m.references}`);
  headers.push('MIME-Version: 1.0');

  const text = m.text ?? '';
  let body = m.html ? multipart('alternative', [textPart('text/plain', text), textPart('text/html', m.html)]) : textPart('text/plain', text);
  if (m.attachments?.length) body = multipart('mixed', [body, ...m.attachments.map(attachmentPart)]);
  return `${headers.join(CRLF)}${CRLF}${body}${CRLF}`;
}

export const toBase64Url = (mime) => Buffer.from(mime, 'utf8').toString('base64url');
