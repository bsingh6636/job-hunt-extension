// Dashboard for the Gmail broker. Plain browser JS, no build step.
// Everything that comes from mail or the user is rendered with textContent
// (via h()), never innerHTML: a subject line is attacker-controlled text.
'use strict';

const $ = (sel) => document.querySelector(sel);
const state = { overview: null, events: [], stream: null, notify: false, noteChannel: '', pick: null };

/** h('td', { class: 'x', onclick }, 'text', childNode) */
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c !== undefined && c !== null && c !== false) el.append(c instanceof Node ? c : String(c));
  return el;
}

const when = (iso) => (iso ? new Date(iso).toLocaleString() : '—');

async function api(method, url, body) {
  const res = await fetch(url, { method, headers: body === undefined ? {} : { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body), credentials: 'same-origin' });
  if (res.status === 401) {
    showLogin();
    throw new Error('logged out');
  }
  const data = res.status === 204 ? undefined : await res.json().catch(() => undefined);
  if (!res.ok) throw new Error(data?.error ?? `HTTP ${res.status}`);
  return data;
}

function banner(kind, text) {
  const box = $('#banner');
  box.replaceChildren(text ? h('div', { class: `banner ${kind}` }, text) : '');
  if (text && kind === 'ok') setTimeout(() => box.firstChild?.remove(), 6000);
}

const run = (fn) => async (...args) => {
  try {
    await fn(...args);
  } catch (err) {
    if (err.message !== 'logged out') banner('bad', err.message);
  }
};

function showLogin() {
  $('#login').classList.remove('hidden');
  $('#app').classList.add('hidden');
  $('#nav').classList.add('hidden');
  state.stream?.close();
}

// ---------- tabs ----------
function showTab(name) {
  for (const b of document.querySelectorAll('#nav button[data-tab]')) b.classList.toggle('on', b.dataset.tab === name);
  for (const p of document.querySelectorAll('[data-panel]')) p.classList.toggle('hidden', p.dataset.panel !== name);
  if (name === 'audit') loadAudit();
  if (name === 'scheduled') loadScheduled().catch((err) => banner('bad', err.message));
  if (name === 'notify') loadNotes().catch((err) => banner('bad', err.message));
  try {
    localStorage.setItem('jh-tab', name);
  } catch {}
}

// ---------- accounts ----------
function statusBadge(a) {
  if (a.status === 'connected') return h('span', { class: 'badge ok' }, 'connected');
  if (a.status === 'needs_reauth') return h('span', { class: 'badge bad' }, 'needs reconnect');
  return h('span', { class: 'badge warn' }, a.status);
}

function renderAccounts() {
  const { accounts, oauth } = state.overview;
  const missing = $('#oauth-missing');
  missing.classList.toggle('hidden', oauth.configured);
  if (!oauth.configured) {
    missing.replaceChildren(
      'Google OAuth client not set up yet. Follow docs/GMAIL_SETUP.md, put the downloaded JSON at ',
      h('code', {}, '<secrets dir>/google-client.json'),
      ' and restart the server. Redirect URI to register: ',
      h('code', {}, oauth.redirectUri),
    );
  }
  $('#connect-btn').classList.toggle('hidden', !oauth.configured);
  const box = $('#accounts');
  if (!accounts.length) return box.replaceChildren(h('p', { class: 'muted' }, 'No Gmail account connected yet.'));
  box.replaceChildren(
    h('table', {},
      h('thead', {}, h('tr', {}, h('th', {}, 'Account'), h('th', {}, 'Status'), h('th', {}, 'Last used'), h('th', {}, 'Connected'), h('th', {}))),
      h('tbody', {}, accounts.map((a) =>
        h('tr', {},
          h('td', {}, h('b', {}, a.email), a.lastError ? h('div', { class: 'muted', style: 'font-size:12px' }, a.lastError) : ''),
          h('td', {}, statusBadge(a)),
          h('td', {}, when(a.lastUsedAt)),
          h('td', {}, when(a.createdAt)),
          h('td', { class: 'actions' },
            h('button', { onclick: run(() => checkAccount(a.email)) }, 'Test'), ' ',
            h('a', { class: a.status === 'needs_reauth' ? 'btn primary' : 'btn', href: `/auth/google/start?login_hint=${encodeURIComponent(a.email)}` }, 'Reconnect'), ' ',
            h('button', { class: 'danger', onclick: run(() => disconnect(a.email)) }, 'Disconnect'),
          ),
        ),
      )),
    ),
  );
}

async function checkAccount(email) {
  const r = await api('POST', `/api/admin/accounts/${encodeURIComponent(email)}/check`);
  banner(r.ok ? 'ok' : 'bad', r.ok ? `${email} works (${r.messagesTotal} messages).` : `${email}: ${r.error}`);
  await refresh();
}

async function disconnect(email) {
  if (!confirm(`Disconnect ${email}? Its Google access is revoked and agents can no longer use it. You can connect it again later.`)) return;
  const r = await api('POST', `/api/admin/accounts/${encodeURIComponent(email)}/disconnect`);
  banner('ok', `${email} disconnected${r.revoked ? ' and revoked at Google' : ' (Google could not be reached to revoke; remove it at myaccount.google.com/permissions)'}.`);
  await refresh();
}

// ---------- checkbox helpers ----------
function accountChecks(container, name) {
  const emails = state.overview.accounts.map((a) => a.email);
  container.replaceChildren(
    h('label', {}, h('input', { type: 'checkbox', name, value: '*', checked: true }), 'All accounts (including ones connected later)'),
    ...emails.map((e) => h('label', {}, h('input', { type: 'checkbox', name, value: e }), e)),
  );
}
const checked = (form, name) => [...form.querySelectorAll(`input[name="${name}"]:checked`)].map((i) => i.value);
const csv = (s) => String(s ?? '').split(',').map((x) => x.trim()).filter(Boolean);

