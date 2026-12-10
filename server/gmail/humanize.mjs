/**
 * Make agent-written mail read like mail a person typed in Gmail, and make
 * replies look like Gmail's own replies. Used by mail.mjs for every send,
 * reply, draft and scheduled mail (pass `exact: true` to skip the clean-up).
 *
 * humanizeText(): what agents get wrong most often
 *   - em/en dashes and "--" used as dashes -> a comma, or a hyphen in ranges (2-5)
 *   - markdown: **bold**, __bold__, *italic*, `code`, # headings, * / • bullets, [text](url)
 *   - curly quotes, "…", non-breaking and zero-width spaces (they break copy and paste)
 *   - a literal "\n" instead of line breaks
 *   - paragraphs hard-wrapped at ~72 characters (they show as ragged broken lines)
 *
 * textToHtml(): the HTML part Gmail itself would send for that text.
 * quoteText() / quoteHtml(): the "On <date>, <name> wrote:" block under a reply.
 *   The HTML block quotes the original's own HTML (sanitized) so earlier quotes
 *   stay nested; a plain-text original gets one blockquote per ">" level.
 */

import { sanitizeQuotedHtml } from './sanitize.mjs';

const INVISIBLE = /[​-‍⁠﻿­]/g;
const ODD_SPACES = /[     ]/g;

/** Dashes and quotes, for text and HTML alike. */
function fixCharacters(s) {
  return s
    .replace(INVISIBLE, '')
    .replace(ODD_SPACES, ' ')
    .replace(/[‘’‚′]/g, "'")
    .replace(/[“”„″]/g, '"')
    .replace(/…/g, '...')
    .replace(/(\d)\s*[–—‒]\s*(\d)/g, '$1-$2') // ranges: 2–5 years
    .replace(/[ \t]*[—―–‒]+[ \t]*(?=\n|$)/g, '') // dash at the end of a line
    .replace(/(^|\n)[ \t]*[—―–‒]+[ \t]*/g, '$1') // dash at the start of a line
    .replace(/[ \t]*[—―][ \t]*/g, ', ') // em dash between words
    .replace(/[ \t]+[–‒][ \t]+/g, ', ') // spaced en dash
    .replace(/[–‒]/g, '-')
    .replace(/(\S)[ \t]+--[ \t]+(\S)/g, '$1, $2') // "--" used as a dash (a lone "-- " signature line is kept)
    .replace(/,[ \t]*,/g, ',')
    .replace(/[ \t]+,/g, ',')
    .replace(/,([.!?:;])/g, '$1');
}

const LIST_LINE = /^\s*(?:[-*•+]|\d{1,2}[.)])\s+/;

/** Join lines of a paragraph that an agent wrapped at a fixed width. Lists, short lines and signatures stay as they are. */
function unwrapParagraph(block) {
  const lines = block.split('\n');
  if (lines.length < 2) return block;
  if (lines.some((l) => LIST_LINE.test(l) || /^\s*>/.test(l))) return block;
  const body = lines.slice(0, -1);
  const wrapped = body.every((l) => l.trim().length >= 55 && l.trim().length <= 100) && body.every((l, i) => !/[.!?:]$/.test(l.trim()) || i === body.length - 1 || /^[a-z]/.test(lines[i + 1].trim()));
  return wrapped ? lines.map((l) => l.trim()).join(' ') : block;
}

/** @param {string} input */
export function humanizeText(input) {
  if (!input) return '';
  let s = String(input).replace(/\r\n?/g, '\n');
  if (!s.includes('\n') && s.includes('\\n')) s = s.replace(/\\n/g, '\n');
  s = fixCharacters(s);
  s = s
    .replace(/^[ \t]*#{1,6}[ \t]+/gm, '') // headings
    .replace(/^([ \t]*)[*•+][ \t]+/gm, '$1- ') // bullets
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/__(.+?)__/g, '$1')
    .replace(/(^|[\s(])\*(\S(?:[^*\n]*\S)?)\*(?=[\s).,!?:;]|$)/g, '$1$2')
    .replace(/(^|[\s(])_(\S(?:[^_\n]*\S)?)_(?=[\s).,!?:;]|$)/g, '$1$2')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/g, (_, text, url) => (text.trim() === url ? url : `${text} (${url})`))
    .replace(/^[ \t]*([-*_])(?:[ \t]*\1){2,}[ \t]*$/gm, ''); // --- rules
  s = s
    .split(/\n[ \t]*\n/)
    .map(unwrapParagraph)
    .join('\n\n')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n');
  return s.trim();
}

