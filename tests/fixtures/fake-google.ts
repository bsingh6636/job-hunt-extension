/**
 * A tiny in-memory stand-in for Google's OAuth and Gmail REST endpoints, so the
 * broker can be tested without a network or a real account. It understands
 * only what server/gmail/*.mjs calls. Addresses are example.com/example.org.
 */

export const GMAIL_SCOPE = 'https://www.googleapis.com/auth/gmail.modify';

type Msg = { id: string; threadId: string; from: string; to: string; cc?: string; subject: string; body: string; html?: string; labelIds: string[]; historyId: number; messageIdHeader: string; internalDate: number; headers?: Record<string, string> };

type Mailbox = { email: string; historyId: number; minHistoryId: number; messages: Msg[]; labels: { id: string; name: string; type: string }[]; sent: { raw: string; threadId?: string }[]; drafts: Map<string, { raw: string; threadId?: string }>; modified: unknown[] };

const json = (status: number, body: unknown) => new Response(status === 204 ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64url');

/** Read a header from a raw MIME (base64url) message the server built. */
export function rawHeader(raw: string, name: string): string | undefined {
  const mime = Buffer.from(raw, 'base64url').toString('utf8');
  const head = mime.split('\r\n\r\n')[0] ?? '';
  return new RegExp(`^${name}: (.*)$`, 'mi').exec(head)?.[1];
}

/**
 * `keepSent`: a sent message also lands in the mailbox (label SENT, in its
 * thread and in history), as in real Gmail. Off by default so older tests
 * keep their message counts.
 */
/** The decoded text/plain part of a raw message (mime.mjs writes parts as base64). */
function plainPart(raw: string, type = 'plain'): string {
  const mime = Buffer.from(raw, 'base64url').toString('utf8');
  const m = new RegExp(`Content-Type: text/${type}; charset="UTF-8"\r\nContent-Transfer-Encoding: base64\r\n\r\n([A-Za-z0-9+/=\r\n]+)`).exec(mime);
  return m ? Buffer.from(m[1]!.replace(/\r\n/g, ''), 'base64').toString('utf8') : '';
}

export function createFakeGoogle({ keepSent = false }: { keepSent?: boolean } = {}) {
  const boxes = new Map<string, Mailbox>();
  const revokedRefresh = new Set<string>();
  const revokeCalls: string[] = [];
  const webhooks: { url: string; body: string; headers: Record<string, string> }[] = [];
  let nextId = 100;

  function mailbox(email: string): Mailbox {
    let b = boxes.get(email);
    if (!b) {
      b = { email, historyId: 1000, minHistoryId: 1, messages: [], labels: [{ id: 'INBOX', name: 'INBOX', type: 'system' }], sent: [], drafts: new Map(), modified: [] };
      boxes.set(email, b);
    }
    return b;
  }

  /** Deliver a new message to `email`'s inbox; returns its id. */
  function deliver(email: string, m: { from: string; subject: string; body?: string; html?: string; to?: string; cc?: string; threadId?: string; headers?: Record<string, string>; labelIds?: string[]; internalDate?: number }) {
    const b = mailbox(email);
    const id = `m${nextId++}`;
    b.historyId += 1;
    b.messages.unshift({ id, threadId: m.threadId ?? `t${id}`, from: m.from, to: m.to ?? email, cc: m.cc, subject: m.subject, body: m.body ?? 'hello', html: m.html, labelIds: m.labelIds ?? ['INBOX', 'UNREAD'], historyId: b.historyId, messageIdHeader: `<${id}@mail.example.com>`, internalDate: m.internalDate ?? Date.now(), headers: m.headers });
    return id;
  }

  const gmailMessage = (m: Msg) => ({
    id: m.id,
    threadId: m.threadId,
    labelIds: m.labelIds,
    snippet: m.body.slice(0, 50),
    internalDate: String(m.internalDate),
    payload: {
      mimeType: m.html === undefined ? 'text/plain' : 'multipart/alternative',
      headers: [
        { name: 'From', value: m.from },
        { name: 'To', value: m.to },
        ...(m.cc ? [{ name: 'Cc', value: m.cc }] : []),
        { name: 'Subject', value: m.subject },
        { name: 'Date', value: new Date(m.internalDate).toUTCString() },
        { name: 'Message-ID', value: m.messageIdHeader },
        ...Object.entries(m.headers ?? {}).map(([name, value]) => ({ name, value })),
      ],
      // `html` makes it multipart/alternative like real Gmail mail; an empty `body` then means an HTML-only mail.
      ...(m.html === undefined
        ? { body: { data: b64(m.body), size: m.body.length } }
        : {
            body: { size: 0 },
            parts: [...(m.body ? [{ mimeType: 'text/plain', filename: '', body: { data: b64(m.body), size: m.body.length } }] : []), { mimeType: 'text/html', filename: '', body: { data: b64(m.html), size: m.html.length } }],
          }),
    },
  });

  /** Substring of subject + from, or the subset schedule.mjs uses: from:(a OR @b.com) after:<epoch s> -in:sent. */
  const matches = (m: Msg, q: string | null) => {
    if (!q) return true;
    if (q === 'in:sent') return m.labelIds.includes('SENT');
    const from = /from:\(([^)]*)\)/.exec(q);
    if (!from) return `${m.subject} ${m.from}`.toLowerCase().includes(q.toLowerCase());
    const terms = from[1]!.split(/\s+OR\s+/).map((t) => t.trim().toLowerCase()).filter(Boolean);
    const sender = m.from.toLowerCase();
    if (!terms.some((t) => sender.includes(t))) return false;
    const after = /after:(\d+)/.exec(q);
    if (after && m.internalDate / 1000 <= Number(after[1])) return false;
    return !(/-in:sent/.test(q) && m.labelIds.includes('SENT'));
  };

  async function fetchImpl(input: string | URL | Request, init: RequestInit = {}): Promise<Response> {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const method = (init.method ?? 'GET').toUpperCase();
    const bodyText = typeof init.body === 'string' ? init.body : '';
    const headers = Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));

    if (url.hostname === 'hooks.test') {
      webhooks.push({ url: url.href, body: bodyText, headers });
      return new Response('ok', { status: url.pathname.includes('fail') ? 500 : 200 });
    }

    if (url.href === 'https://oauth2.googleapis.com/token') {
      const form = new URLSearchParams(bodyText);
      if (form.get('grant_type') === 'authorization_code') {
        const email = String(form.get('code')).replace(/^code-/, '');
        if (!form.get('code_verifier')) return json(400, { error: 'invalid_request' });
        return json(200, { access_token: `at-${email}`, refresh_token: `rt-${email}`, expires_in: 3600, scope: GMAIL_SCOPE });
      }
      const rt = String(form.get('refresh_token'));
      if (revokedRefresh.has(rt)) return json(400, { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' });
      return json(200, { access_token: `at-${rt.replace(/^rt-/, '')}`, expires_in: 3600 });
    }
    if (url.href === 'https://oauth2.googleapis.com/revoke') {
      revokeCalls.push(String(new URLSearchParams(bodyText).get('token')));
      return json(200, {});
    }

    if (url.hostname !== 'gmail.googleapis.com') return json(404, { error: 'unknown host' });
    const email = String(headers.authorization ?? '').replace(/^Bearer at-/, '');
    const b = mailbox(email);
    const p = url.pathname.replace('/gmail/v1/users/me', '');
    const body = bodyText ? JSON.parse(bodyText) : {};
    let m: RegExpExecArray | null;

    if (p === '/profile') return json(200, { emailAddress: email, historyId: String(b.historyId), messagesTotal: b.messages.length, threadsTotal: b.messages.length });
    if (p === '/messages' && method === 'GET') {
      const max = Number(url.searchParams.get('maxResults') ?? 100);
      const list = b.messages.filter((x) => matches(x, url.searchParams.get('q'))).slice(0, max);
      return json(200, { messages: list.map((x) => ({ id: x.id, threadId: x.threadId })), resultSizeEstimate: list.length });
    }
    if ((m = /^\/messages\/([^/]+)$/.exec(p)) && method === 'GET') {
      const msg = b.messages.find((x) => x.id === m![1]);
      return msg ? json(200, gmailMessage(msg)) : json(404, { error: { message: 'Not Found' } });
    }
    // Gmail lists a thread oldest first; the mailbox array is newest first.
    if ((m = /^\/threads\/([^/]+)$/.exec(p))) return json(200, { id: m[1], messages: b.messages.filter((x) => x.threadId === m![1]).reverse().map(gmailMessage) });
    if (p === '/history') {
      const start = Number(url.searchParams.get('startHistoryId'));
      if (start < b.minHistoryId) return json(404, { error: { message: 'Requested entity was not found.' } });
      const added = b.messages.filter((x) => x.historyId > start);
      return json(200, { historyId: String(b.historyId), history: added.map((x) => ({ id: String(x.historyId), messagesAdded: [{ message: { id: x.id, threadId: x.threadId, labelIds: x.labelIds } }] })) });
    }
    if (p === '/labels' && method === 'GET') return json(200, { labels: b.labels });
    if (p === '/labels' && method === 'POST') {
      const label = { id: `Label_${b.labels.length}`, name: body.name, type: 'user' };
      b.labels.push(label);
      return json(200, label);
    }
    if (p === '/messages/send') {
      b.sent.push({ raw: body.raw, threadId: body.threadId });
      const id = `s${nextId++}`;
      const threadId = body.threadId ?? `t${nextId}`;
      if (keepSent) {
        b.historyId += 1;
        b.messages.unshift({ id, threadId, from: email, to: rawHeader(body.raw, 'To') ?? '', cc: rawHeader(body.raw, 'Cc'), subject: rawHeader(body.raw, 'Subject') ?? '', body: plainPart(body.raw), html: plainPart(body.raw, 'html') || undefined, labelIds: ['SENT'], historyId: b.historyId, messageIdHeader: `<${id}@mail.example.com>`, internalDate: Date.now() });
      }
      return json(200, { id, threadId });
    }
    if (p === '/messages/batchModify') {
      b.modified.push(body);
      return json(204, undefined);
    }
    if ((m = /^\/messages\/([^/]+)\/trash$/.exec(p))) return json(200, { id: m[1] });
    if (p === '/drafts' && method === 'POST') {
      const id = `d${nextId++}`;
      b.drafts.set(id, { raw: body.message.raw, threadId: body.message.threadId });
      return json(200, { id, message: { id: `dm${id}`, threadId: body.message.threadId ?? `t${id}` } });
    }
    if ((m = /^\/drafts\/([^/]+)$/.exec(p)) && method === 'GET') {
      const d = b.drafts.get(m[1]!);
      if (!d) return json(404, { error: { message: 'Not Found' } });
      const raw = Buffer.from(d.raw, 'base64url').toString('utf8');
      const hdr = (n: string) => new RegExp(`^${n}: (.*)$`, 'mi').exec(raw)?.[1];
      return json(200, { id: m[1], message: { id: `dm${m[1]}`, threadId: d.threadId, labelIds: ['DRAFT'], payload: { headers: [{ name: 'To', value: hdr('To') ?? '' }, { name: 'Subject', value: hdr('Subject') ?? '' }], mimeType: 'text/plain', body: {} } } });
    }
    if (p === '/drafts/send') {
      const d = b.drafts.get(body.id);
      if (!d) return json(404, { error: { message: 'Not Found' } });
      b.drafts.delete(body.id);
      b.sent.push(d);
      return json(200, { id: `s${nextId++}`, threadId: d.threadId });
    }
    return json(404, { error: { message: `fake gmail: no route ${method} ${p}` } });
  }

  return { fetch: fetchImpl as unknown as typeof fetch, mailbox, deliver, revokedRefresh, revokeCalls, webhooks };
}