// ---------- watches + events ----------
function renderWatches() {
  const { watches } = state.overview;
  const box = $('#watches');
  if (!watches.length) box.replaceChildren(h('p', { class: 'muted' }, 'No watches yet. Without one, new mail is not reported.'));
  else
    box.replaceChildren(
      h('table', {},
        h('thead', {}, h('tr', {}, h('th', {}, 'Watch'), h('th', {}, 'Query'), h('th', {}, 'Accounts'), h('th', {}, 'Webhook'), h('th', {}))),
        h('tbody', {}, watches.map((w) =>
          h('tr', {},
            h('td', {}, h('b', {}, w.name), h('div', { class: 'muted', style: 'font-size:12px' }, w.enabled ? `last fired ${when(w.lastFiredAt)}` : 'paused')),
            h('td', {}, w.query ? h('code', {}, w.query) : h('span', { class: 'muted' }, 'all new inbox mail')),
            h('td', {}, w.accounts.join(', ')),
            h('td', {}, w.webhookUrl ? h('code', {}, w.webhookUrl.replace(/^(https?:\/\/[^/]+).*/, '$1/…')) : h('span', { class: 'muted' }, 'none')),
            h('td', { class: 'actions' },
              h('button', { onclick: run(() => testWatch(w)) }, 'Test'), ' ',
              h('button', { onclick: run(() => toggleWatch(w)) }, w.enabled ? 'Pause' : 'Resume'), ' ',
              w.webhookUrl ? h('button', { onclick: run(() => showSecret(w)) }, 'Secret') : '', ' ',
              h('button', { class: 'danger', onclick: run(() => deleteWatch(w)) }, 'Delete'),
            ),
          ),
        )),
      ),
    );
  accountChecks($('#watch-accounts'), 'accounts');
  const s = state.overview.settings;
  const ws = state.overview.watcher;
  $('#watch-status').textContent = s.pollSeconds > 0
    ? `Checking every ${s.pollSeconds}s. Last check: ${ws.lastRun ? `${when(ws.lastRun.at)}${Object.keys(ws.lastRun.errors).length ? ` (errors: ${Object.entries(ws.lastRun.errors).map(([k, v]) => `${k}: ${v}`).join('; ')})` : ''}` : 'not yet'}.`
    : 'Checking is off (Settings).';
}

async function testWatch(w) {
  const r = await api('POST', `/api/admin/watches/${w.id}/test`);
  banner(r.delivery === 'ok' || r.delivery.startsWith('no webhook') ? 'ok' : 'bad', `Test for "${w.name}": ${r.delivery}`);
}
async function toggleWatch(w) {
  await api('PATCH', `/api/admin/watches/${w.id}`, { enabled: !w.enabled });
  await refresh();
}
async function deleteWatch(w) {
  if (!confirm(`Delete watch "${w.name}"?`)) return;
  await api('DELETE', `/api/admin/watches/${w.id}`);
  await refresh();
}
async function showSecret(w) {
  const r = await api('GET', `/api/admin/watches/${w.id}/secret`);
  $('#watch-secret').replaceChildren(h('div', { class: 'secret' }, `Signing secret for "${w.name}". Verify X-Jobhunt-Signature = "sha256=" + HMAC-SHA256(secret, raw body): `, h('code', {}, r.webhookSecret)));
}

function eventRow(e) {
  return h('tr', {},
    h('td', {}, when(e.receivedAt ?? e.at)),
    h('td', {}, h('div', { class: 'event-subject' }, e.subject || '(no subject)'), h('div', { class: 'muted' }, e.from ?? ''), h('div', { class: 'muted', style: 'font-size:12px' }, e.snippet ?? '')),
    h('td', {}, e.account, h('div', { class: 'muted', style: 'font-size:12px' }, e.watchName)),
    h('td', {}, e.delivery === null || e.delivery === undefined ? h('span', { class: 'muted' }, '—') : h('span', { class: `badge ${e.delivery === 'ok' ? 'ok' : 'bad'}` }, e.delivery)),
    h('td', { class: 'actions' }, e.messageId === 'test' ? '' : h('a', { class: 'btn', href: `https://mail.google.com/mail/u/${encodeURIComponent(e.account)}/#all/${encodeURIComponent(e.messageId)}`, target: '_blank', rel: 'noopener' }, 'Open')),
  );
}

function renderEvents() {
  const box = $('#events');
  if (!state.events.length) return box.replaceChildren(h('p', { class: 'muted' }, 'No mail events yet.'));
  box.replaceChildren(
    h('table', {},
      h('thead', {}, h('tr', {}, h('th', {}, 'Received'), h('th', {}, 'Message'), h('th', {}, 'Account / watch'), h('th', {}, 'Webhook'), h('th', {}))),
      h('tbody', {}, state.events.map(eventRow)),
    ),
  );
}

function startStream() {
  state.stream?.close();
  const after = state.events.reduce((m, e) => Math.max(m, e.id || 0), 0);
  const es = new EventSource(`/api/mail/events/stream?after=${after}`);
  const onEvent = (msg) => {
    const e = JSON.parse(msg.data);
    if (!e.test) state.events = [e, ...state.events.filter((x) => x.id !== e.id)].slice(0, 100);
    renderEvents();
    if (state.notify && 'Notification' in window && Notification.permission === 'granted') {
      new Notification(`${e.test ? '[test] ' : ''}${e.from ?? 'New mail'}`, { body: `${e.subject || '(no subject)'}\n${e.account}`, tag: `jh-${e.id}` });
    }
  };
  es.addEventListener('mail', onEvent);
  es.addEventListener('test', onEvent);
  state.stream = es;
}

