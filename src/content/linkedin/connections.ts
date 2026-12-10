import { profileSlug } from '@shared/contacts';
import { CONNECTIONS } from './selectors';

/**
 * Reads the connection cards already on the connections page, for the
 * Network tab's daily review. Pure DOM reading: no scrolling and no clicks
 * (LinkedIn paused search on the account after an automated run on
 * 2026-11-22, so this page is never scrolled by the extension). The panel
 * merges the rows into contacts (mergeConnections in src/shared/contacts.ts).
 * Unit-tested in tests/contacts.test.ts.
 */
export interface ConnectionRow {
  slug: string;
  name: string;
  headline?: string;
  /** "YYYY-MM-DD" from "Connected on November 16, 2026"; missing when the card shows no date. */
  connectedOn?: string;
}

const clean = (s: string | null | undefined) => (s ?? '').replace(/\s+/g, ' ').trim();

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];

/** "November 16, 2026" -> "2026-11-16". Also accepts "16 November 2026" and 3-letter months. */
export function parseConnectedOn(label: string): string | undefined {
  const text = clean(label).toLowerCase().replace(',', '');
  const m = text.match(/^([a-z]+)\.?\s+(\d{1,2})\s+(\d{4})$/) ?? text.match(/^(\d{1,2})\s+([a-z]+)\.?\s+(\d{4})$/);
  if (!m) return undefined;
  const [monthWord, day] = /^\d/.test(m[1] ?? '') ? [m[2], m[1]] : [m[1], m[2]];
  const month = MONTHS.findIndex((name) => !!monthWord && monthWord.length >= 3 && name.startsWith(monthWord));
  const d = Number(day);
  if (month < 0 || d < 1 || d > 31) return undefined;
  return `${m[3]}-${String(month + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/** Text blocks inside an element, in order: leaf-most <p>/<span> texts, de-duplicated. */
function texts(el: Element): string[] {
  const out: string[] = [];
  for (const node of Array.from(el.querySelectorAll('p, span'))) {
    if (node.querySelector('p, span')) continue; // keep the innermost only
    const t = clean(node.textContent);
    if (t && !out.includes(t)) out.push(t);
  }
  return out;
}

export function readConnections(doc: Document): ConnectionRow[] {
  const rows: ConnectionRow[] = [];
  const seen = new Set<string>();
  for (const card of Array.from(doc.querySelectorAll(CONNECTIONS.card))) {
    const links = Array.from(card.querySelectorAll<HTMLAnchorElement>(CONNECTIONS.profileLink));
    const slug = links.map((a) => profileSlug(a.getAttribute('href') ?? '')).find(Boolean);
    if (!slug || seen.has(slug)) continue;
    // The text link (not the photo link) holds name, then headline.
    const textLink = links.find((a) => !a.querySelector('img') && clean(a.textContent));
    const [name, headline] = textLink ? texts(textLink) : [];
    if (!name) continue;
    let connectedOn: string | undefined;
    for (const p of Array.from(card.querySelectorAll('p, span'))) {
      const label = clean(p.textContent).match(CONNECTIONS.connectedOn)?.[1];
      if (label) {
        connectedOn = parseConnectedOn(label);
        break;
      }
    }
    seen.add(slug);
    rows.push({ slug, name, headline, connectedOn });
  }
  return rows;
}
