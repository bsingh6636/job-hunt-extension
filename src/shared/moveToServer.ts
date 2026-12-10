import { sendToRuntime } from './messages';
import { applyKeywords, mergePost } from './posts';
import { hasLegacyUrls, liftLegacyUrls, searchBook } from './searches';
import { checkServer, getSettings, serverKey } from './storage';
import { ApiRepository } from './storage/ApiRepository';
import { LocalRepository } from './storage/LocalRepository';
import type { Entity } from './storage/Repository';
import type { ExtractedPost, SearchPage } from './types';

/**
 * One-time move of data left in chrome.storage.local by the removed "browser"
 * storage mode into the SQLite server. Job data now lives on the server only.
 * The server copy wins where both stores have a row; the browser copy is
 * cleared only after the server accepted it.
 */

/** Collections the old browser mode could hold. Searches go before posts so posts never point at a missing search. */
export const BROWSER_COLLECTIONS = ['searches', 'posts', 'whatsappPosts', 'contacts', 'applications', 'fillReports'] as const;
export type BrowserCollection = (typeof BROWSER_COLLECTIONS)[number];

export interface MoveResult {
  collection: BrowserCollection;
  inBrowser: number;
  added: number;
  updated: number;
}

const earlier = (a: string, b: string) => (a < b ? a : b);
const later = (a: string, b: string) => (a > b ? a : b);

/** Rows the server does not have yet. Rows it has are left as they are. */
export function missingOnServer<T extends Entity>(server: T[], browser: T[]): T[] {
  const have = new Set(server.map((item) => item.id));
  return browser.filter((item) => !have.has(item.id));
}

/** Searches: new ones are added; known ones only widen their first/last seen times. */
export function planSearches(server: SearchPage[], browser: SearchPage[]): SearchPage[] {
  const byId = new Map(server.map((s) => [s.id, s]));
  const out: SearchPage[] = [];
  for (const b of browser) {
    const s = byId.get(b.id);
    if (!s) {
      out.push(b);
      continue;
    }
    const firstSeenAt = earlier(s.firstSeenAt, b.firstSeenAt);
    const lastSeenAt = later(s.lastSeenAt, b.lastSeenAt);
    if (firstSeenAt !== s.firstSeenAt || lastSeenAt !== s.lastSeenAt) out.push({ ...s, firstSeenAt, lastSeenAt });
  }
  return out;
}

/**
 * Posts: new ones are added. A post in both stores is merged with mergePost
 * (server copy as the stored one, so the longer text and all search ids are
 * kept); the browser's status and notes are used only where the server still
 * has "new" / no notes, and the capture times widen instead of moving.
 */
export function planPosts(server: ExtractedPost[], browser: ExtractedPost[]): { added: ExtractedPost[]; updated: ExtractedPost[] } {
  const byId = new Map(server.map((p) => [p.id, p]));
  const added: ExtractedPost[] = [];
  const updated: ExtractedPost[] = [];
  for (const b of browser) {
    const s = byId.get(b.id);
    if (!s) {
      added.push(b);
      continue;
    }
    const merged: ExtractedPost = {
      ...mergePost(s, b),
      capturedAt: earlier(s.capturedAt, b.capturedAt),
      lastSeenAt: later(s.lastSeenAt ?? s.capturedAt, b.lastSeenAt ?? b.capturedAt),
      status: s.status === 'new' ? b.status : s.status,
    };
    const notes = s.notes || b.notes;
    if (notes) merged.notes = notes;
    if (JSON.stringify(merged) !== JSON.stringify(s)) updated.push(merged);
  }
  return { added, updated };
}

/** How many rows each collection still has in chrome.storage.local (only collections with rows). */
export async function browserLeftovers(): Promise<Partial<Record<BrowserCollection, number>>> {
  const out: Partial<Record<BrowserCollection, number>> = {};
  for (const name of BROWSER_COLLECTIONS) {
    const n = (await new LocalRepository<Entity>(name).list()).length;
    if (n > 0) out[name] = n;
  }
  return out;
}

/**
 * Copy everything left in the browser to the server, then clear it from the
 * browser, one collection at a time. Throws (leaving the browser copy of the
 * failing collection in place) when the server is down or refuses the key.
 */
export async function moveBrowserDataToServer(): Promise<MoveResult[]> {
  const settings = await getSettings();
  const { serverUrl, apiKey } = settings.storage;
  await checkServer(serverUrl, apiKey);
  const server = <T extends Entity>(name: BrowserCollection) => new ApiRepository<T>(serverUrl, name, serverKey);
  const local = <T extends Entity>(name: BrowserCollection) => new LocalRepository<T>(name);
  const results: MoveResult[] = [];

  // Searches and posts together: browser posts from before 2026-11-13 still hold
  // their page URLs, which become searches on the way.
  const [srvSearches, brSearches, srvPosts, brPostsRaw] = await Promise.all([
    server<SearchPage>('searches').list(),
    local<SearchPage>('searches').list(),
    server<ExtractedPost>('posts').list(),
    local<ExtractedPost>('posts').list(),
  ]);
  if (brSearches.length > 0 || brPostsRaw.length > 0) {
    const searchWrites = new Map(planSearches(srvSearches, brSearches).map((s) => [s.id, s]));
    const known = new Map(srvSearches.map((s) => [s.id, s]));
    for (const s of searchWrites.values()) known.set(s.id, s);
    const book = searchBook([...known.values()]);
    const brPosts = brPostsRaw.map((p) => (hasLegacyUrls(p) ? liftLegacyUrls(p, book) : p));
    for (const s of book.changed()) searchWrites.set(s.id, s);
    const addedSearches = [...searchWrites.values()].filter((s) => !srvSearches.some((old) => old.id === s.id)).length;

    const { added, updated } = planPosts(srvPosts, brPosts);
    const { include, exclude } = settings.keywords;
    const postWrites = [...added, ...updated].map((p) => applyKeywords(p, include, exclude));

    await server<SearchPage>('searches').putMany([...searchWrites.values()]);
    await server<ExtractedPost>('posts').putMany(postWrites);
    await local('searches').clear();
    await local('posts').clear();
    results.push({ collection: 'searches', inBrowser: brSearches.length, added: addedSearches, updated: searchWrites.size - addedSearches });
    results.push({ collection: 'posts', inBrowser: brPostsRaw.length, added: added.length, updated: updated.length });
  }

  for (const name of BROWSER_COLLECTIONS) {
    if (name === 'searches' || name === 'posts') continue;
    const browser = await local(name).list();
    if (browser.length === 0) continue;
    const add = missingOnServer(await server(name).list(), browser);
    await server(name).putMany(add);
    await local(name).clear();
    results.push({ collection: name, inBrowser: browser.length, added: add.length, updated: 0 });
  }

  for (const { collection } of results) {
    await sendToRuntime('DATA_CHANGED', { collection }).catch(() => undefined);
  }
  return results;
}