async function toggleDesktopNotify() {
  if (!('Notification' in window)) return banner('bad', 'This browser has no desktop notifications.');
  if (!state.notify && Notification.permission !== 'granted') {
    if ((await Notification.requestPermission()) !== 'granted') return banner('bad', 'Notifications were not allowed.');
  }
  state.notify = !state.notify;
  try {
    localStorage.setItem('jh-notify', state.notify ? '1' : '');
  } catch {}
  $('#desktop-notify').textContent = state.notify ? 'Desktop notifications: on' : 'Desktop notifications';
  if (state.notify) banner('ok', 'Desktop notifications on while this tab stays open.');
}

// ---------- keys ----------
function renderKeys() {
  const { keys, scopes } = state.overview;
  const active = keys.filter((k) => !k.revokedAt);
  $('#keys').replaceChildren(
    h('table', {},
      h('thead', {}, h('tr', {}, h('th', {}, 'Key'), h('th', {}, 'Scopes'), h('th', {}, 'Accounts'), h('th', {}, 'Last used'), h('th', {}))),
      h('tbody', {}, active.map((k) =>
        h('tr', {},
          h('td', {}, h('b', {}, k.name), h('div', { class: 'muted', style: 'font-size:12px' }, `${k.prefix}…  cap ${k.sendDailyCap ?? 'default'}`)),
          h('td', {}, k.scopes.join(', ')),
          h('td', {}, k.accounts.join(', '), k.recipientRules.allow.length ? h('div', { class: 'muted', style: 'font-size:12px' }, `only to ${k.recipientRules.allow.join(', ')}`) : ''),
          h('td', {}, when(k.lastUsedAt)),
          h('td', { class: 'actions' }, h('button', { class: 'danger', onclick: run(() => revokeKey(k)) }, 'Revoke')),
        ),
      )),
    ),
  );
  $('#key-scopes').replaceChildren(...Object.entries(scopes).map(([s, help]) => h('label', { title: help }, h('input', { type: 'checkbox', name: 'scopes', value: s, checked: s === 'mail:read' || s === 'mail:draft' }), s)));
  accountChecks($('#key-accounts'), 'accounts');
}

async function revokeKey(k) {
  if (!confirm(`Revoke key "${k.name}"? Anything using it stops working at once.${k.scopes.includes('admin') ? ' This is an admin key: if it is the one you logged in with, you will be logged out.' : ''}`)) return;
  await api('DELETE', `/api/admin/keys/${k.id}`);
  await refresh();
}

// ---------- connect snippets ----------
function renderSnippets() {
  const base = state.overview.publicUrl;
  $('#snip-mcp').textContent = `claude mcp add --transport http jobhunt-mail ${base}/mcp --header "Authorization: Bearer jh_YOUR_KEY"`;
  $('#snip-rest').textContent = [
    `# unread mail from the last 2 days`,
    `curl -H "Authorization: Bearer jh_YOUR_KEY" "${base}/api/mail/messages?account=you@gmail.com&q=is:unread%20newer_than:2d"`,
    ``,
    `# reply in the thread (draft; add "send": true to send now)`,
    `curl -X POST -H "Authorization: Bearer jh_YOUR_KEY" -H "content-type: application/json" \\`,
    `  -d '{"account":"you@gmail.com","text":"Thanks, Tuesday works."}' ${base}/api/mail/messages/MESSAGE_ID/reply`,
  ].join('\n');
  $('#snip-sse').textContent = [
    `curl -N -H "Authorization: Bearer jh_YOUR_KEY" "${base}/api/mail/events/stream?after=0"`,
    `# or poll: GET ${base}/api/mail/events?after=LAST_ID`,
  ].join('\n');
}

// ---------- settings + audit ----------
function renderSettings() {
  const f = $('#settings-form');
  const s = state.overview.settings;
  f.sendPaused.checked = s.sendPaused;
  f.labelSent.checked = s.labelSent;
  f.defaultSendCap.value = s.defaultSendCap;
  f.pollSeconds.value = s.pollSeconds;
  f.alertAfterFailures.value = s.alertAfterFailures;
  f.alertStaleHours.value = s.alertStaleHours;
  f.backupKeep.value = s.backupKeep;
  const target = state.overview.discord?.assistantTarget;
  f.assistantWebhook.disabled = !target;
  f.assistantWebhook.value = target ?? '';
  f.assistantWebhook.checked = Boolean(target && target === s.assistantWebhookTarget);
  f.followupSnap.checked = s.followupSnap;
  f.workStartHour.value = s.workStartHour;
  f.workEndHour.value = s.workEndHour;
  $('#attach-info').textContent = state.overview.attachmentsDir ? `Attachments may come from: ${state.overview.attachmentsDir}` : 'Attachments are off (set JOBHUNT_ATTACHMENTS_DIR to allow files from one folder).';
}

// ---------- alerts + backups ----------
function renderDiscord() {
  const dc = state.overview.discord;
  if (!dc) return;
  $('#dc-status').textContent = dc.configured
    ? `Webhook "${dc.name ?? '?'}" saved (channel ${dc.channelId ?? '?'}).${dc.lastSentAt ? ` Last sent ${when(dc.lastSentAt)}.` : ''}${dc.lastError ? ` Last error: ${dc.lastError}` : ''}`
    : 'Not set up.';
}

