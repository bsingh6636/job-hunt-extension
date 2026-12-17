/**
 * Small HTTP helpers shared by app.mjs and routes.mjs. CORS headers are not
 * added here: auth.mjs sets them per request (only for allowed origins), and
 * writeHead merges them with what these helpers pass.
 */

/** Throw this from a route to answer with that status and `{ error: message }`. */
export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function send(res, status, body) {
  if (body === undefined) {
    res.writeHead(status);
    res.end();
    return;
  }
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

export function sendText(res, status, text, type, extra = {}) {
  res.writeHead(status, { 'content-type': type, ...extra });
  res.end(text);
}

export function redirect(res, location) {
  res.writeHead(302, { location });
  res.end();
}

/** Page samples are whole LinkedIn pages, so the limit is generous; it only stops runaway bodies. */
export function readJson(req, { limit = 64 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new HttpError(413, `body larger than ${limit} bytes`));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve(undefined);
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (err) {
        reject(new HttpError(400, `invalid JSON body: ${err.message}`));
      }
    });
    req.on('error', reject);
  });
}

/** The raw request body as a Buffer (file uploads). */
export function readBody(req, { limit }) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new HttpError(413, `body larger than ${limit} bytes`));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/** Parse the Cookie header into a plain object. */
export function cookies(req) {
  const out = {};
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
