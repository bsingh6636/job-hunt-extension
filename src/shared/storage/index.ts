import { onMessage, sendToRuntime } from '../messages';
import type { Application, Contact, ExtractedPost, FillReport, Profile, SearchPage, Settings, WhatsAppPost } from '../types';
import { DEFAULT_SETTINGS } from '../types';
import { ApiRepository } from './ApiRepository';
import { LocalValueStore } from './LocalRepository';
import type { Entity, Repository } from './Repository';

/**
 * Single place that decides where data lives.
 *
 * - settings and profile: chrome.storage.local (the settings hold the server
 *   URL and API key, so they cannot live behind the server)
 * - posts, searches, WhatsApp posts, contacts, applications, fill reports:
 *   the local SQLite server only (ServerRepository). Nothing is cached in the
 *   browser. Data left by the removed "browser" mode is moved once with
 *   moveBrowserDataToServer() (src/shared/moveToServer.ts).
 */
export const profileStore = new LocalValueStore<Profile>('profile');
export const settingsStore = new LocalValueStore<Settings>('settings');

export async function getSettings(): Promise<Settings> {
  const saved = await settingsStore.get();
  return {
    ...DEFAULT_SETTINGS,
    ...saved,
    keywords: { ...DEFAULT_SETTINGS.keywords, ...saved?.keywords },
    extract: { ...DEFAULT_SETTINGS.extract, ...saved?.extract },
    whatsapp: { ...DEFAULT_SETTINGS.whatsapp, ...saved?.whatsapp },
    autofill: { ...DEFAULT_SETTINGS.autofill, ...saved?.autofill },
    storage: { ...DEFAULT_SETTINGS.storage, ...saved?.storage },
  };
}

/** The API key from Settings > Storage, read fresh so a newly pasted key applies at once. */
export async function serverKey(): Promise<string | undefined> {
  return (await getSettings()).storage.apiKey.trim() || undefined;
}

/** ApiRepository that follows the server URL in Settings and tells open views when data changed. */
class ServerRepository<T extends Entity> implements Repository<T> {
  private api: ApiRepository<T> | null = null;
  private apiUrl = '';
  private readonly listeners = new Set<() => void>();

  constructor(private readonly name: string) {}

  private async target(): Promise<Repository<T>> {
    const { storage } = await getSettings();
    if (!this.api || this.apiUrl !== storage.serverUrl) {
      this.api = new ApiRepository<T>(storage.serverUrl, this.name, serverKey);
      this.apiUrl = storage.serverUrl;
    }
    return this.api;
  }

  private async changed(): Promise<void> {
    for (const l of this.listeners) l();
    try {
      await sendToRuntime('DATA_CHANGED', { collection: this.name });
    } catch {
      // nobody else listening
    }
  }

  async get(id: string) {
    return (await this.target()).get(id);
  }
  async list() {
    return (await this.target()).list();
  }
  async put(item: T) {
    await (await this.target()).put(item);
    await this.changed();
  }
  async putMany(items: T[]) {
    await (await this.target()).putMany(items);
    await this.changed();
  }
  async remove(id: string) {
    await (await this.target()).remove(id);
    await this.changed();
  }
  async removeMany(ids: string[]) {
    await (await this.target()).removeMany(ids);
    await this.changed();
  }
  async clear() {
    await (await this.target()).clear();
    await this.changed();
  }

  subscribe(listener: (items: T[]) => void): () => void {
    const refetch = () => {
      void this.list()
        .then(listener)
        .catch(() => listener([]));
    };
    this.listeners.add(refetch);
    const unsubMsg = onMessage({
      DATA_CHANGED: ({ collection }) => {
        if (collection === this.name) refetch();
      },
    });
    const unsubSettings = settingsStore.subscribe(refetch);
    return () => {
      this.listeners.delete(refetch);
      unsubMsg();
      unsubSettings();
    };
  }
}

export const postsRepo: Repository<ExtractedPost> = new ServerRepository<ExtractedPost>('posts');
/** LinkedIn search/feed pages posts were captured from, one row per URL; posts point here with searchIds. */
export const searchesRepo: Repository<SearchPage> = new ServerRepository<SearchPage>('searches');
/** WhatsApp group job posts: a separate collection, never mixed with LinkedIn posts. */
export const whatsappRepo: Repository<WhatsAppPost> = new ServerRepository<WhatsAppPost>('whatsappPosts');
/** LinkedIn people for the Network tab (saved, request sent, connected, messaged), one row per profile. */
export const contactsRepo: Repository<Contact> = new ServerRepository<Contact>('contacts');
export const applicationsRepo: Repository<Application> = new ServerRepository<Application>('applications');
export const fillReportsRepo: Repository<FillReport & { id: string }> = new ServerRepository<FillReport & { id: string }>('fillReports');

export { checkServer, keyProblem } from './ApiRepository';
export type { Repository, ValueStore } from './Repository';