/** Read-only status of the Discord assistant: delivery, bot, reminders, mail queue, digests, AI. */
function renderAssistant() {
  const a = state.overview.assistant;
  if (!a) return;
  const d = a.delivery ?? {};
  const r = a.reminders ?? {};
  const q = a.mailQueue ?? {};
  const lines = [
    ['Delivery', d.via ? `by ${d.via === 'bot' ? 'the bot' : 'the webhook (text only, no buttons)'}; last delivered ${when(d.lastDeliveredAt)}${d.failuresInRow ? `; ${d.failuresInRow} failed in a row (last: ${d.lastError})` : ''}` : 'nothing can deliver yet: reminders wait (set up the bot or approve a webhook)', d.alerting ? 'bad' : d.via ? 'ok' : 'warn'],
    ['Bot', a.bot?.configured ? `${a.bot.bot?.name ?? 'bot'} posting to ${a.bot.target}; last interaction ${when(a.bot.lastInteractionAt)}` : a.bot?.bot ? 'token saved, but DISCORD_APPLICATION_ID / DISCORD_PUBLIC_KEY missing: buttons will not work' : 'not set up', a.bot?.configured ? 'ok' : 'warn'],
    ['Reminders', `${(r.pending ?? 0) + (r.nagging ?? 0) + (r.snoozed ?? 0)} active (${r.nagging ?? 0} nagging), ${r.quiet ?? 0} quiet`, 'ok'],
    ['Mail queue', `${q.queued ?? 0} waiting, ${q.failed ?? 0} failed${q.failed ? ' (npm run keys -- mail-queue retry)' : ''}; ${a.mutes} muted sender(s)`, q.failed ? 'bad' : 'ok'],
    ['Digests', `9:00 and 20:00 India time; last ${when(a.digest?.lastSlot)}`, 'ok'],
    ['AI', a.ai ? (a.ai.configured ? `on (${a.ai.model}), ${(a.ai.today ?? []).reduce((n, u) => n + u.calls, 0)} calls today (cap ${a.ai.dailyCap})${a.ai.lastError ? `; last error: ${a.ai.lastError}` : ''}` : 'off: rules only') : 'not available', a.ai?.configured ? 'ok' : 'warn'],
  ];
  $('#assistant-status').replaceChildren(...lines.map(([k, v, tone]) => h('p', {}, h('span', { class: `badge ${tone}` }, k), ' ', v)));
}

function renderAlerts() {
  renderDiscord();
  renderAssistant();
  const tg = state.overview.telegram;
  const al = state.overview.alerts;
  if (tg) {
    $('#tg-status').textContent = tg.configured
      ? `Bot ${tg.botUsername ? `@${tg.botUsername}` : ''} saved. ${tg.chatId ? `Sending to chat ${tg.chatId}.` : 'No chat id yet: open your bot, press Start, then Find my chat id.'}${tg.lastSentAt ? ` Last sent ${when(tg.lastSentAt)}.` : ''}${tg.lastError ? ` Last error: ${tg.lastError}` : ''}`
      : 'Not set up. Alerts only go to the server log and the list below.';
    $('#tg-form').chatId.value = tg.chatId ?? '';
  }
  const recent = al?.recent ?? [];
  $('#alerts').replaceChildren(
    al?.open?.length ? h('p', {}, h('span', { class: 'badge bad' }, 'open'), ' ', al.open.join('; ')) : '',
    recent.length
      ? h('table', {},
          h('thead', {}, h('tr', {}, h('th', {}, 'When'), h('th', {}, 'Kind'), h('th', {}, 'Message'), h('th', {}, 'Telegram'))),
          h('tbody', {}, recent.map((a) => h('tr', {}, h('td', {}, when(a.at)), h('td', {}, a.kind), h('td', {}, a.text), h('td', {}, a.delivery)))))
      : h('p', { class: 'hint' }, 'No alerts since the server started.'),
  );
}

function renderBackups() {
  const b = state.overview.backups;
  if (!b) return;
  const last = b.lastRun ? ` Last run ${when(b.lastRun.at)}: ${b.lastRun.ok ? 'ok' : `failed (${b.lastRun.error})`}.` : '';
  $('#backup-info').textContent = `${b.enabled ? 'Daily, encrypted with a key derived from the master key.' : 'Off (Settings: backups to keep = 0).'} Folder: ${b.dir}.${last} Keep a copy of master.key somewhere else, or these cannot be decrypted.`;
  $('#backups').replaceChildren(
    b.files.length
      ? h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, 'File'), h('th', {}, 'Size'))), h('tbody', {}, b.files.map((f) => h('tr', {}, h('td', {}, f.file), h('td', {}, `${Math.max(1, Math.round(f.bytes / 1024))} KB`)))))
      : h('p', { class: 'hint' }, 'No backups yet. The first runs a minute after the server starts.'),
  );
}

async function loadAudit() {
  const rows = await api('GET', '/api/admin/audit?limit=200').catch(() => []);
  $('#audit').replaceChildren(
    h('table', {},
      h('thead', {}, h('tr', {}, h('th', {}, 'When'), h('th', {}, 'Who'), h('th', {}, 'Action'), h('th', {}, 'Account'), h('th', {}, 'Result'))),
      h('tbody', {}, rows.map((r) =>
        h('tr', {},
          h('td', {}, when(r.at)),
          h('td', {}, r.key_name ?? '—', h('div', { class: 'muted', style: 'font-size:12px' }, r.via ?? '')),
          h('td', {}, r.action, r.target ? h('div', { class: 'muted', style: 'font-size:12px' }, r.target) : ''),
          h('td', {}, r.account ?? '—'),
          h('td', {}, r.ok ? h('span', { class: 'badge ok' }, 'ok') : h('span', { class: 'badge bad', title: r.error ?? '' }, 'failed'), r.ok ? '' : h('div', { class: 'muted', style: 'font-size:12px' }, r.error ?? '')),
        ),
      )),
    ),
  );
}

