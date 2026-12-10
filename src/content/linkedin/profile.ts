import { profileSlug } from '@shared/contacts';
import { PROFILE } from './selectors';

/**
 * Reads a LinkedIn profile page (`/in/<slug>/`) for the Network tab. Pure
 * DOM reading, no clicks and no storage: the panel shows the result in
 * editable fields and stores it itself. Unit-tested in tests/contacts.test.ts.
 */
export interface LinkedInProfileSnapshot {
  slug: string;
  name: string;
  headline?: string;
  /** From the top card's "Current company" button; missing when the page shows none. */
  company?: string;
  degree?: '1st' | '2nd' | '3rd';
  /** The Connect button shows "Pending": a request was sent and not yet accepted. */
  pending: boolean;
}

const clean = (s: string | null | undefined) => (s ?? '').replace(/\s+/g, ' ').trim();

function firstText(root: ParentNode, selectors: readonly string[]): { el: Element; text: string } | null {
  for (const sel of selectors) {
    for (const el of Array.from(root.querySelectorAll(sel))) {
      const text = clean(el.textContent);
      if (text) return { el, text };
    }
  }
  return null;
}

/** "(3) Jane Doe | LinkedIn" -> "Jane Doe". */
function nameFromTitle(title: string): string {
  return clean(title.replace(/^\(\d+\+?\)\s*/, '').split('|')[0]);
}

/** The top card: the nearest ancestor of the name that also holds some buttons, at most 6 levels up. */
function topCard(nameEl: Element): Element {
  let el: Element = nameEl;
  for (let i = 0; i < 6 && el.parentElement; i++) {
    el = el.parentElement;
    if (el.querySelectorAll('button, a[role="button"]').length >= 2) return el;
  }
  return el;
}

/** First short text after the name element, inside the top card, that is not a badge or pronoun. */
function headlineAfter(nameEl: Element, card: Element, name: string): string | undefined {
  const walker = card.ownerDocument.createTreeWalker(card, NodeFilter.SHOW_TEXT);
  let passedName = false;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (nameEl.contains(node)) {
      passedName = true;
      continue;
    }
    if (!passedName) continue;
    const parent = node.parentElement;
    if (!parent || parent.closest('button, a[role="button"], script, style')) continue;
    const text = clean(node.textContent);
    if (text.length < 3 || text === name || PROFILE.notHeadline.test(text)) continue;
    return text.length <= 220 ? text : undefined;
  }
  return undefined;
}

function buttonLabel(el: Element): string {
  return clean(el.getAttribute('aria-label') || el.textContent);
}

export function readProfile(doc: Document, url: string): LinkedInProfileSnapshot | null {
  const slug = profileSlug(url);
  if (!slug) return null;

  const nameHit = firstText(doc, PROFILE.name);
  const name = nameHit?.text || nameFromTitle(doc.title);
  if (!name) return null;

  const card = nameHit ? topCard(nameHit.el) : doc.body;
  const headline = firstText(doc, PROFILE.headline)?.text || (nameHit ? headlineAfter(nameHit.el, card, name) : undefined);

  const companyLabel = doc.querySelector(PROFILE.currentCompany)?.getAttribute('aria-label') ?? '';
  const company = clean(companyLabel.match(PROFILE.currentCompanyLabel)?.[1]) || undefined;

  const buttons = Array.from(card.querySelectorAll('button, a[role="button"]'));
  const pending = buttons.some((b) => PROFILE.pendingButton.test(buttonLabel(b)));
  const degreeMatch = clean(card.textContent).match(PROFILE.degree);
  const degree = degreeMatch?.[1] ? (degreeMatch[1].toLowerCase() as LinkedInProfileSnapshot['degree']) : undefined;

  return { slug, name, headline, company, degree, pending };
}
