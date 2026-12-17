import http from 'node:http';
import { hasScope } from './auth.mjs';
import { HttpError, readJson } from './http.mjs';
import { isSampleId, samplesIndexHtml } from './samples.mjs';

const KEY_HINT = 'create one with: npm run keys -- create extension --scopes jobs:read,jobs:write (or in the dashboard at /app), then paste it in the extension under Settings > Storage';

/** Throws 401/403 unless the caller may use job data in this way. */
function requireJobScope(auth, req, scope) {
  const principal = auth.authenticate(req);
  if (!principal) throw new HttpError(401, `job data needs an API key: ${KEY_HINT}`);
  if (!hasScope(principal, scope)) throw new HttpError(403, `this API key lacks the "${scope}" scope; ${KEY_HINT}`);
}

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/** What a browser tab gets for a sample page without a login: where to log in, and a same-origin link back (that one carries the cookie). */
function samplesLoginHtml(pathname, status) {
  const back = escapeHtml(pathname);
  const why = status === 403 ? 'This login cannot read job data (it needs the "jobs:read" scope or an admin key).' : 'Page samples need a login.';
  return `<!doctype html><meta charset="utf-8"><title>Login needed</title>
<p>${why}</p>
<p>1. <a href="/app" target="_blank" rel="noopener">Log in to the dashboard</a> with your admin key (opens a new tab).</p>
<p>2. Then <a href="${back}">open this page again</a>.</p>`;
}

/** What /health says about the caller's key, without failing. */
function keyStatus(auth, req) {
  const sent = /^Bearer\s+\S+$/i.test(req.headers.authorization ?? '');
  const principal = auth.authenticate(req);
  if (!principal) return sent ? 'unknown' : 'missing';
  return hasScope(principal, 'jobs:write') ? 'ok' : hasScope(principal, 'jobs:read') ? 'read-only' : 'no-jobs-scope';
}

/**
 * Tiny HTTP API over the store. No framework, no dependencies.
 *
 *   GET    /health                       -> { ok, db, counts }
 *   GET    /api/:collection              -> T[]
 *   GET    /api/:collection/:id          -> T | 404
 *   PUT    /api/:collection/:id          -> T          (body: T)
 *   POST   /api/:collection/bulk         -> { stored } (body: T[])
 *   POST   /api/:collection/bulk-delete  -> { removed } (body: string[])
 *   DELETE /api/:collection/:id          -> 204
 *   DELETE /api/:collection              -> { removed }
 *
 *   Page samples (when a sample store is passed):
 *   GET    /samples                      -> HTML index to browse samples
 *   GET    /samples.json                 -> [{ id, url, at, note, htmlBytes }]
 *   POST   /samples                      -> { id, viewUrl, detailsUrl, htmlFile } (body: { meta, html })
 *   GET    /samples/:id.html             -> the saved page, scripts blocked by CSP
 *   GET    /samples/:id.json             -> the sample's metadata and id scan
 *   DELETE /samples/:id                  -> 204
 *
 * Collections are validated against ALLOWED so a typo cannot create junk.
 *
 * Without `security` (tests, old setups) CORS is wide open. With it (what
 * index.mjs passes): every request must carry one of our Host headers and,
 * from a browser, an allowed Origin (our own pages or the extension), so other
 * web pages cannot call this server; CORS echoes only that origin; and the
 * Gmail broker routes (routes.mjs: /app, /api/mail, /api/admin, /mcp) run
 * first. Job-data routes then need an API key (`Authorization: Bearer jh_...`)
 * or a dashboard session: `jobs:read` for GET, `jobs:write` for changes
 * (an `admin` key has both). Only GET /health stays keyless (it answers `ok`
 * and how the caller's key looks; db path and counts only with `jobs:read`).
 * Page samples need `jobs:read` to read (a browser tab uses the dashboard
 * login cookie; without one it gets a page saying where to log in) and
 * `jobs:write` to save or delete. Unexpected errors (500) show their text only
 * to a caller with a valid key or login.
 */
