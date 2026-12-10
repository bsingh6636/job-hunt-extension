import { checkServer, getSettings } from '@shared/storage';

export interface ServerStatus {
  url: string;
  ok: boolean;
  message: string;
  counts?: Record<string, number>;
  db?: string;
}

/** Whether the storage server (the only place job data lives) is reachable with the saved key. */
export async function storageStatus(): Promise<ServerStatus> {
  const { storage } = await getSettings();
  try {
    const health = await checkServer(storage.serverUrl, storage.apiKey);
    return {
      url: storage.serverUrl,
      ok: true,
      message: `Storing in SQLite on this laptop (${health.db})`,
      counts: health.counts,
      db: health.db,
    };
  } catch (err) {
    return { url: storage.serverUrl, ok: false, message: (err as Error).message };
  }
}
