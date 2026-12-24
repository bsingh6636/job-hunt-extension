// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FAIL_AFTER, createDelivery, createDigests } from '../server/delivery.mjs';
import { createReminders } from '../server/reminders.mjs';
import { createSecretStore } from '../server/secrets.mjs';

const MIN = 60_000;
const ist = (s: string) => new Date(`${s}:00+05:30`);

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c();
});

function setup({ bot = true, webhook = false } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'jobhunt-delivery-'));
  const clock = { t: ist('2026-12-22T08:30').getTime() };
  const now = () => new Date(clock.t);
  const secrets = createSecretStore(path.join(dir, 'secrets.sqlite'), { now });
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }), () => secrets.close());
  const posted: string[] = [];
  const health: string[] = [];
  let failing = false;
  const fakeBot = {
    canPost: () => bot,
    postNag: async (r: any) => {
      if (failing) throw new Error('Discord unreachable');
      posted.push(`nag:${r.id}`);
      return { messageId: 'm1', pingId: null, channelId: 'c' };
    },
    postText: async (content: string) => {
      if (failing) throw new Error('Discord unreachable');
      posted.push(content);
      return 'm2';
    },
  };
  const fakeWebhook = { status: () => ({ assistantTarget: webhook ? '123:456' : null }), send: async (m: any) => (posted.push(`webhook:${m.content}`), { messageIds: ['w1'] }) };
  const delivery = createDelivery({ secrets, bot: fakeBot, webhook: fakeWebhook, notify: async (_c, text) => void health.push(text), now });
  const reminders = createReminders({ secrets, now, ready: delivery.ready, send: delivery.nag });
  const digests = createDigests({ secrets, delivery, now });
  return { secrets, delivery, reminders, digests, posted, health, clock, fail: (v: boolean) => (failing = v) };
}

describe('delivery health', () => {
  it(`alerts once after ${FAIL_AFTER} failures in a row, and once when it works again; keeps the last delivery time`, async () => {
    const env = setup();
    const r = env.reminders.create({ text: 'Call Rahul', dueAt: new Date(env.clock.t) });
    await env.reminders.tick();
    expect(env.delivery.status().lastDeliveredAt).toBe(new Date(env.clock.t).toISOString());
    env.fail(true);
    for (let i = 0; i < FAIL_AFTER + 2; i++) {
      env.clock.t += 31 * MIN;
      await env.reminders.tick();
    }
    expect(env.health).toHaveLength(1);
    expect(env.health[0]).toMatch(/Discord delivery is failing: 3 tries in a row \(last: Discord unreachable\)/);
    expect(env.delivery.status()).toMatchObject({ failuresInRow: FAIL_AFTER + 2, alerting: true });
    expect(env.secrets.reminders.get(r.id)!.lastError).toBe('Discord unreachable');
    env.fail(false);
    env.clock.t += 31 * MIN;
    await env.reminders.tick();
    expect(env.health[1]).toMatch(/works again/);
    expect(env.delivery.status()).toMatchObject({ failuresInRow: 0, alerting: false });
  });

  it('holds mail and digests on legacy or mismatched webhooks, even for direct delivery calls', async () => {
    const env = setup({ bot: false, webhook: true });
    env.reminders.create({ text: 'Private interview', source: 'mail', dueAt: new Date(env.clock.t) });
    env.clock.t += 30 * MIN;
    for (const target of ['', '123:789', '999:456']) {
      if (target) env.secrets.settings.set({ assistantWebhookTarget: target });
      expect(env.delivery.ready()).toBe(false);
      await env.reminders.tick();
      await env.digests.tick();
      await expect(env.delivery.post('private digest')).rejects.toThrow(/approved/);
      expect(env.posted).toEqual([]);
    }
    env.secrets.settings.set({ assistantWebhookTarget: '123:456' });
    await env.reminders.tick();
    await env.digests.tick();
    expect(env.posted).toHaveLength(2);
  });

  it('uses an approved webhook when there is no bot, and nothing delivers when neither is set', async () => {
    const env = setup({ bot: false, webhook: true });
    env.secrets.settings.set({ assistantWebhookTarget: '123:456' });
    env.reminders.create({ text: 'Pay rent', dueAt: new Date(env.clock.t) });
    await env.reminders.tick();
    expect(env.posted[0]).toMatch(/^webhook:⏰ Pay rent/);
    expect(env.delivery.status().via).toBe('webhook');
    const none = setup({ bot: false, webhook: false });
    expect(none.delivery.ready()).toBe(false);
    expect(none.delivery.status().via).toBeNull();
  });
});

describe('digests', () => {
  it('sends the morning digest at 9:00 and the evening one at 20:00, once each', async () => {
    const env = setup();
    env.reminders.create({ text: 'Overdue thing', dueAt: ist('2026-12-21T10:00') });
    env.reminders.create({ text: 'Later today', dueAt: ist('2026-12-22T15:00') });
    env.reminders.create({ text: 'Digest only', dueAt: ist('2026-12-22T07:00'), nagMinutes: null });
    await env.reminders.tick(); // the digest-only one becomes quiet
    env.posted.length = 0;
    expect(await env.digests.tick()).toEqual({ sent: false }); // 8:30
    env.clock.t = ist('2026-12-22T09:00').getTime();
    expect(await env.digests.tick()).toMatchObject({ sent: true, title: 'Morning digest', open: 3 });
    const text = env.posted.at(-1)!;
    expect(text).toMatch(/^\*\*Morning digest: 3 open\*\*/);
    expect(text).toContain('**Overdue** (1)');
    expect(text).toContain('**Later today** (1)');
    expect(text).toContain('**Quiet (not nagging)** (1)');
    env.clock.t += 10 * MIN;
    expect(await env.digests.tick()).toEqual({ sent: false });
    env.clock.t = ist('2026-12-22T20:01').getTime();
    expect(await env.digests.tick()).toMatchObject({ sent: true, title: 'Evening digest' });
  });

  it('a digest missed while down is sent late (up to 3 hours), never twice; none when nothing is open or turned off', async () => {
    const env = setup();
    env.reminders.create({ text: 'Something', dueAt: ist('2026-12-23T10:00') });
    env.clock.t = ist('2026-12-22T11:30').getTime();
    expect(await env.digests.tick()).toMatchObject({ sent: true, title: 'Morning digest' });
    env.clock.t = ist('2026-12-22T23:30').getTime(); // evening digest more than 3 h late: skipped
    expect(await env.digests.tick()).toEqual({ sent: false });

    const empty = setup();
    empty.clock.t = ist('2026-12-22T09:00').getTime();
    expect(await empty.digests.tick()).toEqual({ sent: false, empty: true });
    expect(empty.posted).toEqual([]);

    const off = setup();
    off.reminders.create({ text: 'x', dueAt: ist('2026-12-23T10:00') });
    off.secrets.settings.set({ reminderDigests: false });
    off.clock.t = ist('2026-12-22T09:00').getTime();
    expect(await off.digests.tick()).toEqual({ sent: false });
  });

  it('a failed digest is tried again next minute', async () => {
    const env = setup();
    env.reminders.create({ text: 'Something', dueAt: ist('2026-12-23T10:00') });
    env.clock.t = ist('2026-12-22T09:00').getTime();
    env.fail(true);
    await expect(env.digests.tick()).rejects.toThrow('Discord unreachable');
    env.fail(false);
    env.clock.t += MIN;
    expect(await env.digests.tick()).toMatchObject({ sent: true });
    expect(env.digests.status().lastSlot).toBe(ist('2026-12-22T09:00').toISOString());
  });
});
