import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  companyKey,
  companyPeers,
  contactIdOf,
  followUpQueue,
  knownCompanies,
  mergeConnections,
  mergeContact,
  newContact,
  profileSlug,
  setStage,
  type ConnectionsReview,
  type FollowUp,
  type KnownCompany,
} from '@shared/contacts';
import type { LinkedInProfileSnapshot } from '../../content/linkedin/profile';
import { contactsRepo, settingsStore } from '@shared/storage';
import { CONTACT_STAGES, type Contact, type ContactDetailField, type ContactStage } from '@shared/types';
import { COMPANY_LIST_ID, ContactCard, DetailInputs, dateTime, updateContact } from '../components/ContactCard';
import { download, stamp } from '../lib/export';
import { useFlash, useRepository, useValueStore } from '../lib/hooks';
import { storageStatus, type ServerStatus } from '../lib/server';
import { askTab, isLinkedInUrl } from '../lib/tabs';

interface Props {
  activeTab: chrome.tabs.Tab | undefined;
}

const CONNECTIONS_URL = 'https://www.linkedin.com/mynetwork/invite-connect/connections/';
const isConnectionsPage = (url?: string) => !!url && /^https:\/\/www\.linkedin\.com\/mynetwork\/invite-connect\/connections\/?/i.test(url);

/**
 * Network tab: LinkedIn people you saved, sent a request to, or connected
 * with, and who still needs a message. Lightweight on purpose: no timers.
 * It reads the open profile or connections page only when the active tab's
 * URL or load state changes, never scrolls LinkedIn, and checks the storage
 * server once when opened.
 */
export function NetworkPage({ activeTab }: Props) {
  const { items: contacts } = useRepository(contactsRepo);
  const { value: settings } = useValueStore(settingsStore);
  const [status, setStatus] = useState<ServerStatus | null>(null);
  const [query, setQuery] = useState('');
  const [stage, setStageFilter] = useState<ContactStage | 'all'>('all');
  const [recruitersOnly, setRecruitersOnly] = useState(false);
  /** '' = any company, NO_COMPANY = none set, else a companyKey. */
  const [company, setCompany] = useState('');
  const companies = useMemo(() => knownCompanies(contacts), [contacts]);

  useEffect(() => {
    void storageStatus().then(setStatus);
  }, [settings?.storage.serverUrl, settings?.storage.apiKey]);

  const { accepted, newConnections, waiting } = useMemo(() => followUpQueue(contacts, new Date().toISOString()), [contacts]);

  const counts = useMemo(() => {
    const c: Record<string, number> = { all: contacts.length };
    for (const s of CONTACT_STAGES) c[s] = contacts.filter((x) => x.stage === s).length;
    return c;
  }, [contacts]);

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return contacts
      .filter((c) => stage === 'all' || c.stage === stage)
      .filter((c) => !recruitersOnly || c.recruiter)
      .filter((c) => !company || (company === NO_COMPANY ? !companyKey(c.company) : companyKey(c.company) === company))
      .filter((c) => !q || [c.name, c.company, c.headline, c.notes, c.topic, c.hiringFor, c.email, c.location].some((f) => f?.toLowerCase().includes(q)))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }, [contacts, query, stage, recruitersOnly, company]);

  return (
    <div>
      {status && !status.ok && <div className="status-bar error">{status.message}</div>}
      <datalist id={COMPANY_LIST_ID}>
        {companies.map((c) => (
          <option key={c.key} value={c.name} />
        ))}
      </datalist>

      {profileSlug(activeTab?.url) && isLinkedInUrl(activeTab?.url) && <ThisProfile activeTab={activeTab!} contacts={contacts} companies={companies} />}

      <DailyReview activeTab={activeTab} contacts={contacts} />

      <h2>Follow up</h2>
      {accepted.length + newConnections.length + waiting.length === 0 ? (
        <p className="muted small">Nothing waiting. Press "Request sent" on a post or profile and the person shows up here until you message them.</p>
      ) : (
        <>
          {accepted.length > 0 && <FollowUpList title="Accepted your request, send a message" items={accepted} next="messaged" label="Messaged" verb="connected" />}
          {newConnections.length > 0 && <FollowUpList title="New connections" items={newConnections} next="messaged" label="Messaged" verb="connected" dismiss />}
          {waiting.length > 0 && <FollowUpList title="Waiting for them to accept" items={waiting} next="connected" label="Accepted" verb="sent" />}
        </>
      )}

      <h2>All contacts</h2>
      <div className="chips">
        {(['all', ...CONTACT_STAGES] as const).map((s) => (
          <button key={s} className={s === stage ? 'chip kw on' : 'chip kw'} onClick={() => setStageFilter(s)}>
            {s} ({counts[s] ?? 0})
          </button>
        ))}
      </div>
      <div className="row">
        <input className="grow" type="search" placeholder="Search name, company, headline, notes, details" value={query} onChange={(e) => setQuery(e.target.value)} />
        {companies.length > 0 && (
          <select value={company} onChange={(e) => setCompany(e.target.value)} style={{ width: 'auto' }} title="Company">
            <option value="">any company</option>
            {[...companies]
              .sort((a, b) => a.name.localeCompare(b.name))
              .map((c) => (
                <option key={c.key} value={c.key}>
                  {c.name} ({c.people})
                </option>
              ))}
            <option value={NO_COMPANY}>no company ({contacts.filter((c) => !companyKey(c.company)).length})</option>
          </select>
        )}
        <label className="check small">
          <input type="checkbox" checked={recruitersOnly} onChange={(e) => setRecruitersOnly(e.target.checked)} /> recruiters only
        </label>
        <button onClick={() => download(`contacts-${stamp()}.json`, JSON.stringify(shown, null, 2), 'application/json')} disabled={!shown.length}>
          Export
        </button>
      </div>
      {shown.length === 0 ? (
        <p className="muted">{contacts.length ? 'No contact matches these filters.' : 'No contacts yet. Open a LinkedIn profile, or press "Request sent" on a post in the Posts tab.'}</p>
      ) : (
        shown.map((c) => <ContactCard key={c.id} contact={c} />)
      )}
    </div>
  );
}

