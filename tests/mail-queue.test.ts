// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createContactIndex } from '../server/contacted.mjs';
import { createSecretStore } from '../server/secrets.mjs';
import { MAX_ATTEMPTS, createWatcher, retryDelay } from '../server/watch.mjs';

const ME = 'me@example.com';
const MIN = 60_000;

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c();
});

/** A Gmail with a history list we control: deliver() adds a message. */
function setup(consumers: Record<string, (email: string, added: any[]) => Promise<unknown>>, { historyFails = false } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'jobhunt-queue-'));
  const clock = { t: Date.parse('2026-12-22T04:30:00Z') };
  const now = () => new Date(clock.t);
  const secrets = createSecretStore(path.join(dir, 'secrets.sqlite'), { now });
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }), () => secrets.close());
  secrets.accounts.save({ email: ME, refreshToken: 'rt', historyId: '100' });
  const box: { historyId: number; added: { id: string; threadId: string; labelIds: string[]; h: number }[]; failHistory: boolean } = { historyId: 100, added: [], failHistory: historyFails };
  const gmail: any = {
    profile: async () => ({ historyId: String(box.historyId) }),
    history: async (_e: string, start: string) => {
      if (box.failHistory) throw new Error('Gmail 503');
      return { added: box.added.filter((m) => m.h > Number(start)).map(({ h, ...m }) => m), historyId: String(box.historyId) };
    },
    listIds: async () => [],
    getSummary: async (_e: string, id: string) => ({ id, threadId: `t-${id}`, from: 'x@y.z', subject: 's', snippet: '', receivedAt: now().toISOString() }),
  };
  const deliver = (id: string, labelIds = ['INBOX']) => box.added.push({ id, threadId: `t-${id}`, labelIds, h: ++box.historyId });
  const logs: string[] = [];
  const watcher = createWatcher({ secrets, gmail, consumers, now, log: (l) => logs.push(l) });
  return { secrets, watcher, deliver, clock, box, logs };
}

