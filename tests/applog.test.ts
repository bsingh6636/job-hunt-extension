// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createApp } from '../server/app.mjs';
import { LOG_EVENTS, cleanSendLog, createAppLog, defaultStatus, standardEvent, standardStatus } from '../server/applog.mjs';
import { createSecretStore } from '../server/secrets.mjs';
import { createStore } from '../server/store.mjs';

describe('job-search log standard', () => {
  it('maps older spellings onto the standard events and statuses', () => {
    expect(standardEvent('Follow-up')).toBe('follow_up');
    expect(standardEvent('eligibility_inquiry')).toBe('application');
    expect(standardEvent('application_receipt')).toBe('recruiter_reply');
    expect(standardEvent('delivery_delay')).toBeUndefined();
    expect(standardStatus('gmail_sent_verified')).toBe('sent');
    expect(standardStatus('Cancelled')).toBe('cancelled');
    expect(standardStatus('maybe')).toBeUndefined();
    expect(defaultStatus('recruiter_reply')).toBe('received');
    expect(defaultStatus('interview')).toBe('done');
    for (const e of Object.keys(LOG_EVENTS)) expect(standardEvent(e)).toBe(e);
  });

  it('accepts only mail events in `log` on a send', () => {
    expect(cleanSendLog({ event: 'followup', company: 'Acme' })).toMatchObject({ event: 'follow_up', company: 'Acme' });
    expect(() => cleanSendLog({ event: 'offer' })).toThrow(/add_log_entry/);
    expect(() => cleanSendLog({ status: 'nope' })).toThrow(/not standard/);
  });
});

describe('extension applications go into the log', () => {
  let dir = '';
  let base = '';
  let secrets: ReturnType<typeof createSecretStore>;
  let store: ReturnType<typeof createStore>;
  let app: ReturnType<typeof createApp>;

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'jobhunt-applog-'));
    secrets = createSecretStore(path.join(dir, 'secrets.sqlite'));
    store = createStore(path.join(dir, 'job.sqlite'));
    const appLog = createAppLog({ secrets });
    app = createApp(store, {
      onPut: (c: string, item: any, prev: any) => {
        if (c === 'applications') appLog.recordApplication(item, prev);
        if (c === 'posts') throw new Error('a failing hook must not fail the request');
      },
    });
    await new Promise<void>((resolve) => app.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await new Promise<void>((resolve) => app.close(() => resolve()));
    store.close();
    secrets.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const put = (item: Record<string, unknown> & { id: string }) => fetch(`${base}/api/applications/${item.id}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(item) });

  it('logs a new application and each status change once', async () => {
    const a = { id: 'a1', company: 'Acme', title: 'Backend Engineer', url: 'https://jobs.lever.co/acme/1', ats: 'lever', source: 'autofill', status: 'applied', createdAt: '2026-12-17T10:00:00Z', updatedAt: '2026-12-17T10:00:00Z' };
    expect((await put(a)).status).toBe(200);
    expect((await put({ ...a, notes: 'same status' })).status).toBe(200);
    expect((await put({ ...a, status: 'interview', updatedAt: '2026-12-20T10:00:00Z' })).status).toBe(200);
    await fetch(`${base}/api/applications/bulk`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify([{ ...a, status: 'rejected', updatedAt: '2026-12-22T10:00:00Z' }, { id: 'd1', company: 'Draft Co', status: 'draft' }]) });
    const rows = secrets.appLog.list({ company: 'acme' }).reverse();
    expect(rows.map((r: any) => [r.event, r.status, r.role, r.at])).toEqual([
      ['portal_application', 'done', 'Backend Engineer', '2026-12-17T10:00:00.000Z'],
      ['interview', 'done', 'Backend Engineer', '2026-12-20T10:00:00.000Z'],
      ['rejection', 'done', 'Backend Engineer', '2026-12-22T10:00:00.000Z'],
    ]);
    expect(rows[0]!.extra).toMatchObject({ applicationId: 'a1', url: 'https://jobs.lever.co/acme/1', ats: 'lever' });
    expect(secrets.appLog.list({ company: 'draft' })).toHaveLength(0); // drafts are not logged
    expect((await fetch(`${base}/api/posts/p1`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 'p1' }) })).status).toBe(200);
  });
});