export const ALLOWED = new Set(['posts', 'searches', 'whatsappPosts', 'contacts', 'applications', 'fillReports']);

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET,PUT,POST,PATCH,DELETE,OPTIONS',
  'access-control-allow-headers': 'content-type,authorization',
  'access-control-max-age': '600',
};

function send(res, status, body) {
  const headers = { ...(res.jhCors ?? CORS) };
  if (body === undefined) {
    res.writeHead(status, headers);
    res.end();
    return;
  }
  headers['content-type'] = 'application/json; charset=utf-8';
  res.writeHead(status, headers);
  res.end(JSON.stringify(body));
}

/** Saved pages must never run LinkedIn's code or call out when viewed. */
const PAGE_CSP = "script-src 'none'; object-src 'none'; frame-src 'none'; connect-src 'none'; form-action 'none'";

function sendText(res, status, text, type, extra = {}) {
  res.writeHead(status, { ...(res.jhCors ?? CORS), 'content-type': type, ...extra });
  res.end(text);
}

async function handleSamples(req, res, method, pathname, samples) {
  if (pathname === '/samples' || pathname === '/samples/') {
    if (method === 'GET') {
      return sendText(res, 200, samplesIndexHtml(samples.list(), samples.dir), 'text/html; charset=utf-8', { 'content-security-policy': PAGE_CSP });
    }
    if (method === 'POST') {
      const body = await readJson(req);
      if (!body || typeof body.html !== 'string') return send(res, 400, { error: 'body must be { meta, html }' });
      const saved = samples.save({ meta: body.meta ?? {}, html: body.html });
      return send(res, 201, { ...saved, viewUrl: `/samples/${saved.id}.html`, detailsUrl: `/samples/${saved.id}.json`, indexUrl: '/samples' });
    }
    return send(res, 405, { error: 'method not allowed' });
  }
  if (pathname === '/samples.json') return method === 'GET' ? send(res, 200, samples.list()) : send(res, 405, { error: 'method not allowed' });

  const match = /^\/samples\/([^/]+?)(?:\.(html|json))?$/.exec(pathname);
  if (!match) return send(res, 404, { error: 'not found' });
  const id = decodeURIComponent(match[1]);
  if (!isSampleId(id)) return send(res, 400, { error: 'bad sample id' });
  if (method === 'DELETE') return samples.remove(id) ? send(res, 204) : send(res, 404, { error: 'not found' });
  if (method !== 'GET') return send(res, 405, { error: 'method not allowed' });
  if (match[2] === 'json') {
    const meta = samples.readMeta(id);
    return meta ? send(res, 200, meta) : send(res, 404, { error: 'not found' });
  }
  const html = samples.readHtml(id);
  return html === undefined ? send(res, 404, { error: 'not found' }) : sendText(res, 200, html, 'text/html; charset=utf-8', { 'content-security-policy': PAGE_CSP });
}

/**
 * @param {ReturnType<typeof import('./store.mjs').createStore>} store
 * @param {{
 *   log?: (line: string) => void,
 *   samples?: ReturnType<typeof import('./samples.mjs').createSampleStore>,
 *   security?: { auth: ReturnType<typeof import('./auth.mjs').createAuth>, routes: ReturnType<typeof import('./routes.mjs').createRoutes> },
 *   onPut?: (collection: string, item: any, prev: any) => unknown,
 * }} [options]
 *
 * `onPut(collection, item, prev)`: called after each stored item (PUT and bulk), never allowed
 * to fail the request. index.mjs uses it to put extension applications into the job-search log.
 */