describe('mail queue (no new mail is lost when a consumer fails)', () => {
  it('retries only the contact lookup that failed, without indexing the others twice', async () => {
    let failing = true;
    const reads: string[] = [];
    const env = setup({ contacts: (email, batch) => contacts.onNewMail(email, batch) });
    const contacts = createContactIndex({
      secrets: env.secrets,
      gmail: {
        async getParties(_email: string, id: string) {
          reads.push(id);
          if (failing && id === 'bad') throw new Error('Gmail 503');
          return { id, threadId: id, labelIds: ['SENT'], to: 'hr@example.org' };
        },
      } as any,
    });
    env.deliver('bad', ['SENT']);
    env.deliver('good', ['SENT']);
    await env.watcher.checkAccount(ME);
    expect(env.secrets.mailQueue.list()).toMatchObject([{ messageId: 'bad', pending: ['contacts'] }]);
    failing = false;
    env.clock.t += MIN;
    await env.watcher.checkAccount(ME);
    expect(env.secrets.mailQueue.list()).toEqual([]);
    expect(env.secrets.contacts.seen(ME, 'bad')).toBe(true);
    expect(reads.filter((id) => id === 'good')).toHaveLength(1);
  });

  it('moves the history position and queues the mail in one step; a failing consumer keeps only its own messages', async () => {
    const seen: { a: string[]; b: string[] } = { a: [], b: [] };
    let bFails = true;
    const env = setup({
      a: async (_e, added) => void seen.a.push(...added.map((m) => m.id)),
      b: async (_e, added) => {
        if (bFails) throw new Error('boom');
        seen.b.push(...added.map((m) => m.id));
      },
    });
    env.deliver('m1');
    env.deliver('m2');
    await env.watcher.checkAccount(ME);
    expect(env.secrets.accounts.get(ME)!.historyId).toBe('102');
    expect(seen.a).toEqual(['m1', 'm2']);
    const q = env.secrets.mailQueue.list().sort((x: any, y: any) => x.messageId.localeCompare(y.messageId));
    expect(q.map((r: any) => [r.messageId, r.pending, r.attempts])).toEqual([
      ['m1', ['b'], 1],
      ['m2', ['b'], 1],
    ]);
    expect(q[0].lastError).toBe('b: boom');
    expect(q[0].nextTryAt).toBe(new Date(env.clock.t + MIN).toISOString());

    // Not yet due: nothing runs.
    bFails = false;
    await env.watcher.checkAccount(ME);
    expect(seen.b).toEqual([]);
    // Due: only b runs again, a is not repeated.
    env.clock.t += MIN;
    await env.watcher.checkAccount(ME);
    expect(seen.b).toEqual(['m1', 'm2']);
    expect(seen.a).toEqual(['m1', 'm2']);
    expect(env.secrets.mailQueue.list()).toEqual([]);
  });

  it('isolates one bad message: the rest of the batch goes through at once', async () => {
    const done: string[] = [];
    const env = setup({
      c: async (_e, added) => {
        if (added.some((m) => m.id === 'bad')) throw new Error('cannot parse');
        done.push(...added.map((m) => m.id));
      },
    });
    env.deliver('ok1');
    env.deliver('bad');
    env.deliver('ok2');
    await env.watcher.checkAccount(ME);
    expect(done).toEqual(['ok1', 'ok2']);
    expect(env.secrets.mailQueue.list().map((r: any) => r.messageId)).toEqual(['bad']);
  });

  it('a failed history read moves nothing and queues nothing', async () => {
    const env = setup({ a: async () => {} }, { historyFails: true });
    env.deliver('m1');
    await expect(env.watcher.checkAccount(ME)).rejects.toThrow('Gmail 503');
    expect(env.secrets.accounts.get(ME)!.historyId).toBe('100');
    expect(env.secrets.mailQueue.list()).toEqual([]);
  });

  it('backs off, gives up after MAX_ATTEMPTS keeping the row, and retryFailed puts it back', async () => {
    let fail = true;
    const handled: string[] = [];
    const env = setup({
      x: async (_e, added) => {
        if (fail) throw new Error('down');
        handled.push(...added.map((m) => m.id));
      },
    });
    expect([1, 2, 3, 7, 30].map(retryDelay)).toEqual([MIN, 2 * MIN, 4 * MIN, 60 * MIN, 60 * MIN]);
    env.deliver('m1');
    for (let i = 0; i < MAX_ATTEMPTS; i++) {
      await env.watcher.checkAccount(ME);
      env.clock.t += 61 * MIN;
    }
    const [row] = env.secrets.mailQueue.list();
    expect(row).toMatchObject({ state: 'failed', attempts: MAX_ATTEMPTS });
    expect(env.logs.some((l) => l.includes('gave up'))).toBe(true);
    await env.watcher.checkAccount(ME);
    expect(env.secrets.mailQueue.list()[0].attempts).toBe(MAX_ATTEMPTS); // failed rows wait for a person
    fail = false;
    expect(env.secrets.mailQueue.retryFailed()).toBe(1);
    await env.watcher.checkAccount(ME);
    expect(handled).toEqual(['m1']);
    expect(env.secrets.mailQueue.counts()).toEqual({});
  });

  it('survives a restart: a new watcher picks up what the old one left', async () => {
    const env = setup({ a: async () => Promise.reject(new Error('crash')) });
    env.deliver('m1');
    await env.watcher.checkAccount(ME);
    const handled: string[] = [];
    const again = createWatcher({ secrets: env.secrets, gmail: { history: async () => ({ added: [], historyId: '101' }) } as any, consumers: { a: async (_e, added) => void handled.push(...added.map((m: any) => m.id)) }, now: () => new Date(env.clock.t + 2 * MIN) });
    await again.checkAccount(ME);
    expect(handled).toEqual(['m1']);
  });
});
