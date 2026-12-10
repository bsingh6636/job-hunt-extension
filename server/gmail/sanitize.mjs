/**
 * Allowlist sanitizer for HTML that came from someone else's mail and is about
 * to be quoted inside a reply we send (humanize.mjs quoteHtml). No dependency,
 * no DOM: a small tokenizer that only ever emits what it built itself.
 *
 * Guarantees for the returned string:
 *   - only the tags in ALLOWED, each with only the attributes checked below
 *   - no script, style sheets, forms, frames, SVG/MathML, comments or event handlers
 *   - links are http(s) or mailto, images are http(s) (cid: images are not attached to our reply)
 *   - style keeps a short list of text/box properties, no url(), no positioning, no negative margins
 *   - tags are balanced: every element opened here is closed here, and a stray
 *     closing tag is dropped, so quoted mail cannot close our blockquote and
 *     show its text as if it were part of the reply
 *
 * Text is left as it is (entities included); a "<" that does not start a tag is escaped.
 */

const ALLOWED = new Set([
  'a', 'abbr', 'b', 'big', 'blockquote', 'br', 'caption', 'center', 'cite', 'code', 'col', 'colgroup', 'dd', 'del', 'div', 'dl', 'dt', 'em', 'font',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'i', 'img', 'ins', 'li', 'ol', 'p', 'pre', 'q', 's', 'small', 'span', 'strike', 'strong', 'sub', 'sup',
  'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'tr', 'tt', 'u', 'ul', 'wbr',
]);
const VOID = new Set(['br', 'hr', 'img', 'wbr', 'col']);
/** Dropped together with everything up to their closing tag. */
const DROP_CONTENT = new Set([
  'script', 'style', 'head', 'title', 'textarea', 'xmp', 'noscript', 'iframe', 'noembed', 'noframes', 'plaintext', 'template', 'svg', 'math',
  'object', 'embed', 'applet', 'select', 'audio', 'video', 'canvas', 'map', 'frameset',
]);
const TABLE_PARTS = new Set(['caption', 'col', 'colgroup', 'tbody', 'td', 'tfoot', 'th', 'thead', 'tr']);
const MAX_DEPTH = 150;

const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

/** Decode the entities a browser would decode in an attribute value (the common ones; the rest stay literal and are re-escaped). */
function decodeEntities(s) {
  return s.replace(/&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([a-zA-Z]{2,6}));?/g, (m, dec, hex, name) => {
    if (name) return NAMED[name.toLowerCase()] ?? m;
    const code = dec ? parseInt(dec, 10) : parseInt(hex, 16);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
  });
}

const escapeAttr = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function safeUrl(value, schemes) {
  const url = value.trim();
  if (!url || url.length > 2000 || /[\u0000- \u007f]/.test(url)) return '';
  return schemes.test(url) ? url : '';
}

const STYLE_PROP =
  /^(?:color|background-color|font(?:-(?:family|size|style|weight|variant))?|text-(?:align|decoration(?:-line)?|indent|transform)|line-height|letter-spacing|white-space|vertical-align|direction|unicode-bidi|(?:margin|padding)(?:-(?:top|right|bottom|left))?|border(?:-(?:top|right|bottom|left))?(?:-(?:width|style|color))?|border-(?:collapse|spacing|radius)|(?:max-|min-)?width|height|display|list-style(?:-type)?|word-break|word-wrap|overflow-wrap)$/;

