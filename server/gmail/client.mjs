import { HttpError } from '../http.mjs';

/**
 * Gmail REST API over fetch (no googleapis package). Every function takes the
 * account email first; the access token comes from oauth.mjs. Results are
 * trimmed to what an agent needs: headers, plain text body, attachment list.
 */
const BASE = 'https://gmail.googleapis.com/gmail/v1/users/me';
const SUMMARY_HEADERS = ['From', 'To', 'Cc', 'Subject', 'Date'];

export function decodeBase64Url(data) {
  return Buffer.from(data, 'base64url').toString('utf8');
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

/** Good-enough HTML to text for mail bodies that have no text/plain part. */
export function htmlToText(html) {
  return html
    .replace(/<(style|script|head)[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|li|h[1-6]|table|blockquote)>/gi, '\n')
    .replace(/<li[^>]*>/gi, '- ')
    .replace(/<[^>]+>/g, '')
    .replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, e) => {
      if (e[0] === '#') {
        const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        return Number.isFinite(code) ? String.fromCodePoint(code) : m;
      }
      return ENTITIES[e.toLowerCase()] ?? m;
    })
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const header = (headers, name) => headers?.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value;

export function summarize(msg) {
  const h = msg.payload?.headers;
  return {
    id: msg.id,
    threadId: msg.threadId,
    from: header(h, 'From'),
    to: header(h, 'To'),
    cc: header(h, 'Cc'),
    subject: header(h, 'Subject'),
    date: header(h, 'Date'),
    receivedAt: msg.internalDate ? new Date(Number(msg.internalDate)).toISOString() : undefined,
    labelIds: msg.labelIds ?? [],
    unread: (msg.labelIds ?? []).includes('UNREAD'),
    snippet: msg.snippet,
  };
}

/** Full message: summary + reply headers + text body + attachment list. */
export function parseFullMessage(msg, maxBodyChars = 50_000) {
  const plain = [];
  const html = [];
  const attachments = [];
  const walk = (part) => {
    if (!part) return;
    if (part.parts?.length) return part.parts.forEach(walk);
    if (part.filename) {
      attachments.push({ filename: part.filename, mimeType: part.mimeType, size: part.body?.size ?? 0, attachmentId: part.body?.attachmentId });
    } else if (part.body?.data && part.mimeType === 'text/plain') plain.push(decodeBase64Url(part.body.data));
    else if (part.body?.data && part.mimeType === 'text/html') html.push(decodeBase64Url(part.body.data));
  };
  walk(msg.payload);
  let text = plain.length ? plain.join('\n') : htmlToText(html.join('\n'));
  const truncated = text.length > maxBodyChars;
  if (truncated) text = `${text.slice(0, maxBodyChars)}\n[... truncated, ${text.length - maxBodyChars} more characters]`;
  const h = msg.payload?.headers;
  return {
    ...summarize(msg),
    replyTo: header(h, 'Reply-To'),
    messageIdHeader: header(h, 'Message-ID') ?? header(h, 'Message-Id'),
    references: header(h, 'References'),
    text,
    truncated,
    attachments,
  };
}

/** Run `fn` over `items` with at most `limit` in flight (Gmail rate-limits bursts). */
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/**
 * @param {{ oauth: { accessToken: (email: string, o?: { force?: boolean }) => Promise<string> }, fetch?: typeof fetch, maxBodyChars?: number }} deps
 */