/**
 * The daily review. On the connections page it reads the cards already
 * loaded (newest first by default) and merges them: tracked people who
 * accepted become "connected", people new since the last review are added.
 * It never scrolls; scroll by hand and press "read again" to see further.
 */
function DailyReview({ activeTab, contacts }: { activeTab: chrome.tabs.Tab | undefined; contacts: Contact[] }) {
  const [review, setReview] = useState<(ConnectionsReview & { rows: number }) | null>(null);
  const [error, setError] = useState('');
  const busy = useRef(false);
  const latest = useRef(contacts);
  latest.current = contacts;
  const onPage = isConnectionsPage(activeTab?.url);
  const tabId = activeTab?.id;

  const read = useCallback(
    async (retryIfEmpty: boolean) => {
      if (!tabId || busy.current) return;
      busy.current = true;
      setError('');
      try {
        const { rows } = await askTab(tabId, 'LINKEDIN_CONNECTIONS_READ', {});
        if (!rows.length && retryIfEmpty) {
          // LinkedIn renders the list after the page load event; one more look shortly after, then stop.
          busy.current = false;
          window.setTimeout(() => void read(false), 2000);
          return;
        }
        const now = new Date().toISOString();
        const result = mergeConnections(latest.current, rows, now, CONNECTIONS_URL);
        if (result.changed.length) await contactsRepo.putMany(result.changed);
        setReview({ ...result, rows: rows.length });
      } catch (err) {
        setError((err as Error).message);
      } finally {
        busy.current = false;
      }
    },
    [tabId],
  );

  useEffect(() => {
    if (onPage && activeTab?.status === 'complete') void read(true);
  }, [onPage, activeTab?.status, activeTab?.url, read]);

  if (!onPage) {
    return (
      <p className="small">
        Daily review:{' '}
        <a href={CONNECTIONS_URL} target="_blank" rel="noreferrer">
          open your connections
        </a>{' '}
        and this tab marks who accepted and lists new connections.
      </p>
    );
  }
  return (
    <div className="card">
      <div className="title">Daily review</div>
      {error && <div className="error small">{error}</div>}
      {review && (
        <div className="small">
          Read {review.rows} connection{review.rows === 1 ? '' : 's'} on screen: <b>{review.accepted.length}</b> accepted your request, <b>{review.added.length}</b> new since{' '}
          {review.cutoff}, {review.known} already known, {review.older} older (not stored)
          {review.undated ? `, ${review.undated} without a date (not stored)` : ''}.
          {review.rows === 0 && ' No cards found yet: wait for the list to show, then press read again.'}
        </div>
      )}
      <div className="row">
        <button onClick={() => void read(false)}>Read again</button>
        <span className="muted small">Only reads cards already loaded. Scroll the page yourself to load more.</span>
      </div>
    </div>
  );
}

