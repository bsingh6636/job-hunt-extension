import type { Contact, ContactDetailField, ContactSource, ContactStage, ExtractedPost } from './types';
import type { ConnectionRow } from '../content/linkedin/connections';
import { CONTACT_DETAIL_FIELDS, CONTACT_STAGES } from './types';
import { cleanLink } from './utils/url';

/**
 * Network tab: LinkedIn people you saved, sent a request to, or connected
 * with. Pure functions only (no storage, no DOM), so they are unit-tested in
 * tests/contacts.test.ts. The panel and background store the results in
 * `contactsRepo`.
 */

/** Newest sources kept per contact. */
export const MAX_SOURCES = 20;

/**
 * Public profile id from a profile URL ("https://www.linkedin.com/in/jane-doe-12ab/?x=1"
 * or "/in/jane-doe-12ab"), decoded. Vanity slugs are case-insensitive, so they are
 * lower-cased; LinkedIn's internal "ACoAA..." ids are case-sensitive and kept as
 * they are. Null for anything that is not a person's profile (company pages, posts).
 */
export function profileSlug(url: string | undefined): string | null {
  if (!url) return null;
  let path: string;
  try {
    path = new URL(url, 'https://www.linkedin.com').pathname;
  } catch {
    return null;
  }
  const raw = path.match(/^\/in\/([^/]+)/)?.[1];
  if (!raw) return null;
  let slug: string;
  try {
    slug = decodeURIComponent(raw).trim();
  } catch {
    slug = raw.trim();
  }
  if (!slug) return null;
  return /^ACo[A-Za-z0-9_-]{10,}$/.test(slug) ? slug : slug.toLowerCase();
}

export function contactIdOf(slug: string): string {
  return `li:${slug}`;
}

export function canonicalProfileUrl(slug: string): string {
  return `https://www.linkedin.com/in/${encodeURIComponent(slug)}/`;
}

/**
 * Best guess at the company in a headline: the text after " at " or "@", up
 * to a separator ("|", "•", "·", ",", ";", "(", " - "). "Talent Partner at
 * Acme Corp | Ex-Globex" -> "Acme Corp". Undefined when the headline has no
 * such phrase; a guess, so the panel lets the user correct it.
 */