// ---------- scheduled mail ----------
const STATUS_BADGE = { scheduled: 'warn', retry: 'warn', sending: 'warn', waiting: '', sent: 'ok', cancelled: '', failed: 'bad', unknown: 'bad' };
const REASONS = { replied: 'they replied', bounced: 'bounced', 'you-wrote': 'you wrote in the thread', 'by-you': 'cancelled by you', 'key-revoked': 'API key revoked', 'previous-failed': 'an earlier step failed' };
const short = (t, n = 90) => (String(t ?? '').length > n ? `${String(t).slice(0, n)}…` : String(t ?? ''));

function fillAccountSelects() {
  for (const sel of document.querySelectorAll('.acct-select')) {
    const cur = sel.value;
    sel.replaceChildren(...state.overview.accounts.map((a) => h('option', { value: a.email }, a.email)));
    if (cur) sel.value = cur;
  }
  const c = state.overview.scheduler?.counts ?? {};
  $('#sched-counts').textContent = `${(c.scheduled ?? 0) + (c.retry ?? 0)} due, ${c.waiting ?? 0} follow-ups waiting for an earlier mail, ${c.sent ?? 0} sent, ${c.cancelled ?? 0} stopped, ${(c.failed ?? 0) + (c.unknown ?? 0)} failed or unknown.`;
}

function addFollowUp(form, days = 5) {
  const box = form.querySelector('.fus');
  if (box.children.length >= 5) return banner('bad', 'At most 5 follow-ups.');
  const el = h('div', { class: 'fu' },
    h('div', { class: 'row' },
      h('label', { class: 'field' }, h('span', {}, 'Days after the previous mail'), h('input', { type: 'number', min: '0.5', max: '90', step: '0.5', value: String(days), class: 'fu-days', required: true })),
      h('label', { class: 'field' }, h('span', {}, `Follow-up ${box.children.length + 1} (sent only if nobody answered)`), h('textarea', { class: 'fu-text', required: true })),
    ),
  );
  el.append(h('button', { type: 'button', class: 'danger', onclick: () => el.remove() }, 'Remove'));
  box.append(el);
}
const followUpsOf = (form) => [...form.querySelectorAll('.fu')].map((el) => ({ afterDays: Number(el.querySelector('.fu-days').value), text: el.querySelector('.fu-text').value }));

function reasonText(r) {
  if (r.status === 'retry') return `try ${r.attempts} failed: ${r.lastError ?? ''}`;
  if (r.status === 'waiting') return 'after the step before is sent';
  return REASONS[r.reason] ?? r.reason ?? '';
}

async function loadScheduled() {
  const status = $('#sched-filter').value;
  const rows = await api('GET', `/api/mail/scheduled?limit=300${status ? `&status=${encodeURIComponent(status)}` : ''}`);
  const box = $('#sched-list');
  if (!rows.length) return box.replaceChildren(h('p', { class: 'muted' }, 'Nothing here.'));
  const open = ['waiting', 'scheduled', 'retry', 'unknown'];
  box.replaceChildren(
    h('table', {},
      h('thead', {}, h('tr', {}, h('th', {}, 'When'), h('th', {}, 'Mail'), h('th', {}, 'Status'), h('th', {}))),
      h('tbody', {}, rows.map((r) => {
        const tr = h('tr', {},
          h('td', {}, r.status === 'sent' ? when(r.sentAt) : r.dueAt ? when(r.dueAt) : h('span', { class: 'muted' }, r.status === 'waiting' ? `+${r.afterDays} d` : when(r.updatedAt))),
          h('td', {}, h('b', {}, r.label), ' ', short(r.subject), h('div', { class: 'muted', style: 'font-size:12px' }, `to ${r.recipients.join(', ')} · from ${r.account}`)),
          h('td', {}, h('span', { class: `badge ${STATUS_BADGE[r.status] ?? ''}` }, r.status), h('div', { class: 'muted', style: 'font-size:12px' }, reasonText(r))),
          h('td', { class: 'actions' },
            ['scheduled', 'retry', 'unknown'].includes(r.status) ? h('button', { onclick: run(() => sendNow(r)) }, 'Send now') : '', ' ',
            open.includes(r.status) ? h('button', { class: 'danger', onclick: run(() => cancelScheduled(r)) }, 'Cancel') : '', ' ',
            h('button', { onclick: run(() => toggleSequence(r, tr)) }, 'Details'),
          ),
        );
        return tr;
      })),
    ),
  );
}

async function toggleSequence(r, tr) {
  const next = tr.nextElementSibling;
  if (next?.classList.contains('seq-detail')) return next.remove();
  const seq = await api('GET', `/api/mail/scheduled/${encodeURIComponent(r.sequenceId)}`);
  tr.after(h('tr', { class: 'seq-detail' }, h('td', { colspan: '4' },
    h('div', { class: 'seq-log' },
      h('div', {}, h('b', {}, `Sequence ${seq.sequenceId}`), ` · stops on mail from: ${seq.stopIf === 'domain' ? 'their company' : seq.stopIf === 'sender' ? 'them' : 'the thread only'}`),
      seq.steps.map((s) => h('div', {}, h('b', {}, `${s.label}: `), `${s.status}${s.reason ? ` (${REASONS[s.reason] ?? s.reason})` : ''}`, s.sentAt ? ` · sent ${when(s.sentAt)}` : s.dueAt ? ` · due ${when(s.dueAt)}` : '', s.text ? h('div', { class: 'muted' }, short(s.text, 200)) : '')),
      h('div', { style: 'margin-top:6px' }, h('b', {}, 'Log')),
      seq.log.map((l) => h('div', {}, `${when(l.at)} · ${l.event}`, l.detail ? h('span', { class: 'muted' }, ` ${short(JSON.stringify(l.detail), 220)}`) : '')),
    ),
  )));
}