export function createApp(store, { log = () => {}, samples, security, onPut } = {}) {
  const afterPut = (collection, item, prev) => {
    try {
      onPut?.(collection, item, prev);
    } catch (err) {
      log(`onPut ${collection}: ${err.message}`);
    }
  };
  return http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const method = req.method ?? 'GET';
    log(`${method} ${url.pathname}`);

    try {
      if (security) {
        // Throws 403 for a foreign Host or Origin; returns the origin to allow in CORS, if any.
        const origin = security.auth.checkRequest(req);
        res.jhCors = origin ? { ...CORS, 'access-control-allow-origin': origin, vary: 'Origin' } : {};
        for (const [k, v] of Object.entries(res.jhCors)) res.setHeader(k, v);
      }
      if (method === 'OPTIONS') return send(res, 204);
      if (security && (await security.routes.handle(req, res, url, method))) return;
      if (url.pathname === '/health') {
        const full = { ok: true, db: store.path, counts: store.counts(), samples: samples ? { dir: samples.dir, count: samples.count() } : null };
        if (!security) return send(res, 200, full);
        const key = keyStatus(security.auth, req);
        if (key === 'ok' || key === 'read-only') return send(res, 200, { ...full, keyRequired: true, key });
        return send(res, 200, { ok: true, keyRequired: true, key, samples: samples ? {} : null });
      }
      if (url.pathname === '/samples' || url.pathname.startsWith('/samples/') || url.pathname === '/samples.json') {
        if (!samples) return send(res, 404, { error: 'page samples are not enabled on this server' });
        if (security) {
          // Saved pages hold your LinkedIn page and other people's posts: reading needs jobs:read too.
          const scope = method === 'GET' ? 'jobs:read' : 'jobs:write';
          const principal = security.auth.authenticate(req);
          if (method === 'GET' && !hasScope(principal, scope) && !url.pathname.endsWith('.json')) {
            const status = principal ? 403 : 401;
            return sendText(res, status, samplesLoginHtml(url.pathname, status), 'text/html; charset=utf-8', { 'content-security-policy': PAGE_CSP, 'cache-control': 'no-store' });
          }
          requireJobScope(security.auth, req, scope);
          res.setHeader('cache-control', 'private, no-store');
        }
        return await handleSamples(req, res, method, url.pathname, samples);
      }

      const match = /^\/api\/([a-zA-Z]+)(?:\/([^/]+))?$/.exec(url.pathname);
      if (!match) return send(res, 404, { error: 'not found' });
      const collection = match[1];
      const tail = match[2] ? decodeURIComponent(match[2]) : undefined;
      if (!ALLOWED.has(collection)) return send(res, 404, { error: `unknown collection "${collection}"` });
      if (security) requireJobScope(security.auth, req, method === 'GET' ? 'jobs:read' : 'jobs:write');

      if (method === 'GET' && !tail) return send(res, 200, store.list(collection));
      if (method === 'GET') {
        const item = store.get(collection, tail);
        return item ? send(res, 200, item) : send(res, 404, { error: 'not found' });
      }
      if (method === 'PUT' && tail) {
        const item = await readJson(req);
        if (!item || item.id !== tail) return send(res, 400, { error: 'body.id must equal the URL id' });
        const prev = onPut ? store.get(collection, tail) : undefined;
        store.put(collection, item);
        afterPut(collection, item, prev);
        return send(res, 200, item);
      }
      if (method === 'POST' && tail === 'bulk') {
        const items = await readJson(req);
        if (!Array.isArray(items)) return send(res, 400, { error: 'body must be an array' });
        const prevs = onPut ? items.map((i) => (i?.id ? store.get(collection, i.id) : undefined)) : [];
        const stored = store.putMany(collection, items);
        if (onPut) items.forEach((i, n) => afterPut(collection, i, prevs[n]));
        return send(res, 200, { stored });
      }
      if (method === 'POST' && tail === 'bulk-delete') {
        const ids = await readJson(req);
        if (!Array.isArray(ids)) return send(res, 400, { error: 'body must be an array of ids' });
        return send(res, 200, { removed: store.removeMany(collection, ids) });
      }
      if (method === 'DELETE' && tail) {
        store.remove(collection, tail);
        return send(res, 204);
      }
      if (method === 'DELETE') return send(res, 200, { removed: store.clear(collection) });

      return send(res, 405, { error: 'method not allowed' });
    } catch (err) {
      const known = Number.isInteger(err.status);
      const status = known ? err.status : 500;
      log(`error ${status}: ${err.message}`);
      if (res.headersSent) return res.end();
      // An unexpected error's text can show paths and internals: only to a caller with a valid key or login.
      let show = known || !security;
      if (!show) {
        try {
          show = Boolean(security.auth.authenticate(req));
        } catch {}
      }
      return send(res, status, { error: show ? err.message : 'internal error (details in the server log)' });
    }
  });
}