function FollowUpList({ title, items, next, label, verb, dismiss }: { title: string; items: FollowUp[]; next: ContactStage; label: string; verb: string; dismiss?: boolean }) {
  return (
    <div className="card">
      <div className="title">
        {title} ({items.length})
      </div>
      {items.map(({ contact, days }) => (
        <div key={contact.id} className="row">
          <a className="grow" href={contact.profileUrl} target="_blank" rel="noreferrer">
            {contact.name}
            {contact.company ? ` · ${contact.company}` : ''}
          </a>
          <span className={days >= 7 ? 'small error' : 'muted small'}>
            {verb} {days === 0 ? 'today' : `${days}d ago`}
          </span>
          <button onClick={() => void updateContact(contact.id, (c) => setStage(c, next, new Date().toISOString()))}>{label}</button>
          {dismiss && (
            <button title="No message planned: hide from this list" onClick={() => void updateContact(contact.id, (c) => ({ ...c, dismissedAt: new Date().toISOString(), updatedAt: new Date().toISOString() }))}>
              Dismiss
            </button>
          )}
        </div>
      ))}
    </div>
  );
}

const EMPTY_DETAILS: Record<ContactDetailField, string> = { postUrl: '', topic: '', email: '', phone: '', hiringFor: '', location: '' };
const POST_DETAILS: ContactDetailField[] = ['postUrl', 'topic'];
/** Recruiter ticked: also how to reach them and what they hire for. */
const ALL_DETAILS: ContactDetailField[] = ['postUrl', 'topic', 'hiringFor', 'location', 'email', 'phone'];

const NO_COMPANY = '-';

/**
 * Other saved people at the company typed in the form, and their post links,
 * so one job link serves every recruiter there: "use" fills Post to discuss.
 */
function SameCompany({ contacts, company, exceptId, postUrl, onUse }: { contacts: Contact[]; company: string; exceptId: string; postUrl: string; onUse: (url: string) => void }) {
  const { people, links } = useMemo(() => companyPeers(contacts, company, exceptId), [contacts, company, exceptId]);
  if (!people.length) return null;
  const shown = people.slice(0, 6);
  return (
    <div className="small">
      <b>{company.trim()}</b>: {people.length} saved ({shown.map((p) => `${p.name}, ${p.stage}`).join('; ')}
      {people.length > shown.length ? '; ...' : ''})
      {links.map((url) => (
        <div key={url} className="row">
          <a className="grow" href={url} target="_blank" rel="noreferrer" title={url}>
            {url.replace(/^https?:\/\/(www\.)?/, '').slice(0, 60)}
          </a>
          {url === postUrl ? <span className="muted">in use</span> : <button onClick={() => onUse(url)}>use</button>}
        </div>
      ))}
    </div>
  );
}