async function sendNow(r) {
  if (!confirm(`Send "${r.subject}" to ${r.recipients.join(', ')} now?`)) return;
  const seq = await api('POST', `/api/mail/scheduled/${encodeURIComponent(r.id)}/send-now`);
  const step = seq.steps.find((s) => s.id === r.id);
  banner(step?.status === 'sent' ? 'ok' : 'bad', step?.status === 'sent' ? 'Sent.' : `Not sent: ${step?.status}${step?.reason ? ` (${REASONS[step.reason] ?? step.reason})` : ''}${step?.lastError ? `: ${step.lastError}` : ''}`);
  await refresh();
  await loadScheduled();
}

async function cancelScheduled(r) {
  if (!confirm(r.step === 0 ? `Cancel "${r.subject}" and all its follow-ups?` : `Cancel ${r.label} and the follow-ups after it?`)) return;
  await api('POST', `/api/mail/scheduled/${encodeURIComponent(r.id)}/cancel`);
  banner('ok', 'Cancelled.');
  await refresh();
  await loadScheduled();
}

function localToIso(value) {
  return value ? new Date(value).toISOString() : undefined;
}

// ---------- notification log + channels ----------
function renderNoteChips() {
  const chans = state.overview.channels ?? {};
  $('#note-chips').replaceChildren(
    ...[['', 'All'], ...Object.entries(chans).map(([k, v]) => [k, v.label])].map(([k, label]) =>
      h('button', { class: state.noteChannel === k ? 'on' : '', onclick: run(async () => { state.noteChannel = k; renderNoteChips(); await loadNotes(); }) }, label)),
  );
}

async function loadNotes() {
  const rows = await api('GET', `/api/admin/notifications?limit=200${state.noteChannel ? `&channel=${state.noteChannel}` : ''}`);
  const chans = state.overview.channels ?? {};
  $('#notes').replaceChildren(
    rows.length
      ? h('table', {},
          h('thead', {}, h('tr', {}, h('th', {}, 'When'), h('th', {}, 'Channel'), h('th', {}, 'Message'), h('th', {}, 'Telegram'))),
          h('tbody', {}, rows.map((n) => h('tr', {},
            h('td', {}, when(n.at)),
            h('td', {}, `${chans[n.channel]?.icon ?? ''} ${chans[n.channel]?.label ?? n.channel}`),
            h('td', {}, n.text, n.account ? h('div', { class: 'muted', style: 'font-size:12px' }, n.account) : ''),
            h('td', {}, h('span', { class: `badge ${n.delivery === 'ok' ? 'ok' : n.delivery?.startsWith('failed') ? 'bad' : ''}` }, n.delivery ?? '—')),
          ))))
      : h('p', { class: 'muted' }, 'No notifications yet.'),
  );
}

function currentRoutes() {
  return JSON.parse(JSON.stringify(state.overview.telegram?.routes ?? {}));
}

async function saveRoutes(routes, message) {
  await api('PUT', '/api/admin/telegram', { routes });
  banner('ok', message);
  await refresh();
}

function renderRoutes() {
  const chans = state.overview.channels ?? {};
  const routes = state.overview.telegram?.routes ?? {};
  const form = $('#tg-routes');
  form.replaceChildren(
    h('table', {},
      h('thead', {}, h('tr', {}, h('th', {}, 'Channel'), h('th', {}, 'Chat id'), h('th', {}, 'Topic id'), h('th', {}, 'Off'), h('th', {}))),
      h('tbody', {}, Object.entries(chans).map(([k, v]) => h('tr', {},
        h('td', {}, `${v.icon} ${v.label}`),
        h('td', {}, h('input', { type: 'text', name: `${k}.chatId`, value: routes[k]?.chatId ?? '', placeholder: 'default chat', inputmode: 'numeric' })),
        h('td', {}, h('input', { type: 'text', name: `${k}.threadId`, value: routes[k]?.threadId ?? '', placeholder: 'none', inputmode: 'numeric' })),
        h('td', {}, h('input', { type: 'checkbox', name: `${k}.off`, checked: Boolean(routes[k]?.off) })),
        h('td', { class: 'actions' }, h('button', { type: 'button', onclick: run(async () => {
          const r = await api('POST', '/api/admin/notify/test', { channel: k });
          banner(r.delivery === 'ok' ? 'ok' : 'bad', `Test on "${v.label}": ${r.delivery}`);
        }) }, 'Test')),
      ))),
    ),
    h('button', { class: 'primary', type: 'submit', style: 'margin-top:8px' }, 'Save channels'),
  );
}

function routesFromForm(form) {
  const out = {};
  for (const k of Object.keys(state.overview.channels ?? {})) {
    out[k] = { chatId: form.elements[`${k}.chatId`].value.trim(), threadId: form.elements[`${k}.threadId`].value.trim(), off: form.elements[`${k}.off`].checked };
  }
  return out;
}

// ---------- load ----------
async function refresh() {
  state.overview = await api('GET', '/api/admin/overview');
  renderAccounts();
  renderWatches();
  renderKeys();
  renderSnippets();
  renderSettings();
  renderAlerts();
  renderBackups();
  fillAccountSelects();
  renderRoutes();
  renderNoteChips();
}

