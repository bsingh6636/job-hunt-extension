import { createHash, createHmac } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { sealBytes } from './crypto.mjs';

/**
 * Offsite copy of everything to S3-compatible storage (Cloudflare R2: 10 GB free,
 * no egress fees; AWS S3, Backblaze B2 and MinIO work the same).
 *
 * Runs after each local backup (backup.mjs). Nothing leaves the server unencrypted:
 *   - <prefix>db/<name>-<stamp>.sqlite.enc   the daily encrypted database backups, as written
 *                                            locally; the newest `keep` per database stay remote
 *   - <prefix>files/<area>/<path>.enc        attachments (resumes + details), page samples and the
 *                                            manual folder, each file sealed with the backup key
 *                                            (AES-256-GCM); uploaded again only when it changed
 *                                            (sha256 per file in <backupDir>/offsite-manifest.json)
 *
 * Restore: download with any S3 tool (or `npm run backup -- offsite-get <key> <out>`) and
 * decrypt with the same master key. Losing the master key loses the backups.
 *
 * Config (env): JOBHUNT_S3_ENDPOINT (https://<account id>.r2.cloudflarestorage.com),
 * JOBHUNT_S3_BUCKET, JOBHUNT_S3_ACCESS_KEY_ID, JOBHUNT_S3_SECRET_ACCESS_KEY,
 * JOBHUNT_S3_REGION (default auto), JOBHUNT_S3_PREFIX (default jobhunt/), JOBHUNT_S3_KEEP (default 30).
 */

const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const hmac = (key, data) => createHmac('sha256', key).update(data).digest();
/** RFC 3986 encoding as SigV4 wants it; `/` kept in paths. */
const enc = (s, keepSlash) => {
  const e = encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return keepSlash ? e.replace(/%2F/g, '/') : e;
};

/**
 * AWS Signature Version 4: the Authorization header for one request.
 * `headers` are signed as given (lower-case names); include host and x-amz-date.
 */