function safeStyle(value) {
  const out = [];
  for (const decl of value.split(';')) {
    const i = decl.indexOf(':');
    if (i < 1) continue;
    const prop = decl.slice(0, i).trim().toLowerCase();
    const val = decl.slice(i + 1).trim();
    if (!STYLE_PROP.test(prop) || !val || val.length > 200) continue;
    if (!/^[\w\s.,%#()'"+\-/!]*$/.test(val) || /url\s*\(|expression|javascript|\/\//i.test(val)) continue;
    // A negative margin or indent can pull quoted text up over the reply.
    if (/^(?:margin|text-indent)/.test(prop) && /(?:^|[\s(,])-\s*[\d.]/.test(val)) continue;
    out.push(`${prop}:${val}`);
  }
  return out.join(';');
}

const NUM = /^\d{1,4}%?$/;
const WORD = /^[a-zA-Z]{1,20}$/;
const COLOR = /^#?[a-zA-Z0-9]{1,20}$/;

/** attribute name -> (decoded value, tag) => cleaned value, or '' to drop it. */
const ATTR = {
  dir: (v) => (/^(?:ltr|rtl|auto)$/i.test(v) ? v.toLowerCase() : ''),
  lang: (v) => (/^[a-zA-Z-]{1,20}$/.test(v) ? v : ''),
  class: (v) => v.split(/\s+/).filter((c) => /^[\w-]{1,64}$/.test(c)).slice(0, 20).join(' '),
  style: safeStyle,
  align: (v) => (WORD.test(v) ? v : ''),
  valign: (v) => (WORD.test(v) ? v : ''),
  width: (v) => (NUM.test(v) ? v : ''),
  height: (v) => (NUM.test(v) ? v : ''),
  bgcolor: (v) => (COLOR.test(v) ? v : ''),
};
const TAG_ATTR = {
  a: { href: (v) => safeUrl(v, /^(?:https?:\/\/|mailto:)/i), target: () => '_blank' },
  img: { src: (v) => safeUrl(v, /^https?:\/\//i), alt: (v) => v.slice(0, 300) },
  font: { color: (v) => (COLOR.test(v) ? v : ''), size: (v) => (/^[+-]?\d$/.test(v) ? v : ''), face: (v) => (/^[\w ,'-]{1,100}$/.test(v) ? v : '') },
  table: { border: (v) => (NUM.test(v) ? v : ''), cellpadding: (v) => (NUM.test(v) ? v : ''), cellspacing: (v) => (NUM.test(v) ? v : '') },
  td: { colspan: (v) => (/^\d{1,3}$/.test(v) ? v : ''), rowspan: (v) => (/^\d{1,3}$/.test(v) ? v : '') },
  th: { colspan: (v) => (/^\d{1,3}$/.test(v) ? v : ''), rowspan: (v) => (/^\d{1,3}$/.test(v) ? v : '') },
  ol: { start: (v) => (/^\d{1,5}$/.test(v) ? v : ''), type: (v) => (/^[1aAiI]$/.test(v) ? v : '') },
};

const WS = /[\t\n\f\r ]/;

/**
 * Read a tag starting at html[start] === '<' followed by a letter or '/'.
 * Returns { name, closing, attrs: [name, value][], end } or null when the tag never ends.
 */
function readTag(html, start) {
  let i = start + 1;
  const closing = html[i] === '/';
  if (closing) i++;
  let j = i;
  while (j < html.length && !WS.test(html[j]) && html[j] !== '/' && html[j] !== '>') j++;
  const name = html.slice(i, j).toLowerCase();
  const attrs = [];
  i = j;
  for (;;) {
    while (i < html.length && (WS.test(html[i]) || html[i] === '/')) i++;
    if (i >= html.length) return null;
    if (html[i] === '>') return { name, closing, attrs, end: i + 1 };
    j = i + 1; // the first character belongs to the name even when it is "="
    while (j < html.length && !WS.test(html[j]) && html[j] !== '/' && html[j] !== '>' && html[j] !== '=') j++;
    const attr = html.slice(i, j).toLowerCase();
    i = j;
    while (i < html.length && WS.test(html[i])) i++;
    let value = '';
    if (html[i] === '=') {
      i++;
      while (i < html.length && WS.test(html[i])) i++;
      const q = html[i];
      if (q === '"' || q === "'") {
        const close = html.indexOf(q, i + 1);
        if (close < 0) return null;
        value = html.slice(i + 1, close);
        i = close + 1;
      } else {
        j = i;
        while (j < html.length && !WS.test(html[j]) && html[j] !== '>') j++;
        value = html.slice(i, j);
        i = j;
      }
    }
    attrs.push([attr, value]);
  }
}

function openTag(name, attrs) {
  const seen = new Set();
  let out = `<${name}`;
  for (const [attr, raw] of attrs) {
    if (seen.has(attr)) continue; // a browser keeps the first of a repeated attribute
    seen.add(attr);
    const clean = TAG_ATTR[name]?.[attr] ?? ATTR[attr];
    if (!clean) continue;
    const value = clean(decodeEntities(raw), name);
    if (value) out += ` ${attr}="${escapeAttr(value)}"`;
  }
  return `${out}>`;
}

const escapeText = (s) => s.replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * @param {string} input untrusted HTML (a mail's text/html part)
 * @returns {string} safe, balanced HTML; '' when nothing visible is left
 */
export function sanitizeQuotedHtml(input) {
  const html = String(input ?? '').replace(/\u0000/g, '');
  const stack = [];
  let out = '';
  let i = 0;
  const closeThrough = (index) => {
    while (stack.length > index) out += `</${stack.pop()}>`;
  };

  while (i < html.length) {
    const lt = html.indexOf('<', i);
    if (lt < 0) {
      out += escapeText(html.slice(i));
      break;
    }
    out += escapeText(html.slice(i, lt));
    const next = html[lt + 1] ?? '';

    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4);
      i = end < 0 ? html.length : end + 3;
      continue;
    }
    if (next === '!' || next === '?' || (next === '/' && !/[a-zA-Z]/.test(html[lt + 2] ?? ''))) {
      const end = html.indexOf('>', lt + 1);
      i = end < 0 ? html.length : end + 1;
      continue;
    }
    if (!/[a-zA-Z/]/.test(next)) {
      out += '&lt;';
      i = lt + 1;
      continue;
    }

    const tag = readTag(html, lt);
    if (!tag) break; // an unfinished tag swallows the rest, as it would in a browser
    i = tag.end;
    const { name } = tag;

    if (tag.closing) {
      const at = stack.lastIndexOf(name);
      if (at >= 0) closeThrough(at);
      continue;
    }
    if (DROP_CONTENT.has(name)) {
      const end = html.toLowerCase().indexOf(`</${name}`, i);
      const gt = end < 0 ? -1 : html.indexOf('>', end);
      i = gt < 0 ? html.length : gt + 1;
      continue;
    }
    if (!ALLOWED.has(name)) continue; // unknown tag: keep what is inside it
    if (TABLE_PARTS.has(name)) {
      // Table parts only exist inside a table; a new cell or row ends the open one, as in a browser.
      const table = stack.lastIndexOf('table');
      if (table < 0) continue;
      const enders = name === 'td' || name === 'th' ? ['td', 'th'] : name === 'tr' ? ['tr'] : [];
      for (let k = stack.length - 1; k > table; k--) {
        if (enders.includes(stack[k])) {
          closeThrough(k);
          break;
        }
      }
    }
    if (VOID.has(name)) {
      const t = openTag(name, tag.attrs);
      if (name !== 'img' || / src="/.test(t)) out += t; // an image without a usable address would show as broken
      continue;
    }
    if (stack.length >= MAX_DEPTH) continue;
    out += openTag(name, tag.attrs);
    stack.push(name);
  }
  closeThrough(0);

  const visible = out.replace(/<[^>]*>/g, '').replace(/&nbsp;|&#160;|\s/gi, '');
  return visible || /<img /.test(out) ? out.trim() : '';
}