async function boot() {
  const params = new URLSearchParams(location.search);
  if (params.get('connected')) banner('ok', `Connected ${params.get('connected')}.`);
  if (params.get('error')) banner('bad', `Could not connect: ${params.get('error')}`);
  if (params.has('connected') || params.has('error')) history.replaceState(null, '', '/app');
  try {
    await api('GET', '/api/admin/me');
  } catch {
    return;
  }
  $('#login').classList.add('hidden');
  $('#app').classList.remove('hidden');
  $('#nav').classList.remove('hidden');
  await refresh();
  state.events = await api('GET', '/api/admin/events?limit=100');
  renderEvents();
  startStream();
  try {
    state.notify = localStorage.getItem('jh-notify') === '1' && 'Notification' in window && Notification.permission === 'granted';
    if (state.notify) $('#desktop-notify').textContent = 'Desktop notifications: on';
    showTab(localStorage.getItem('jh-tab') || 'accounts');
  } catch {
    showTab('accounts');
  }
}

// ---------- wiring ----------
$('#login-form').addEventListener('submit', run(async (e) => {
  e.preventDefault();
  await api('POST', '/api/admin/login', { key: e.target.key.value });
  e.target.reset();
  banner('', '');
  await boot();
}));
$('#logout').addEventListener('click', run(async () => {
  await api('POST', '/api/admin/logout');
  showLogin();
}));
for (const b of document.querySelectorAll('#nav button[data-tab]')) b.addEventListener('click', () => showTab(b.dataset.tab));

$('#watch-form').addEventListener('submit', run(async (e) => {
  e.preventDefault();
  const f = e.target;
  const accs = checked(f, 'accounts');
  const w = await api('POST', '/api/admin/watches', { name: f.name.value, query: f.query.value, webhookUrl: f.webhookUrl.value, accounts: accs.includes('*') || !accs.length ? ['*'] : accs });
  f.reset();
  $('#watch-secret').replaceChildren(w.webhookUrl ? h('div', { class: 'secret' }, `Watch "${w.name}" created. Webhook signing secret (also under Secret later): `, h('code', {}, w.webhookSecret)) : '');
  banner('ok', `Watch "${w.name}" created. New matching mail shows up from the next check.`);
  await refresh();
}));

$('#key-form').addEventListener('submit', run(async (e) => {
  e.preventDefault();
  const f = e.target;
  const accs = checked(f, 'accounts');
  const cap = f.sendDailyCap.value === '' ? null : Number(f.sendDailyCap.value);
  const { key, record } = await api('POST', '/api/admin/keys', {
    name: f.name.value,
    scopes: checked(f, 'scopes'),
    accounts: accs.includes('*') || !accs.length ? ['*'] : accs,
    sendDailyCap: cap,
    recipientRules: { allow: csv(f.allow.value), block: csv(f.block.value) },
  });
  f.reset();
  $('#new-key').replaceChildren(h('div', { class: 'secret' }, `Key "${record.name}" created. Copy it now; it is not shown again: `, h('code', {}, key)));
  await refresh();
}));

$('#settings-form').addEventListener('submit', run(async (e) => {
  e.preventDefault();
  const f = e.target;
  await api('PATCH', '/api/admin/settings', {
    sendPaused: f.sendPaused.checked,
    labelSent: f.labelSent.checked,
    defaultSendCap: Number(f.defaultSendCap.value),
    pollSeconds: Number(f.pollSeconds.value),
    alertAfterFailures: Number(f.alertAfterFailures.value),
    alertStaleHours: Number(f.alertStaleHours.value),
    backupKeep: Number(f.backupKeep.value),
    assistantWebhookTarget: f.assistantWebhook.checked ? f.assistantWebhook.value : '',
    followupSnap: f.followupSnap.checked,
    workStartHour: Number(f.workStartHour.value),
    workEndHour: Number(f.workEndHour.value),
  });
  banner('ok', 'Settings saved.');
  await refresh();
}));

$('#check-now').addEventListener('click', run(async () => {
  const r = await api('POST', '/api/admin/watch/run');
  const errs = Object.entries(r.errors ?? {});
  banner(errs.length ? 'bad' : 'ok', r.skipped ? 'A check is already running.' : `Checked: ${r.events} new event(s).${errs.length ? ` Errors: ${errs.map(([k, v]) => `${k}: ${v}`).join('; ')}` : ''}`);
  await refresh();
}));
$('#desktop-notify').addEventListener('click', run(toggleDesktopNotify));