export function signV4({ method, pathname, query = {}, headers, payloadHash, accessKeyId, secretAccessKey, region, service = 's3', amzDate }) {
  const date = amzDate.slice(0, 8);
  const names = Object.keys(headers).map((h) => h.toLowerCase()).sort();
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v).trim().replace(/\s+/g, ' ')]));
  const canonicalQuery = Object.keys(query)
    .sort()
    .map((k) => `${enc(k)}=${enc(String(query[k]))}`)
    .join('&');
  const canonical = [method, pathname, canonicalQuery, names.map((n) => `${n}:${lower[n]}\n`).join(''), names.join(';'), payloadHash].join('\n');
  const scope = `${date}/${region}/${service}/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonical)].join('\n');
  const kSigning = hmac(hmac(hmac(hmac(`AWS4${secretAccessKey}`, date), region), service), 'aws4_request');
  const signature = createHmac('sha256', kSigning).update(toSign).digest('hex');
  return `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}`;
}

/** Offsite settings from env, or undefined when not configured. Half-configured is an error. */
export function offsiteConfig(env = process.env) {
  const v = {
    endpoint: env.JOBHUNT_S3_ENDPOINT,
    bucket: env.JOBHUNT_S3_BUCKET,
    accessKeyId: env.JOBHUNT_S3_ACCESS_KEY_ID,
    secretAccessKey: env.JOBHUNT_S3_SECRET_ACCESS_KEY,
  };
  const set = Object.values(v).filter(Boolean).length;
  if (set === 0) return undefined;
  if (set < 4) throw new Error('offsite backup: set all of JOBHUNT_S3_ENDPOINT, JOBHUNT_S3_BUCKET, JOBHUNT_S3_ACCESS_KEY_ID, JOBHUNT_S3_SECRET_ACCESS_KEY (or none)');
  if (!/^https:\/\//.test(v.endpoint) && !/^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(v.endpoint)) throw new Error('offsite backup: JOBHUNT_S3_ENDPOINT must be https://');
  return {
    ...v,
    endpoint: v.endpoint.replace(/\/+$/, ''),
    region: env.JOBHUNT_S3_REGION || 'auto',
    prefix: (env.JOBHUNT_S3_PREFIX ?? 'jobhunt/').replace(/^\/+/, ''),
    keep: Math.max(Number(env.JOBHUNT_S3_KEEP) || 30, 1),
  };
}

/** A small S3 client: put, get, list (one prefix), delete. Path-style URLs (R2 and MinIO need them). */
export function createS3({ endpoint, bucket, accessKeyId, secretAccessKey, region, fetch: fetchImpl = fetch, now = () => new Date() }) {
  const base = new URL(endpoint);

  async function request(method, key, { body, query = {} } = {}) {
    const pathname = `${base.pathname.replace(/\/+$/, '')}/${enc(bucket)}${key ? `/${enc(key, true)}` : ''}`;
    const amzDate = now().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
    const payloadHash = sha256(body ?? '');
    const headers = { host: base.host, 'x-amz-date': amzDate, 'x-amz-content-sha256': payloadHash };
    const authorization = signV4({ method, pathname, query, headers, payloadHash, accessKeyId, secretAccessKey, region, amzDate });
    const qs = new URLSearchParams(query).toString();
    const res = await fetchImpl(`${base.origin}${pathname}${qs ? `?${qs}` : ''}`, { method, headers: { ...headers, authorization }, body });
    if (!res.ok && !(method === 'DELETE' && res.status === 404)) {
      const text = await res.text().catch(() => '');
      const code = /<Code>([^<]+)<\/Code>/.exec(text)?.[1];
      throw new Error(`S3 ${method} ${key || bucket}: HTTP ${res.status}${code ? ` ${code}` : ''}`);
    }
    return res;
  }

  return {
    put: (key, body) => request('PUT', key, { body }),
    get: async (key) => Buffer.from(await (await request('GET', key)).arrayBuffer()),
    delete: (key) => request('DELETE', key),
    /** Every key under a prefix (follows continuation tokens). */
    async list(prefix) {
      const keys = [];
      let token;
      do {
        const query = { 'list-type': '2', prefix, ...(token ? { 'continuation-token': token } : {}) };
        const xml = await (await request('GET', '', { query })).text();
        for (const m of xml.matchAll(/<Key>([^<]+)<\/Key>/g)) keys.push(m[1].replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'"));
        token = /<IsTruncated>true<\/IsTruncated>/.test(xml) ? /<NextContinuationToken>([^<]+)<\/NextContinuationToken>/.exec(xml)?.[1] : undefined;
      } while (token);
      return keys;
    },
  };
}

/** Every file under `dir`, as paths relative to it ('/'-separated). Skips temp folders. */
function walk(dir, rel = '') {
  if (!dir || !existsSync(dir)) return [];
  const out = [];
  for (const name of readdirSync(dir)) {
    if (name.startsWith('.tmp-')) continue;
    const full = path.join(dir, name);
    const r = rel ? `${rel}/${name}` : name;
    const st = statSync(full);
    if (st.isDirectory()) out.push(...walk(full, r));
    else if (st.isFile()) out.push(r);
  }
  return out;
}

/**
 * @param {{ s3: ReturnType<typeof createS3>, prefix: string, keep: number, key: Buffer,
 *   backupDir: string, areas: { name: string, dir?: string }[], log?: (s: string) => void }} deps
 */
export function createOffsite({ s3, prefix, keep, key, backupDir, areas, log = () => {} }) {
  const manifestPath = path.join(backupDir, 'offsite-manifest.json');
  const readManifest = () => {
    try {
      return JSON.parse(readFileSync(manifestPath, 'utf8'));
    } catch {
      return {};
    }
  };

  return {
    prefix,
    /** Upload the given local backup files plus every changed data file; prune old remote db backups. */
    async sync(dbFiles = []) {
      const result = { db: 0, files: 0, unchanged: 0, pruned: 0 };
      for (const f of dbFiles) {
        await s3.put(`${prefix}db/${f}`, readFileSync(path.join(backupDir, f)));
        result.db++;
      }
      const manifest = readManifest();
      const seen = {};
      let complete = false;
      try {
        for (const area of areas) {
          for (const rel of walk(area.dir)) {
            const id = `${area.name}/${rel}`;
            const data = readFileSync(path.join(area.dir, rel));
            const hash = sha256(data);
            seen[id] = hash;
            if (manifest[id] === hash) {
              result.unchanged++;
              continue;
            }
            await s3.put(`${prefix}files/${id}.enc`, sealBytes(key, data));
            manifest[id] = hash;
            result.files++;
          }
        }
        complete = true;
      } finally {
        // Keep what was uploaded even when a later put failed, so the next run resumes there.
        // After a full pass, forget files deleted locally (their remote copy stays: a backup should outlive a mistake).
        const out = complete ? Object.fromEntries(Object.entries(manifest).filter(([id]) => id in seen)) : manifest;
        writeFileSync(manifestPath, JSON.stringify(out, null, 1), { mode: 0o600 });
      }

      const remote = (await s3.list(`${prefix}db/`)).map((k) => ({ k, m: /\/(?<name>[a-z]+)-(?<stamp>\d{8}-\d{6})\.sqlite\.enc$/.exec(k) })).filter((x) => x.m);
      const byName = new Map();
      for (const x of remote.sort((a, b) => b.m.groups.stamp.localeCompare(a.m.groups.stamp))) {
        const n = (byName.get(x.m.groups.name) ?? 0) + 1;
        byName.set(x.m.groups.name, n);
        if (n > keep) {
          await s3.delete(x.k);
          result.pruned++;
        }
      }
      log(`offsite: ${result.db} db backups, ${result.files} files uploaded (${result.unchanged} unchanged), ${result.pruned} old db backups pruned`);
      return result;
    },
  };
}

/**
 * The offsite copy for this server (index.mjs, backup-cli.mjs), or undefined when JOBHUNT_S3_* is unset.
 * Areas: uploaded attachments, page samples, the manual folder.
 */
export function offsiteFor(config, key, { env = process.env, log } = {}) {
  const c = offsiteConfig(env);
  if (!c) return undefined;
  return createOffsite({
    s3: createS3(c),
    prefix: c.prefix,
    keep: c.keep,
    key,
    backupDir: config.backupDir,
    areas: [
      { name: 'attachments', dir: config.attachmentsDir },
      { name: 'samples', dir: config.samplesDir },
      { name: 'manual', dir: path.join(config.dataDir, 'manual') },
    ],
    log,
  });
}
