import type { Entity, Repository } from './Repository';

/**
 * Repository backed by the local storage server (server/index.mjs) or, in
 * Phase 2, a remote backend with the same routes. See server/app.mjs for
 * the route list. The extension never caches these collections in the
 * browser; every read goes to the server.
 */
export class ApiRepository<T extends Entity> implements Repository<T> {
  constructor(
    private readonly baseUrl: string,
    private readonly collection: string,
    private readonly getToken: () => Promise<string | undefined> = async () => undefined,
  ) {}

  private async request<R>(path: string, init: RequestInit = {}): Promise<R> {
    const token = await this.getToken();
    const url = `${this.baseUrl.replace(/\/$/, '')}/api/${this.collection}${path}`;
    let res: Response;
    try {
      res = await fetch(url, {
        ...init,
        headers: {
          'content-type': 'application/json',
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(init.headers ?? {}),
        },
      });
    } catch {
      throw new Error(`Storage server not reachable at ${this.baseUrl}. Start it with: npm run server`);
    }
    if (!res.ok) {
      let detail = '';
      try {
        detail = ((await res.json()) as { error?: string }).error ?? '';
      } catch {
        /* ignore */
      }
      // A server started before this collection was added: say how to fix it, and
      // keep "(404)" out of the message so get() does not read it as "no such item".
      if (res.status === 404 && /^unknown collection/.test(detail)) {
        throw new Error(
          `The storage server at ${this.baseUrl} is an older version without the "${this.collection}" collection. Stop it (Ctrl+C in its terminal) and run npm run server again.`,
        );
      }
      if (res.status === 401 || res.status === 403) throw new Error(keyProblem(res.status, detail));
      throw new Error(`Storage server ${init.method ?? 'GET'} ${path || '/'} failed (${res.status})${detail ? `: ${detail}` : ''}`);
    }
    return res.status === 204 ? (undefined as R) : ((await res.json()) as R);
  }

  async get(id: string): Promise<T | undefined> {
    try {
      return await this.request<T>(`/${encodeURIComponent(id)}`);
    } catch (err) {
      if (/\(404\)/.test((err as Error).message)) return undefined;
      throw err;
    }
  }
  list() {
    return this.request<T[]>('');
  }
  async put(item: T) {
    await this.request(`/${encodeURIComponent(item.id)}`, { method: 'PUT', body: JSON.stringify(item) });
  }
  async putMany(items: T[]) {
    if (items.length === 0) return;
    await this.request('/bulk', { method: 'POST', body: JSON.stringify(items) });
  }
  async remove(id: string) {
    await this.request(`/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }
  async removeMany(ids: string[]) {
    if (ids.length === 0) return;
    await this.request('/bulk-delete', { method: 'POST', body: JSON.stringify(ids) });
  }
  async clear() {
    await this.request('', { method: 'DELETE' });
  }
  /** Change notifications come from the DATA_CHANGED runtime message; see SwitchingRepository. */
  subscribe(): () => void {
    return () => {};
  }
}

const CREATE_KEY = 'Create one with: npm run keys -- create extension --scopes jobs:read,jobs:write (or in the dashboard at /app, API keys) and paste it in Settings > Storage > API key.';

/** Readable message for a 401/403 from the storage server. */
export function keyProblem(status: number, detail = ''): string {
  if (status === 401) return `The storage server needs an API key, and the one in Settings > Storage is missing or unknown. ${CREATE_KEY}`;
  if (/scope/.test(detail)) return `The API key in Settings > Storage cannot do this (${detail.split(';')[0]}). ${CREATE_KEY}`;
  return `The storage server refused the request (403)${detail ? `: ${detail}` : ''}`;
}

export interface ServerHealth {
  db: string;
  counts: Record<string, number>;
  /** 'read-only' when the key has jobs:read but not jobs:write (nothing can be stored). */
  key?: 'ok' | 'read-only';
}

/** Probe the server with the API key. Resolves with counts or throws a readable error. */
export async function checkServer(baseUrl: string, apiKey = ''): Promise<ServerHealth> {
  let res: Response;
  try {
    res = await fetch(`${baseUrl.replace(/\/$/, '')}/health`, {
      cache: 'no-store',
      headers: apiKey.trim() ? { authorization: `Bearer ${apiKey.trim()}` } : {},
    });
  } catch {
    throw new Error(`Storage server not reachable at ${baseUrl}. Start it with: npm run server`);
  }
  if (res.status === 403) throw new Error(keyProblem(403, ((await res.json().catch(() => ({}))) as { error?: string }).error));
  if (!res.ok) throw new Error(`Storage server health check failed (${res.status})`);
  const body = (await res.json()) as Partial<Omit<ServerHealth, 'key'>> & { key?: string; keyRequired?: boolean };
  if (body.keyRequired && body.key === 'no-jobs-scope') {
    throw new Error(`The API key in Settings > Storage has no jobs:read / jobs:write scope. ${CREATE_KEY}`);
  }
  if (body.keyRequired && body.key !== 'ok' && body.key !== 'read-only') throw new Error(keyProblem(401));
  if (body.key === 'read-only') throw new Error(`The API key in Settings > Storage is read-only (jobs:read without jobs:write), so nothing can be stored. ${CREATE_KEY}`);
  return { db: body.db ?? '', counts: body.counts ?? {}, key: body.key === 'ok' ? 'ok' : undefined };
}