/** Same character clean-up for agent-written HTML (no markdown rules there). */
export const humanizeHtml = (html) => (html ? fixCharacters(String(html)) : '');

const escapeHtml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
/** Link the URLs in already-escaped text. A URL ends before an escaped <, > or " (as in "<https://x.com>") and before closing punctuation. */
const linkify = (escaped) =>
  escaped.replace(/\bhttps?:\/\/(?:(?!&(?:lt|gt|quot);)[^\s<])+/g, (match) => {
    const url = match.replace(/[.,;:!?)\]']+$/, '');
    return url.length > 8 ? `<a href="${url}">${url}</a>${match.slice(url.length)}` : match;
  });

/** The HTML Gmail would send for plain text: one div per line, an empty line as <div><br></div>. */
export function textToHtml(text) {
  const lines = String(text ?? '').split('\n');
  return `<div dir="ltr">${lines.map((l) => (l.trim() ? `<div>${linkify(escapeHtml(l))}</div>` : '<div><br></div>')).join('')}</div>`;
}

/** Name and address of a From header: `"HR Name" <hr@acme.com>`, `hr@acme.com`. */
function sender(from) {
  const raw = String(from ?? '').trim();
  const m = /^(.*?)<([^<>\s]+@[^<>\s]+)>$/.exec(raw);
  if (m) return { name: m[1].trim().replace(/^"(.*)"$/, '$1').replace(/\\(.)/g, '$1'), email: m[2] };
  return /^[^\s<>@]+@[^\s<>@]+$/.test(raw) ? { name: '', email: raw } : { name: raw, email: '' };
}

function attributionParts(orig) {
  const d = new Date(orig.receivedAt ?? orig.date ?? Date.now());
  const day = d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
  const time = d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  return { when: `On ${day} at ${time}`, ...sender(orig.from) };
}

/** "On Thu, Nov 27, 2026 at 10:15 AM HR Name <hr@acme.com> wrote:" as Gmail writes it (server local time). A bare address is written <hr@acme.com>, like Gmail. */
export function attribution(orig) {
  const { when, name, email } = attributionParts(orig);
  return `${[when, name, email && `<${email}>`].filter(Boolean).join(' ')} wrote:`;
}

/** The same line for the HTML part: the address is a mailto link inside the angle brackets, like Gmail. */
function attributionHtml(orig) {
  const { when, name, email } = attributionParts(orig);
  const who = [name && escapeHtml(name), email && `&lt;<a href="mailto:${escapeHtml(email)}">${escapeHtml(email)}</a>&gt;`].filter(Boolean).join(' ');
  return `${[when, who].filter(Boolean).join(' ')} wrote:`;
}

const QUOTE_STYLE = 'margin:0px 0px 0px 0.8ex;border-left:1px solid rgb(204,204,204);padding-left:1ex';
const ATTRIBUTION_LINE = /^On .{5,300}\bwrote:$/;

/** Split a plain-text line into its quote depth (leading ">" markers) and the text after them. */
function quoteDepth(line) {
  const m = /^(?:>[ \t]?)+/.exec(line);
  return m ? { depth: m[0].replace(/[^>]/g, '').length, content: line.slice(m[0].length) } : { depth: 0, content: line };
}

/**
 * Plain text as lines of { depth, content }. An attribution a mail program
 * wrapped ("On ..., Name <" / "name@x.com> wrote:") is put back on one line,
 * so an address never stands alone on the next line.
 */
function quoteLines(text) {
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').trim().split('\n').map(quoteDepth);
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    let { depth, content } = lines[i];
    if (/^On\s/.test(content) && !/wrote:$/.test(content)) {
      let joined = content;
      for (let n = 1; n <= 2 && i + n < lines.length && lines[i + n].depth === depth && lines[i + n].content.trim(); n++) {
        joined += (joined.endsWith('<') ? '' : ' ') + lines[i + n].content.trim();
        if (ATTRIBUTION_LINE.test(joined)) {
          content = joined;
          i += n;
          break;
        }
      }
    }
    out.push({ depth, content });
  }
  return out;
}