export function companyFromHeadline(headline: string | undefined): string | undefined {
  if (!headline) return undefined;
  const h = headline.replace(/\s+/g, ' ').trim();
  const m = h.match(/(?:\bat\s+|@\s*)([^|•·,;()]+?)(?=\s*[|•·,;(]|\s[-–—]\s|$)/i);
  let company = m?.[1]?.trim();
  // A sentence-ending dot is not part of the name; "Pvt. Ltd." and "Inc." keep theirs.
  if (company?.endsWith('.') && !/\b(ltd|inc|corp|co|pvt|llc)\.$/i.test(company)) company = company.slice(0, -1).trim();
  if (!company || company.length < 2 || company.length > 60) return undefined;
  return company;
}

const RECRUITER = /\b(recruit\w*|talent\b|hiring\b|hr\b|human resources|staffing|sourc(?:er|ing)\b|headhunt\w*|people partner|ta (?:lead|partner|specialist))/i;

/** True when a headline reads like a recruiter's or HR person's. A default for the checkbox, not a fact. */
export function looksLikeRecruiter(headline: string | undefined): boolean {
  return !!headline && RECRUITER.test(headline);
}

export interface PersonInput extends Partial<Record<ContactDetailField, string>> {
  slug: string;
  name: string;
  headline?: string;
  company?: string;
  recruiter?: boolean;
}

/**
 * The typed details, trimmed, empty ones left out. The post link is cleaned
 * (see cleanLink); text that is not a link is kept as typed rather than lost.
 */
export function contactDetails(input: Partial<Record<ContactDetailField, string | undefined>>): Partial<Pick<Contact, ContactDetailField>> {
  const out: Partial<Pick<Contact, ContactDetailField>> = {};
  for (const key of CONTACT_DETAIL_FIELDS) {
    const value = input[key]?.trim();
    if (value) out[key] = key === 'postUrl' ? cleanLink(value) ?? value : value;
  }
  return out;
}

/** A new contact at stage "saved". Company falls back to the headline guess, recruiter to the headline check. */
export function newContact(person: PersonInput, source: Omit<ContactSource, 'at'>, now: string): Contact {
  const headline = person.headline?.trim() || undefined;
  return {
    ...contactDetails(person),
    id: contactIdOf(person.slug),
    slug: person.slug,
    profileUrl: canonicalProfileUrl(person.slug),
    name: person.name.trim(),
    headline,
    company: person.company?.trim() || companyFromHeadline(headline),
    recruiter: person.recruiter ?? looksLikeRecruiter(headline),
    stage: 'saved',
    savedAt: now,
    sources: [{ ...source, at: now }],
    createdAt: now,
    updatedAt: now,
  };
}

/** The author of a stored LinkedIn post as a contact, or null when the author is not a person (company page) or has no link. */
export function contactFromPost(post: ExtractedPost, now: string): Contact | null {
  const slug = profileSlug(post.author.profileUrl);
  if (!slug) return null;
  return newContact(
    { slug, name: post.author.name || slug, headline: post.author.headline, postUrl: post.url },
    { kind: 'post', postId: post.id, url: post.url },
    now,
  );
}

export function stageRank(stage: ContactStage): number {
  return CONTACT_STAGES.indexOf(stage);
}

const STAGE_TIME: Record<ContactStage, keyof Contact> = {
  saved: 'savedAt',
  requested: 'requestedAt',
  connected: 'connectedAt',
  messaged: 'messagedAt',
  replied: 'repliedAt',
};

/**
 * Move a contact to `stage` and stamp when it happened (first time only).
 * Without `force` a contact never moves backwards, so an automatic update
 * (e.g. "Request sent" pressed again on an old post) cannot undo "messaged".
 * The stage menu in the panel passes force; moving back then clears the
 * dates of the later stages, so "connected" never shows a stale "messaged".
 */
export function setStage(contact: Contact, stage: ContactStage, now: string, opts: { force?: boolean } = {}): Contact {
  if (!opts.force && stageRank(stage) <= stageRank(contact.stage)) return contact;
  const key = STAGE_TIME[stage];
  const next: Contact = { ...contact, stage, [key]: contact[key] ?? now, updatedAt: now };
  for (const later of CONTACT_STAGES.slice(stageRank(stage) + 1)) delete next[STAGE_TIME[later]];
  return next;
}

const COMPANY_SUFFIX = /\b(pvt|private|ltd|limited|inc|incorporated|llc|llp|corp|corporation|co|company|plc|gmbh)\b/g;

/**
 * Key for grouping company names typed in different ways: "Acme Pvt. Ltd."
 * = "ACME" = "acme private limited". Empty for an empty name.
 */
export function companyKey(name: string | undefined): string {
  return (name ?? '')
    .toLowerCase()
    .replace(/[.,&'"()|/\\-]/g, ' ')
    .replace(COMPANY_SUFFIX, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export interface KnownCompany {
  key: string;
  /** The spelling used most recently. */
  name: string;
  people: number;
  lastUsed: string;
}

/** Companies already used on contacts, one per companyKey, most recently used first. */
export function knownCompanies(contacts: Contact[]): KnownCompany[] {
  const by = new Map<string, KnownCompany>();
  for (const c of contacts) {
    const key = companyKey(c.company);
    if (!key) continue;
    const seen = by.get(key);
    if (!seen) by.set(key, { key, name: c.company!.trim(), people: 1, lastUsed: c.updatedAt });
    else {
      seen.people++;
      if (c.updatedAt > seen.lastUsed) Object.assign(seen, { name: c.company!.trim(), lastUsed: c.updatedAt });
    }
  }
  return [...by.values()].sort((a, b) => b.lastUsed.localeCompare(a.lastUsed));
}

export interface CompanyPeers {
  /** Other saved people at the company, most recently updated first. */
  people: Contact[];
  /** Their post-to-discuss links, newest first, no repeats. */
  links: string[];
}

/** Saved people at the same company as `company` (by companyKey), leaving out `exceptId`. */
export function companyPeers(contacts: Contact[], company: string | undefined, exceptId?: string): CompanyPeers {
  const key = companyKey(company);
  if (!key) return { people: [], links: [] };
  const people = contacts.filter((c) => c.id !== exceptId && companyKey(c.company) === key).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const links = [...new Set(people.map((c) => c.postUrl).filter((u): u is string => !!u))];
  return { people, links };
}

function earliest(a: string | undefined, b: string | undefined): string | undefined {
  if (!a) return b;
  if (!b) return a;
  return a < b ? a : b;
}

function sourceKey(s: ContactSource): string {
  return `${s.kind}|${s.postId ?? ''}|${s.url ?? ''}`;
}

/**
 * Combine a stored contact with a fresh one for the same person. Fresh
 * non-empty name/headline/company win (they were just read from LinkedIn);
 * the stage is the further of the two; each stage time is the earliest
 * known; notes and the recruiter tick are kept; sources are unioned.
 * Typed details (post link, topic, email, ...): a fresh non-empty value
 * wins, else the stored one stays, so an automatic update never wipes them.
 */
export function mergeContact(existing: Contact | undefined, incoming: Contact): Contact {
  if (!existing) return incoming;
  const stage = stageRank(incoming.stage) > stageRank(existing.stage) ? incoming.stage : existing.stage;
  const seen = new Set<string>();
  const sources = [...incoming.sources, ...existing.sources]
    .sort((a, b) => b.at.localeCompare(a.at))
    .filter((s) => {
      const k = sourceKey(s);
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .slice(0, MAX_SOURCES);
  return {
    ...existing,
    name: incoming.name || existing.name,
    headline: incoming.headline || existing.headline,
    company: incoming.company || existing.company,
    recruiter: existing.recruiter || incoming.recruiter,
    stage,
    savedAt: earliest(existing.savedAt, incoming.savedAt) ?? existing.savedAt,
    requestedAt: earliest(existing.requestedAt, incoming.requestedAt),
    connectedAt: earliest(existing.connectedAt, incoming.connectedAt),
    messagedAt: earliest(existing.messagedAt, incoming.messagedAt),
    repliedAt: earliest(existing.repliedAt, incoming.repliedAt),
    dismissedAt: existing.dismissedAt ?? incoming.dismissedAt,
    sources,
    notes: existing.notes ?? incoming.notes,
    createdAt: earliest(existing.createdAt ?? existing.savedAt, incoming.createdAt),
    ...contactDetails({ ...existing, ...contactDetails(incoming) }),
    updatedAt: incoming.updatedAt > existing.updatedAt ? incoming.updatedAt : existing.updatedAt,
  };
}

export interface FollowUp {
  contact: Contact;
  /** Whole days since the request was sent / the connection was made. */
  days: number;
}

function daysSince(iso: string | undefined, now: string): number {
  if (!iso) return 0;
  return Math.max(0, Math.floor((Date.parse(now) - Date.parse(iso)) / 86_400_000));
}

/**
 * The "don't forget" lists, oldest first so nobody waits longest:
 * - accepted: you sent them a request, they accepted, you have not messaged yet
 * - newConnections: connected without a tracked request (they invited you,
 *   or you connected before using the Network tab), not messaged, not dismissed
 * - waiting: requests not accepted yet
 */
export function followUpQueue(contacts: Contact[], now: string): { accepted: FollowUp[]; newConnections: FollowUp[]; waiting: FollowUp[] } {
  const by = (key: 'requestedAt' | 'connectedAt') => (a: Contact, b: Contact) => (a[key] ?? '').localeCompare(b[key] ?? '');
  const open = contacts.filter((c) => !c.dismissedAt);
  const connected = open.filter((c) => c.stage === 'connected').sort(by('connectedAt'));
  const since = (key: 'requestedAt' | 'connectedAt') => (contact: Contact) => ({ contact, days: daysSince(contact[key], now) });
  return {
    accepted: connected.filter((c) => c.requestedAt).map(since('connectedAt')),
    newConnections: connected.filter((c) => !c.requestedAt).map(since('connectedAt')),
    waiting: open
      .filter((c) => c.stage === 'requested')
      .sort(by('requestedAt'))
      .map(since('requestedAt')),
  };
}

/** How far back the first connections review stores new connections. */
export const FIRST_REVIEW_DAYS = 14;

/** "YYYY-MM-DD" shifted by whole days. */
function addDays(day: string, n: number): string {
  return new Date(Date.parse(`${day}T12:00:00.000Z`) + n * 86_400_000).toISOString().slice(0, 10);
}

/**
 * Oldest "Connected on" day a review stores as a new contact: the day before
 * the newest connection an earlier review stored, or FIRST_REVIEW_DAYS back
 * on the first review. Derived from the contacts, so it needs no extra state,
 * and years of old connections never flood the list.
 */
export function reviewCutoff(contacts: Contact[], today: string): string {
  const latest = contacts
    .filter((c) => c.connectedAt && c.sources.some((s) => s.kind === 'connections'))
    .reduce<string | undefined>((max, c) => (!max || c.connectedAt! > max ? c.connectedAt : max), undefined);
  return latest ? addDays(latest.slice(0, 10), -1) : addDays(today, -FIRST_REVIEW_DAYS);
}

export interface ConnectionsReview {
  /** Contacts to store: accepted + added, plus quiet fixes (missing connectedAt or headline). */
  changed: Contact[];
  /** Were saved/requested, now connected. */
  accepted: Contact[];
  /** New people connected on or after the cutoff. */
  added: Contact[];
  /** Already connected (or further) in contacts. */
  known: number;
  /** Not in contacts and connected before the cutoff: left alone. */
  older: number;
  /** Not in contacts and the card showed no date: left alone. */
  undated: number;
  cutoff: string;
}

/**
 * The daily review: merge the cards read on the connections page into
 * contacts. People you tracked move to "connected" (with LinkedIn's date);
 * people new since the cutoff are added as connected; everyone else is
 * counted, not stored. Only rows that really change are returned, so a
 * second read the same day writes nothing.
 */
export function mergeConnections(contacts: Contact[], rows: ConnectionRow[], now: string, pageUrl: string): ConnectionsReview {
  const byId = new Map(contacts.map((c) => [c.id, c]));
  const cutoff = reviewCutoff(contacts, now.slice(0, 10));
  const review: ConnectionsReview = { changed: [], accepted: [], added: [], known: 0, older: 0, undated: 0, cutoff };
  const source = { kind: 'connections' as const, url: pageUrl };
  for (const row of rows) {
    // Noon UTC keeps the calendar day in every timezone from UTC-11 to UTC+11.
    const connectedAt = row.connectedOn ? `${row.connectedOn}T12:00:00.000Z` : undefined;
    const existing = byId.get(contactIdOf(row.slug));
    if (existing) {
      if (stageRank(existing.stage) < stageRank('connected')) {
        const moved = setStage(existing, 'connected', connectedAt ?? now);
        const next = mergeContact(moved, { ...moved, headline: existing.headline || row.headline, sources: [{ ...source, at: now }], updatedAt: now });
        review.accepted.push(next);
        review.changed.push(next);
      } else {
        review.known++;
        if ((!existing.connectedAt && connectedAt) || (!existing.headline && row.headline)) {
          review.changed.push({ ...existing, connectedAt: existing.connectedAt ?? connectedAt, headline: existing.headline || row.headline, updatedAt: now });
        }
      }
      continue;
    }
    if (!row.connectedOn) {
      review.undated++;
      continue;
    }
    if (row.connectedOn < cutoff) {
      review.older++;
      continue;
    }
    const added = { ...newContact(row, source, now), stage: 'connected' as const, connectedAt };
    review.added.push(added);
    review.changed.push(added);
  }
  return review;
}
