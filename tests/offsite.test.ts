// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openBytes } from '../server/crypto.mjs';
import { createOffsite, createS3, offsiteConfig, signV4 } from '../server/offsite.mjs';

/** An in-memory S3 bucket behind a fetch function: PUT, GET, DELETE, ListObjectsV2. */
function fakeS3() {
  const objects = new Map<string, Buffer>();
  const calls: { method: string; key: string; auth: string }[] = [];
  const fetch = async (url: string, init: { method: string; headers: Record<string, string>; body?: Buffer }) => {
    const u = new URL(url);
    const [, bucket, ...rest] = u.pathname.split('/');
    const key = decodeURIComponent(rest.join('/'));
    calls.push({ method: init.method, key, auth: init.headers.authorization ?? "" });
    expect(bucket).toBe('bkt');
    expect(init.headers['x-amz-content-sha256']).toBe(createHash('sha256').update(init.body ?? '').digest('hex'));
    if (init.method === 'PUT') {
      objects.set(key, Buffer.from(init.body!));
      return new Response('', { status: 200 });
    }
    if (init.method === 'DELETE') return new Response(null, { status: objects.delete(key) ? 204 : 404 });
    if (init.method === 'GET' && u.searchParams.get('list-type') === '2') {
      const prefix = u.searchParams.get('prefix') ?? '';
      const keys = [...objects.keys()].filter((k) => k.startsWith(prefix));
      return new Response(`<ListBucketResult>${keys.map((k) => `<Contents><Key>${k}</Key></Contents>`).join('')}<IsTruncated>false</IsTruncated></ListBucketResult>`);
    }
    const o = objects.get(key);
    return o ? new Response(new Uint8Array(o)) : new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 });
  };
  return { objects, calls, fetch };
}

describe('offsite backup (S3 / Cloudflare R2)', () => {
  let dir = '';
  beforeAll(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'jobhunt-offsite-'));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('signs like AWS SigV4 (AWS test suite "get-vanilla")', () => {
    const auth = signV4({
      method: 'GET',
      pathname: '/',
      headers: { host: 'example.amazonaws.com', 'x-amz-date': '20150830T123600Z' },
      payloadHash: createHash('sha256').update('').digest('hex'),
      accessKeyId: 'AKIDEXAMPLE',
      secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY',
      region: 'us-east-1',
      service: 'service',
      amzDate: '20150830T123600Z',
    });
    expect(auth).toBe(
      'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31',
    );
  });

  it('reads config from env: none, all, or an error', () => {
    expect(offsiteConfig({})).toBeUndefined();
    expect(() => offsiteConfig({ JOBHUNT_S3_BUCKET: 'b' })).toThrow(/set all of/);
    const all = { JOBHUNT_S3_ENDPOINT: 'https://acc.r2.cloudflarestorage.com/', JOBHUNT_S3_BUCKET: 'b', JOBHUNT_S3_ACCESS_KEY_ID: 'a', JOBHUNT_S3_SECRET_ACCESS_KEY: 's' };
    expect(offsiteConfig(all)).toMatchObject({ endpoint: 'https://acc.r2.cloudflarestorage.com', region: 'auto', prefix: 'jobhunt/', keep: 30 });
    expect(() => offsiteConfig({ ...all, JOBHUNT_S3_ENDPOINT: 'http://evil.example' })).toThrow(/https/);
  });

  it('uploads db backups and changed files encrypted, skips unchanged files, prunes old db backups', async () => {
    const s3fake = fakeS3();
    const key = randomBytes(32);
    const backupDir = path.join(dir, 'backups');
    const attach = path.join(dir, 'attach');
    mkdirSync(path.join(attach, 'by-id', 'att_0123456789abcdef'), { recursive: true });
    mkdirSync(backupDir, { recursive: true });
    writeFileSync(path.join(attach, 'by-id', 'att_0123456789abcdef', 'cv.pdf'), '%PDF-1.4 cv');
    writeFileSync(path.join(attach, 'by-id', 'att_0123456789abcdef', '.meta.json'), '{"name":"cv.pdf"}');
    const stamps = ['20261201-000000', '20261202-000000', '20261203-000000'];
    for (const s of stamps) writeFileSync(path.join(backupDir, `secrets-${s}.sqlite.enc`), `db ${s}`);

    const s3 = createS3({ endpoint: 'https://acc.r2.example', bucket: 'bkt', accessKeyId: 'AK', secretAccessKey: 'SK', region: 'auto', fetch: s3fake.fetch as any });
    const offsite = createOffsite({ s3, prefix: 'jobhunt/', keep: 2, key, backupDir, areas: [{ name: 'attachments', dir: attach }, { name: 'samples', dir: path.join(dir, 'missing') }] });

    const r1 = await offsite.sync(stamps.map((s) => `secrets-${s}.sqlite.enc`));
    expect(r1).toEqual({ db: 3, files: 2, unchanged: 0, pruned: 1 });
    expect([...s3fake.objects.keys()].sort()).toEqual([
      'jobhunt/db/secrets-20261202-000000.sqlite.enc',
      'jobhunt/db/secrets-20261203-000000.sqlite.enc',
      'jobhunt/files/attachments/by-id/att_0123456789abcdef/.meta.json.enc',
      'jobhunt/files/attachments/by-id/att_0123456789abcdef/cv.pdf.enc',
    ]);
    const stored = s3fake.objects.get('jobhunt/files/attachments/by-id/att_0123456789abcdef/cv.pdf.enc')!;
    expect(stored.toString()).not.toContain('PDF'); // encrypted
    expect(openBytes(key, stored).toString()).toBe('%PDF-1.4 cv');
    expect(s3fake.calls.every((c) => c.auth.startsWith('AWS4-HMAC-SHA256 Credential=AK/'))).toBe(true);

    // Nothing changed: no file uploads. A changed file goes up again.
    const r2 = await offsite.sync([]);
    expect(r2).toMatchObject({ db: 0, files: 0, unchanged: 2 });
    writeFileSync(path.join(attach, 'by-id', 'att_0123456789abcdef', '.meta.json'), '{"name":"cv.pdf","details":{"label":"x"}}');
    expect((await offsite.sync([])).files).toBe(1);

    // Download and decrypt, as `npm run backup -- offsite-get` does.
    expect(openBytes(key, await s3.get('jobhunt/files/attachments/by-id/att_0123456789abcdef/.meta.json.enc')).toString()).toContain('label');
    await expect(s3.get('jobhunt/nope')).rejects.toThrow(/404 NoSuchKey/);
  });
});