/** The profile open in the active tab: stored card, or a form to save it. */
function ThisProfile({ activeTab, contacts, companies }: { activeTab: chrome.tabs.Tab; contacts: Contact[]; companies: KnownCompany[] }) {
  /** undefined = not read yet, null = the page did not look like a profile. */
  const [snap, setSnap] = useState<LinkedInProfileSnapshot | null | undefined>(undefined);
  const [error, setError] = useState('');
  const [name, setName] = useState('');
  const [headline, setHeadline] = useState('');
  const [company, setCompany] = useState('');
  const [recruiter, setRecruiter] = useState(false);
  const [details, setDetails] = useState<Record<ContactDetailField, string>>(EMPTY_DETAILS);
  const [flash, setFlash] = useFlash();

  const slug = profileSlug(activeTab.url)!;
  const stored = contacts.find((c) => c.id === contactIdOf(slug));

  // Typed details belong to one person: clear them when the profile changes.
  useEffect(() => setDetails(EMPTY_DETAILS), [slug]);

  const read = useCallback(async () => {
    if (!activeTab.id) return;
    setError('');
    try {
      const s = await askTab(activeTab.id, 'LINKEDIN_PROFILE_READ', {});
      setSnap(s);
      if (s) {
        const draft = newContact(s, { kind: 'profile' }, new Date().toISOString());
        setName(draft.name);
        setHeadline(draft.headline ?? '');
        setCompany(draft.company ?? '');
        setRecruiter(draft.recruiter);
      }
    } catch (err) {
      setError((err as Error).message);
    }
  }, [activeTab.id]);

  // LinkedIn is a single-page app: read again when the URL changes or the tab finishes loading.
  useEffect(() => {
    void read();
  }, [read, activeTab.url, activeTab.status]);

  const save = async (stage: ContactStage) => {
    const time = new Date().toISOString();
    const fresh = newContact({ slug, name: name || slug, headline, company, recruiter, ...details }, { kind: 'profile', url: activeTab.url }, time);
    const existing = await contactsRepo.get(fresh.id);
    await contactsRepo.put(setStage(mergeContact(existing, fresh), stage, time));
    setFlash(stage === 'saved' ? 'Saved' : `Saved as ${stage}`);
  };

  // What LinkedIn shows about this person right now, as a stage.
  const pageStage: ContactStage | null = snap?.degree === '1st' ? 'connected' : snap?.pending ? 'requested' : null;

  return (
    <div className="card">
      <div className="title">This profile</div>
      {error && <div className="error small">{error}</div>}
      {stored ? (
        <>
          <div className="success small">
            Saved {dateTime(stored.createdAt ?? stored.savedAt)} · {stored.stage}
          </div>
          {pageStage && CONTACT_STAGES.indexOf(pageStage) > CONTACT_STAGES.indexOf(stored.stage) && (
            <div className="row">
              <span className="small">LinkedIn shows {pageStage === 'connected' ? '1st-degree: they accepted' : '"Pending": request sent'}.</span>
              <button onClick={() => void updateContact(stored.id, (c) => setStage(c, pageStage, new Date().toISOString()))}>Mark {pageStage}</button>
            </div>
          )}
          <ContactCard contact={stored} />
        </>
      ) : (
        <>
          <div className="row">
            <input className="grow" placeholder="Name" value={name} onChange={(e) => setName(e.target.value)} />
            <input className="grow" placeholder="Company" list={COMPANY_LIST_ID} value={company} onChange={(e) => setCompany(e.target.value)} />
          </div>
          {!company.trim() && companies[0] && (
            <div className="row">
              <button className="chip kw" title="Fill the company you saved most recently" onClick={() => setCompany(companies[0]?.name ?? '')}>
                last: {companies[0].name}
              </button>
            </div>
          )}
          <div className="row">
            <input className="grow" placeholder="Headline" value={headline} onChange={(e) => setHeadline(e.target.value)} />
          </div>
          <div className="row">
            <label className="check small">
              <input type="checkbox" checked={recruiter} onChange={(e) => setRecruiter(e.target.checked)} /> recruiter
            </label>
            <span className="muted small">
              id {slug}
              {snap?.degree ? ` · ${snap.degree}` : ''}
              {snap?.pending ? ' · Pending' : ''}
            </span>
          </div>
          <SameCompany contacts={contacts} company={company} exceptId={contactIdOf(slug)} postUrl={details.postUrl} onUse={(url) => setDetails((d) => ({ ...d, postUrl: url }))} />
          <DetailInputs values={details} onChange={(k, v) => setDetails((d) => ({ ...d, [k]: v }))} fields={recruiter ? ALL_DETAILS : POST_DETAILS} />
          <div className="row">
            <button onClick={() => void save('saved')}>Save</button>
            <button onClick={() => void save('requested')}>Save + request sent</button>
            {pageStage === 'connected' && <button onClick={() => void save('connected')}>Save as connected</button>}
            <button className="link" onClick={() => void read()}>
              read page again
            </button>
            {flash && <span className="success small">{flash}</span>}
          </div>
          {snap === null && !error && <p className="muted small">Could not read this page yet. Wait for it to load and press "read page again", or type the fields.</p>}
        </>
      )}
    </div>
  );
}