for (const b of document.querySelectorAll('.add-fu')) b.addEventListener('click', () => addFollowUp(b.closest('form')));
$('#sched-filter').addEventListener('change', run(loadScheduled));
$('#sched-refresh').addEventListener('click', run(async () => {
  await refresh();
  await loadScheduled();
}));
$('#sched-form').addEventListener('submit', run(async (e) => {
  e.preventDefault();
  const f = e.target;
  const seq = await api('POST', '/api/mail/scheduled', {
    account: f.account.value,
    to: f.to.value,
    cc: f.cc.value || undefined,
    subject: f.subject.value,
    text: f.text.value,
    sendAt: localToIso(f.sendAt.value),
    followUps: followUpsOf(f),
    stopIf: f.stopIf.value,
  });
  f.reset();
  f.querySelector('.fus').replaceChildren();
  banner('ok', `Scheduled for ${when(seq.steps[0].dueAt)}${seq.steps.length > 1 ? ` with ${seq.steps.length - 1} follow-up(s)` : ''}.`);
  await refresh();
  await loadScheduled();
}));
$('#find-sent-form').addEventListener('submit', run(async (e) => {
  e.preventDefault();
  const f = e.target;
  const r = await api('GET', `/api/mail/messages?account=${encodeURIComponent(f.account.value)}&max=10&q=${encodeURIComponent(`in:sent ${f.q.value}`.trim())}`);
  $('#sent-results').replaceChildren(
    r.messages.length
      ? h('table', {}, h('tbody', {}, r.messages.map((m) => h('tr', {},
          h('td', {}, when(m.receivedAt)),
          h('td', {}, h('b', {}, m.subject || '(no subject)'), h('div', { class: 'muted', style: 'font-size:12px' }, `to ${m.to ?? ''}`)),
          h('td', { class: 'actions' }, h('button', { onclick: () => {
            state.pick = { account: f.account.value, id: m.id };
            const ff = $('#followup-form');
            ff.classList.remove('hidden');
            ff.querySelector('.fus').replaceChildren();
            addFollowUp(ff, 5);
            $('#followup-target').textContent = `Follow-ups for "${m.subject || '(no subject)'}" to ${m.to ?? ''} (sent ${when(m.receivedAt)}).`;
          } }, 'Follow up')),
        ))))
      : h('p', { class: 'muted' }, 'No sent mail matches.'),
  );
}));
$('#followup-form').addEventListener('submit', run(async (e) => {
  e.preventDefault();
  if (!state.pick) return;
  const f = e.target;
  const seq = await api('POST', '/api/mail/scheduled/followup', { account: state.pick.account, messageId: state.pick.id, followUps: followUpsOf(f), stopIf: f.stopIf.value });
  state.pick = null;
  f.classList.add('hidden');
  $('#sent-results').replaceChildren();
  banner('ok', `First follow-up on ${when(seq.steps[1].dueAt)}, unless they answer first.`);
  await refresh();
  await loadScheduled();
}));
$('#tg-routes').addEventListener('submit', run(async (e) => {
  e.preventDefault();
  await saveRoutes(routesFromForm(e.target), 'Channels saved.');
}));

$('#tg-form').addEventListener('submit', run(async (e) => {
  e.preventDefault();
  const f = e.target;
  const s = await api('PUT', '/api/admin/telegram', { botToken: f.botToken.value || undefined, chatId: f.chatId.value });
  f.botToken.value = '';
  banner('ok', `Telegram bot @${s.botUsername ?? '?'} saved.${s.chatId ? '' : ' Now open the bot, press Start, and press Find my chat id.'}`);
  await refresh();
}));
$('#tg-find').addEventListener('click', run(async () => {
  const chats = await api('POST', '/api/admin/telegram/chats');
  $('#tg-chats').replaceChildren(
    chats.length
      ? h('div', {}, h('p', { class: 'hint' }, 'Chats that messaged the bot. Pick yours:'),
          chats.map((c) => h('div', { style: 'margin:6px 0' },
            h('b', {}, `${c.name || '(no name)'}${c.username ? ` @${c.username}` : ''}`), h('span', { class: 'muted' }, ` · ${c.type} · ${c.chatId}${c.threadId ? ` · topic ${c.threadId}` : ''} `),
            c.type === 'topic' ? '' : h('button', { type: 'button', onclick: run(async () => {
              await api('PUT', '/api/admin/telegram', { chatId: c.chatId });
              $('#tg-chats').replaceChildren();
              banner('ok', `Default chat is now ${c.name || c.chatId}. Press Send test alert to check.`);
              await refresh();
            }) }, 'Use as default'), ' ',
            Object.entries(state.overview.channels ?? {}).map(([k, v]) => h('button', { type: 'button', onclick: run(async () => {
              const routes = currentRoutes();
              routes[k] = { chatId: c.chatId, threadId: c.threadId ?? '', off: false };
              await saveRoutes(routes, `"${v.label}" now goes to ${c.name || c.chatId}.`);
            }) }, `${v.icon} ${v.label.split(' ')[0]}`)),
          )))
      : h('p', { class: 'hint' }, 'No messages yet. Open your bot in Telegram, press Start (or send any message), then try again.'),
  );
}));
$('#tg-test').addEventListener('click', run(async () => {
  const r = await api('POST', '/api/admin/alerts/test');
  banner(r.delivery === 'ok' ? 'ok' : 'bad', r.delivery === 'ok' ? 'Test alert sent. Check Telegram.' : `Test alert not delivered: ${r.delivery}`);
  await refresh();
}));
$('#tg-remove').addEventListener('click', run(async () => {
  if (!confirm('Remove the Telegram bot token and chat id from this server?')) return;
  await api('DELETE', '/api/admin/telegram');
  banner('ok', 'Telegram removed.');
  await refresh();
}));
$('#dc-form').addEventListener('submit', run(async (e) => {
  e.preventDefault();
  const f = e.target;
  const s = await api('PUT', '/api/admin/discord', { webhookUrl: f.webhookUrl.value });
  f.webhookUrl.value = '';
  banner('ok', `Discord webhook "${s.name ?? '?'}" saved. Press Send test message to check.`);
  await refresh();
}));
$('#dc-test').addEventListener('click', run(async () => {
  await api('POST', '/api/admin/discord/test');
  banner('ok', 'Test message sent. Check Discord.');
  await refresh();
}));
$('#dc-remove').addEventListener('click', run(async () => {
  if (!confirm('Remove the Discord webhook from this server? Agents can no longer post to Discord.')) return;
  await api('DELETE', '/api/admin/discord');
  banner('ok', 'Discord removed.');
  await refresh();
}));
$('#backup-now').addEventListener('click', run(async () => {
  const r = await api('POST', '/api/admin/backups/run');
  banner('ok', `Backed up: ${r.files.join(', ')}`);
  await refresh();
}));

boot().catch((err) => banner('bad', err.message));
