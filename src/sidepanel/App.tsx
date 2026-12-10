import { useEffect, useState } from 'react';
import { PostsPage } from './pages/PostsPage';
import { WhatsAppPage } from './pages/WhatsAppPage';
import { ProfilePage } from './pages/ProfilePage';
import { AutofillPage } from './pages/AutofillPage';
import { LogPage } from './pages/LogPage';
import { NetworkPage } from './pages/NetworkPage';
import { SettingsPage } from './pages/SettingsPage';
import { useActiveTab } from './lib/hooks';

type Tab = 'posts' | 'network' | 'whatsapp' | 'autofill' | 'profile' | 'log' | 'settings';

const TABS: { id: Tab; label: string }[] = [
  { id: 'posts', label: 'Posts' },
  { id: 'network', label: 'Network' },
  { id: 'whatsapp', label: 'WhatsApp' },
  { id: 'autofill', label: 'Autofill' },
  { id: 'profile', label: 'Profile' },
  { id: 'log', label: 'Log' },
  { id: 'settings', label: 'Settings' },
];

function suggestedTab(url: string | undefined): Tab | null {
  if (!url) return null;
  if (/linkedin\.com\/(?:in|mynetwork)\//i.test(url)) return 'network';
  if (/linkedin\.com/i.test(url)) return 'posts';
  if (/web\.whatsapp\.com/i.test(url)) return 'whatsapp';
  if (/greenhouse\.io|lever\.co|myworkday(jobs|site)\.com/i.test(url)) return 'autofill';
  return null;
}

export function App() {
  const activeTab = useActiveTab();
  const [tab, setTab] = useState<Tab>(() => {
    try {
      return (localStorage.getItem('jh.tab') as Tab) || 'posts';
    } catch {
      return 'posts';
    }
  });
  const [autoSwitched, setAutoSwitched] = useState<string | undefined>();

  // Follow the user: LinkedIn profile or My Network -> Network, other LinkedIn pages -> Posts, WhatsApp Web -> WhatsApp,
  // ATS tab -> Autofill. Once per host and suggested tab, so picking another tab by hand sticks until the kind of page changes.
  useEffect(() => {
    const suggestion = suggestedTab(activeTab?.url);
    const host = activeTab?.url ? new URL(activeTab.url).hostname : undefined;
    const key = `${host}|${suggestion}`;
    if (suggestion && host && key !== autoSwitched) {
      setTab(suggestion);
      setAutoSwitched(key);
    }
  }, [activeTab?.url, autoSwitched]);

  useEffect(() => {
    try {
      localStorage.setItem('jh.tab', tab);
    } catch {
      /* ignore */
    }
  }, [tab]);

  return (
    <div className="app">
      <nav className="tabs">
        {TABS.map((t) => (
          <button key={t.id} className={t.id === tab ? 'tab active' : 'tab'} onClick={() => setTab(t.id)}>
            {t.label}
          </button>
        ))}
      </nav>
      <main className="page">
        {tab === 'posts' && <PostsPage activeTab={activeTab} />}
        {tab === 'network' && <NetworkPage activeTab={activeTab} />}
        {tab === 'whatsapp' && <WhatsAppPage activeTab={activeTab} />}
        {tab === 'autofill' && <AutofillPage activeTab={activeTab} />}
        {tab === 'profile' && <ProfilePage />}
        {tab === 'log' && <LogPage />}
        {tab === 'settings' && <SettingsPage />}
      </main>
    </div>
  );
}
