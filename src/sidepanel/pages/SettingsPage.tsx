import { useEffect, useState } from 'react';
import { browserLeftovers, moveBrowserDataToServer, type BrowserCollection } from '@shared/moveToServer';
import { rematchAllPosts } from '@shared/posts';
import { rematchAllWhatsApp } from '@shared/whatsapp';
import { checkServer, getSettings, settingsStore } from '@shared/storage';
import { DEFAULT_SETTINGS, type Settings } from '@shared/types';
import { parseKeywordList } from '@shared/utils/keywords';

/**
 * Keyword filters and extraction options. Keywords are matched
 * case-insensitively as phrases against post text (+ author headline on
 * LinkedIn). Saving re-tags every stored LinkedIn and WhatsApp post.
 */
export function SettingsPage() {
  const [form, setForm] = useState<Settings | null>(null);
  const [include, setInclude] = useState('');
  const [exclude, setExclude] = useState('');
  const [message, setMessage] = useState('');
  const [serverMsg, setServerMsg] = useState('');
  const [serverOk, setServerOk] = useState(false);
  /** Rows the removed browser storage mode left in chrome.storage.local, per collection. */
  const [leftovers, setLeftovers] = useState<Partial<Record<BrowserCollection, number>>>({});
  const [moving, setMoving] = useState(false);
  const [moveMsg, setMoveMsg] = useState('');
  const [moveOk, setMoveOk] = useState(false);

  useEffect(() => {
    void browserLeftovers().then(setLeftovers);
  }, []);

  const moveToServer = async () => {
    setMoving(true);
    setMoveMsg('');
    try {
      const results = await moveBrowserDataToServer();
      setMoveOk(true);
      setMoveMsg(`Moved. ${results.map((r) => `${r.collection}: ${r.added} added, ${r.updated} merged`).join('; ')}. The browser copy is cleared.`);
    } catch (err) {
      setMoveOk(false);
      setMoveMsg(`${(err as Error).message} Nothing was cleared from the browser for the collection that failed.`);
    } finally {
      setMoving(false);
      setLeftovers(await browserLeftovers());
    }
  };

  const testServer = async () => {
    if (!form) return;
    try {
      const health = await checkServer(form.storage.serverUrl, form.storage.apiKey);
      setServerOk(true);
      setServerMsg(`OK. ${health.db}. ${Object.entries(health.counts).map(([k, v]) => `${k}: ${v}`).join(', ') || 'empty'}`);
    } catch (err) {
      setServerOk(false);
      setServerMsg((err as Error).message);
    }
  };

  useEffect(() => {
    void getSettings().then((s) => {
      setForm(s);
      setInclude(s.keywords.include.join('\n'));
      setExclude(s.keywords.exclude.join('\n'));
    });
  }, []);

  if (!form) return <p className="muted">Loading...</p>;

  const save = async () => {
    const next: Settings = {
      ...form,
      keywords: { include: parseKeywordList(include), exclude: parseKeywordList(exclude) },
    };
    await settingsStore.set(next);
    const count = await rematchAllPosts();
    const waCount = await rematchAllWhatsApp();
    setMessage(`Saved. Re-tagged ${count} LinkedIn and ${waCount} WhatsApp post(s).`);
    setTimeout(() => setMessage(''), 3000);
  };

  const reset = () => {
    setForm(DEFAULT_SETTINGS);
    setInclude(DEFAULT_SETTINGS.keywords.include.join('\n'));
    setExclude(DEFAULT_SETTINGS.keywords.exclude.join('\n'));
  };

  const num = (key: keyof Settings['extract'], value: string) =>
    setForm({ ...form, extract: { ...form.extract, [key]: Math.max(1, Number(value) || 0) } });
  const waNum = (key: keyof Settings['whatsapp'], value: string, min = 1) =>
    setForm({ ...form, whatsapp: { ...form.whatsapp, [key]: Math.max(min, Number(value) || 0) } });
  const waFlag = (key: 'onlyJobPosts' | 'scroll' | 'expand', value: boolean) => setForm({ ...form, whatsapp: { ...form.whatsapp, [key]: value } });

  return (
    <div>
      <h2>Settings</h2>

      <h3>Keyword filters</h3>
      <label className="field">
        <span>Include keywords (one per line or comma-separated). Posts are tagged with every hit.</span>
        <textarea rows={6} value={include} onChange={(e) => setInclude(e.target.value)} />
      </label>
      <label className="field">
        <span>Exclude keywords. Matching posts are kept but hidden by default.</span>
        <textarea rows={3} value={exclude} onChange={(e) => setExclude(e.target.value)} />
      </label>
      <label className="check">
        <input type="checkbox" checked={form.captureOnlyMatching} onChange={(e) => setForm({ ...form, captureOnlyMatching: e.target.checked })} />
        store only posts that hit an include keyword, LinkedIn and WhatsApp (default: store everything, filter later)
      </label>

      <h3>LinkedIn extraction</h3>
      <label className="field">
        <span>Posts to capture per Extract (also editable on the Posts tab)</span>
        <input type="number" min={1} value={form.extract.maxPosts} onChange={(e) => num('maxPosts', e.target.value)} />
      </label>
      <label className="field">
        <span>Posts to capture per More press</span>
        <input type="number" min={1} value={form.extract.moreBatch} onChange={(e) => num('moreBatch', e.target.value)} />
      </label>
      <div className="row">
        <label className="field">
          <span>Pause between scrolls, at least (seconds)</span>
          <input type="number" min={0.5} step={0.5} value={form.extract.pauseMinMs / 1000} onChange={(e) => num('pauseMinMs', String(Number(e.target.value) * 1000))} />
        </label>
        <label className="field">
          <span>at most (seconds). A random time in between is used each scroll</span>
          <input type="number" min={0.5} step={0.5} value={form.extract.pauseMaxMs / 1000} onChange={(e) => num('pauseMaxMs', String(Number(e.target.value) * 1000))} />
        </label>
      </div>
      <label className="field">
        <span>Wait for new posts after each scroll, at most (ms)</span>
        <input type="number" min={300} step={100} value={form.extract.scrollDelayMs} onChange={(e) => num('scrollDelayMs', e.target.value)} />
      </label>
      <label className="check">
        <input type="checkbox" checked={form.extract.scroll} onChange={(e) => setForm({ ...form, extract: { ...form.extract, scroll: e.target.checked } })} />
        scroll to load more posts
      </label>
      <label className="check">
        <input type="checkbox" checked={form.extract.expand} onChange={(e) => setForm({ ...form, extract: { ...form.extract, expand: e.target.checked } })} />
        click "...more" to expand posts
      </label>

      <h3>WhatsApp extraction</h3>
      <label className="field">
        <span>Job posts to capture per Extract (also editable on the WhatsApp tab). Other messages are read but not stored</span>
        <input type="number" min={1} value={form.whatsapp.maxPosts} onChange={(e) => waNum('maxPosts', e.target.value)} />
      </label>
      <label className="field">
        <span>Job posts to capture per More press</span>
        <input type="number" min={1} value={form.whatsapp.moreBatch} onChange={(e) => waNum('moreBatch', e.target.value)} />
      </label>
      <label className="field">
        <span>Stop at messages older than (days, 0 = no limit)</span>
        <input type="number" min={0} value={form.whatsapp.maxAgeDays} onChange={(e) => waNum('maxAgeDays', e.target.value, 0)} />
      </label>
      <div className="row">
        <label className="field">
          <span>Pause between scrolls, at least (seconds)</span>
          <input type="number" min={0.5} step={0.5} value={form.whatsapp.pauseMinMs / 1000} onChange={(e) => waNum('pauseMinMs', String(Number(e.target.value) * 1000))} />
        </label>
        <label className="field">
          <span>at most (seconds)</span>
          <input type="number" min={0.5} step={0.5} value={form.whatsapp.pauseMaxMs / 1000} onChange={(e) => waNum('pauseMaxMs', String(Number(e.target.value) * 1000))} />
        </label>
      </div>
      <label className="field">
        <span>Wait for older messages after each scroll up, at most (ms)</span>
        <input type="number" min={300} step={100} value={form.whatsapp.scrollDelayMs} onChange={(e) => waNum('scrollDelayMs', e.target.value)} />
      </label>
      <label className="check">
        <input type="checkbox" checked={form.whatsapp.onlyJobPosts} onChange={(e) => waFlag('onlyJobPosts', e.target.checked)} />
        store only messages that look like job posts (hiring words, experience, location, email or phone)
      </label>
      <label className="check">
        <input type="checkbox" checked={form.whatsapp.scroll} onChange={(e) => waFlag('scroll', e.target.checked)} />
        scroll up to load older messages
      </label>
      <label className="check">
        <input type="checkbox" checked={form.whatsapp.expand} onChange={(e) => waFlag('expand', e.target.checked)} />
        click "Read more" on long messages
      </label>

      <div className="row">
        <button className="primary" onClick={() => void save()}>
          Save
        </button>
        <button onClick={reset}>Reset to defaults</button>
        {message && <span className="success small">{message}</span>}
      </div>

      <h3>Storage</h3>
      <p className="muted small">
        All job data is stored in the SQLite file on this laptop through the local server (run <code>npm run server</code>). Nothing is stored in the browser.
      </p>
      <label className="field">
        <span>Server URL</span>
        <input type="url" value={form.storage.serverUrl} onChange={(e) => setForm({ ...form, storage: { ...form.storage, serverUrl: e.target.value } })} />
      </label>
      <label className="field">
        <span>
          API key (scopes jobs:read and jobs:write). Create one with <code>npm run keys -- create extension --scopes jobs:read,jobs:write</code> or in the
          dashboard at /app. Press Save after pasting it.
        </span>
        <input
          type="password"
          autoComplete="off"
          spellCheck={false}
          placeholder="jh_..."
          value={form.storage.apiKey}
          onChange={(e) => setForm({ ...form, storage: { ...form.storage, apiKey: e.target.value.trim() } })}
        />
      </label>
      <div className="row">
        <button onClick={() => void testServer()}>Test connection</button>
        {serverMsg && <span className={serverOk ? 'success small' : 'error small'}>{serverMsg}</span>}
      </div>
      <p className="muted small">
        LinkedIn posts, searches, WhatsApp posts, contacts, applications and fill reports live on the server. Only your profile and these settings (server URL and
        key) stay in the browser.
      </p>
      {Object.keys(leftovers).length > 0 && (
        <div className="status-bar error">
          <div>
            Data from the old browser storage mode is still in this browser:{' '}
            {Object.entries(leftovers)
              .map(([name, n]) => `${name} ${n}`)
              .join(', ')}
            . Move it to the server: new rows are added, rows the server already has are merged (the server keeps its status and notes), then the browser copy is
            deleted.
          </div>
          <div className="row">
            <button className="primary" onClick={() => void moveToServer()} disabled={moving}>
              {moving ? 'Moving...' : 'Move to server'}
            </button>
          </div>
        </div>
      )}
      {moveMsg && <div className={moveOk ? 'success small' : 'error small'}>{moveMsg}</div>}
    </div>
  );
}