/** Plain-text quote block under a reply: "> " in front of each line, ">>" for what was already quoted (as Gmail writes it). */
export function quoteText(orig) {
  const body = quoteLines(orig.text).map(({ depth, content }) => {
    const line = depth ? `${'>'.repeat(depth)}${content ? ` ${content}` : ''}` : content;
    return line ? (line.startsWith('>') ? `>${line}` : `> ${line}`) : '>';
  });
  return `${attribution(orig)}\n${body.join('\n')}`;
}

/**
 * HTML for a mail that only has plain text: one div per line, and each level
 * of ">" becomes a nested blockquote, so no quote marker is shown as text.
 * Empty lines between two levels are dropped (the blockquote already separates them).
 */
function plainQuoteHtml(text) {
  const lines = quoteLines(text);
  const blank = (l) => !l.content.trim();
  let html = '';
  let depth = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (blank(line)) {
      let a = i - 1;
      while (a >= 0 && blank(lines[a])) a--;
      let b = i + 1;
      while (b < lines.length && blank(lines[b])) b++;
      if (a < 0 || b >= lines.length || lines[a].depth !== line.depth || lines[b].depth !== line.depth) continue;
    }
    for (; depth < line.depth; depth++) html += `<blockquote class="gmail_quote" style="${QUOTE_STYLE}">`;
    for (; depth > line.depth; depth--) html += '</blockquote>';
    if (blank(line)) html += '<div><br></div>';
    else {
      let cell = linkify(escapeHtml(line.content));
      if (ATTRIBUTION_LINE.test(line.content)) cell = cell.replace(/&lt;([^\s<>&"]+@[^\s<>&"]+)&gt;/g, '&lt;<a href="mailto:$1">$1</a>&gt;');
      html += `<div>${cell}</div>`;
    }
  }
  for (; depth > 0; depth--) html += '</blockquote>';
  return `<div dir="ltr">${html}</div>`;
}

/** One line as textToHtml writes it: <div>text</div>, <div><br></div>, links allowed. */
const LINE_DIV = '<div>((?:[^<]|<br>|<a [^<>]*>[^<]*</a>)*)</div>';
const FLAT_BLOCK = new RegExp(`<div dir="ltr">((?:${LINE_DIV})+)</div>`, 'g');
const decodeLine = (s) =>
  s
    .replace(/<br>/g, '')
    .replace(/<a [^<>]*>([^<]*)<\/a>/g, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&');

/**
 * Mail sent before quoted history became nested HTML (and some other
 * programs) put the quote in the HTML part as plain lines: "&gt; text",
 * "&gt;&gt; text" and an attribution cut after "&lt;". Quoting that HTML
 * as it is shows the markers and a lone "<" in every later reply. Each such
 * block of plain line divs is rebuilt from its lines like a plain-text
 * original: one nested blockquote per ">" level, attribution on one line.
 * Blocks without those signs are left alone.
 */
export function repairFlatQuotes(html) {
  return String(html ?? '').replace(FLAT_BLOCK, (block, inner) => {
    const lines = [...inner.matchAll(new RegExp(LINE_DIV, 'g'))].map((m) => decodeLine(m[1]));
    const markers = lines.filter((l) => /^>/.test(l)).length;
    const cutAttribution = lines.some((l, i) => /^(?:>[ \t]?)*On\s/.test(l) && !/wrote:$/.test(l) && /wrote:$/.test(lines[i + 1] ?? ''));
    return markers >= 2 || cutAttribution ? plainQuoteHtml(lines.join('\n')) : block;
  });
}

/** Above this the mail's own HTML is not quoted; its plain text is used instead. */
const MAX_QUOTED_HTML = 2_000_000;

/**
 * Gmail's HTML quote block under a reply. The original's own HTML is quoted
 * when it has one (sanitized, see sanitize.mjs), so the quotes it already
 * carries stay nested blockquotes; otherwise its plain text is converted.
 * @param {{ from?: string, receivedAt?: string, date?: string, text?: string, html?: string }} orig
 */
export function quoteHtml(orig) {
  const own = orig.html && orig.html.length <= MAX_QUOTED_HTML ? repairFlatQuotes(sanitizeQuotedHtml(orig.html)) : '';
  return (
    `<div class="gmail_quote gmail_quote_container"><div dir="ltr" class="gmail_attr">${attributionHtml(orig)}<br></div>` +
    `<blockquote class="gmail_quote" style="${QUOTE_STYLE}">${own || plainQuoteHtml(orig.text)}</blockquote></div>`
  );
}