export function createGmailClient({ oauth, fetch: fetchImpl = fetch, maxBodyChars = 50_000 }) {
  async function call(email, method, path, { query, body } = {}, retried = false) {
    const token = await oauth.accessToken(email, { force: retried });
    const url = new URL(BASE + path);
    for (const [k, v] of Object.entries(query ?? {})) {
      if (v === undefined || v === null || v === '') continue;
      for (const item of Array.isArray(v) ? v : [v]) url.searchParams.append(k, String(item));
    }
    const res = await fetchImpl(url.toString(), {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    // An access token can be revoked before it expires: refresh once and retry.
    if (res.status === 401 && !retried) return call(email, method, path, { query, body }, true);
    if (res.status === 204) return undefined;
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const status = [400, 403, 404, 429].includes(res.status) ? res.status : 502;
      throw new HttpError(status, `Gmail ${method} ${path.split('?')[0]} failed (${res.status}): ${data.error?.message ?? 'no detail'}`);
    }
    return data;
  }

  const getFull = async (email, id) => parseFullMessage(await call(email, 'GET', `/messages/${encodeURIComponent(id)}`, { query: { format: 'full' } }), maxBodyChars);

  const api = {
    profile: (email) => call(email, 'GET', '/profile'),

    async search(email, { q, maxResults = 20, pageToken, labelIds, includeSpamTrash } = {}) {
      const list = await call(email, 'GET', '/messages', {
        query: { q, maxResults: Math.min(Math.max(Number(maxResults) || 20, 1), 100), pageToken, labelIds, includeSpamTrash },
      });
      const ids = (list.messages ?? []).map((m) => m.id);
      const messages = await mapLimit(ids, 5, async (id) =>
        summarize(await call(email, 'GET', `/messages/${encodeURIComponent(id)}`, { query: { format: 'metadata', metadataHeaders: SUMMARY_HEADERS } })),
      );
      return { messages, nextPageToken: list.nextPageToken, resultSizeEstimate: list.resultSizeEstimate };
    },

    getMessage: getFull,

    async getThread(email, id) {
      const t = await call(email, 'GET', `/threads/${encodeURIComponent(id)}`, { query: { format: 'full' } });
      return { id: t.id, messages: (t.messages ?? []).map((m) => parseFullMessage(m, maxBodyChars)) };
    },

    async listLabels(email) {
      const { labels = [] } = await call(email, 'GET', '/labels');
      return labels.map((l) => ({ id: l.id, name: l.name, type: l.type }));
    },

    /** Label id for `name`, creating it (and its parents, for "AI/agent") when missing. */
    async ensureLabel(email, name) {
      const labels = await api.listLabels(email);
      const find = (n) => labels.find((l) => l.name.toLowerCase() === n.toLowerCase());
      const parts = name.split('/');
      let id;
      for (let i = 1; i <= parts.length; i++) {
        const path = parts.slice(0, i).join('/');
        const existing = find(path);
        if (existing) {
          id = existing.id;
          continue;
        }
        const created = await call(email, 'POST', '/labels', { body: { name: path, labelListVisibility: 'labelShow', messageListVisibility: 'show' } });
        labels.push({ id: created.id, name: created.name, type: 'user' });
        id = created.id;
      }
      return id;
    },

    createDraft: (email, raw, threadId) => call(email, 'POST', '/drafts', { body: { message: { raw, threadId } } }),
    updateDraft: (email, draftId, raw, threadId) => call(email, 'PUT', `/drafts/${encodeURIComponent(draftId)}`, { body: { id: draftId, message: { raw, threadId } } }),
    async getDraft(email, draftId) {
      const d = await call(email, 'GET', `/drafts/${encodeURIComponent(draftId)}`, { query: { format: 'full' } });
      return { id: d.id, message: parseFullMessage(d.message, maxBodyChars) };
    },
    sendDraft: (email, draftId) => call(email, 'POST', '/drafts/send', { body: { id: draftId } }),
    send: (email, raw, threadId) => call(email, 'POST', '/messages/send', { body: { raw, threadId } }),
    batchModify: (email, ids, addLabelIds = [], removeLabelIds = []) => call(email, 'POST', '/messages/batchModify', { body: { ids, addLabelIds, removeLabelIds } }),
    trash: (email, id) => call(email, 'POST', `/messages/${encodeURIComponent(id)}/trash`),
  };
  return api;
}
