import { useState } from 'react';
import { contactDetails, setStage } from '@shared/contacts';
import { contactsRepo } from '@shared/storage';
import { CONTACT_DETAIL_FIELDS, CONTACT_STAGES, type Contact, type ContactDetailField, type ContactStage } from '@shared/types';
import { useDebounced } from '../lib/hooks';

/** The one button that moves a contact to its usual next stage. */
const NEXT: Partial<Record<ContactStage, { stage: ContactStage; label: string }>> = {
  saved: { stage: 'requested', label: 'Request sent' },
  requested: { stage: 'connected', label: 'Accepted' },
  connected: { stage: 'messaged', label: 'Messaged' },
  messaged: { stage: 'replied', label: 'Replied' },
};

/** "5 Nov": stage dates only need the day. */
export function shortDate(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
}

/** id of the <datalist> of known companies that NetworkPage renders once. */
export const COMPANY_LIST_ID = 'jh-companies';

/** "23 Nov, 13:20": created / updated need the time too. */
export function dateTime(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

/** Labels and placeholders for the typed details, in display order. */
export const DETAIL_INPUTS: Record<ContactDetailField, { label: string; placeholder: string }> = {
  postUrl: { label: 'Post to discuss', placeholder: 'Post to discuss (paste the LinkedIn post link)' },
  topic: { label: 'To discuss', placeholder: 'To discuss (e.g. referral for SDE-2)' },
  hiringFor: { label: 'Hiring for', placeholder: 'Hiring for (roles, years)' },
  email: { label: 'Email', placeholder: 'Email' },
  phone: { label: 'Phone', placeholder: 'Phone' },
  location: { label: 'Location', placeholder: 'Location' },
};

/**
 * Save a change on top of the latest stored copy, so a debounced notes save
 * cannot undo a stage change made a moment earlier.
 */
export async function updateContact(id: string, change: (c: Contact) => Contact): Promise<void> {
  const latest = await contactsRepo.get(id);
  if (latest) await contactsRepo.put(change(latest));
}

export function ContactCard({ contact }: { contact: Contact }) {
  const [notes, setNotes] = useState(contact.notes ?? '');
  const [editing, setEditing] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const now = () => new Date().toISOString();

  const patch = (fields: Partial<Contact>) => void updateContact(contact.id, (c) => ({ ...c, ...fields, updatedAt: now() }));
  const saveNotes = useDebounced((value: string) => patch({ notes: value }), 500);
  const moveTo = (stage: ContactStage, force = false) => void updateContact(contact.id, (c) => setStage(c, stage, now(), { force }));
  const next = NEXT[contact.stage];
  const postUrl = contact.postUrl ?? contact.sources.find((s) => s.kind === 'post' && s.url)?.url;
  const reach = [contact.hiringFor && `hiring for ${contact.hiringFor}`, contact.location].filter(Boolean).join(' · ');

  const dates = [
    ['saved', contact.savedAt],
    ['request', contact.requestedAt],
    ['connected', contact.connectedAt],
    ['messaged', contact.messagedAt],
    ['replied', contact.repliedAt],
  ].filter(([, at]) => at) as [string, string][];

  return (
    <div className="card">
      <div className="title">
        <a href={contact.profileUrl} target="_blank" rel="noreferrer">
          {contact.name || contact.slug}
        </a>
        {contact.company && <span className="muted"> · {contact.company}</span>}
      </div>
      {contact.headline && <div className="muted small">{contact.headline}</div>}
      {!contact.company && <AddCompany onSave={(company) => patch({ company })} />}
      {(postUrl || contact.topic) && (
        <div className="small">
          {postUrl && /^https?:/i.test(postUrl) ? (
            <a href={postUrl} target="_blank" rel="noreferrer">
              post to discuss
            </a>
          ) : (
            postUrl
          )}
          {postUrl && contact.topic && ': '}
          {contact.topic}
        </div>
      )}
      {(contact.email || contact.phone || reach) && (
        <div className="small">
          {contact.email && <a href={`mailto:${contact.email}`}>{contact.email}</a>}
          {contact.email && contact.phone && ' · '}
          {contact.phone && <a href={`tel:${contact.phone.replace(/[^\d+]/g, '')}`}>{contact.phone}</a>}
          {(contact.email || contact.phone) && reach && ' · '}
          {reach && <span className="muted">{reach}</span>}
        </div>
      )}
      <div className="muted small">
        created {dateTime(contact.createdAt ?? contact.savedAt)} · updated {dateTime(contact.updatedAt)}
      </div>
      <div className="muted small">{dates.map(([label, at]) => `${label} ${shortDate(at)}`).join(' · ')}</div>

      <div className="row">
        <select value={contact.stage} onChange={(e) => moveTo(e.target.value as ContactStage, true)} style={{ width: 'auto' }} title="Set any stage by hand">
          {CONTACT_STAGES.map((s) => (
            <option key={s} value={s}>
              {s}
            </option>
          ))}
        </select>
        {next && <button onClick={() => moveTo(next.stage)}>{next.label}</button>}
        <label className="check small">
          <input type="checkbox" checked={contact.recruiter} onChange={(e) => patch({ recruiter: e.target.checked })} /> recruiter
        </label>
        <button className="link" onClick={() => setEditing((v) => !v)}>
          {editing ? 'done' : 'edit'}
        </button>
        {confirmDelete ? (
          <>
            <button className="danger" onClick={() => void contactsRepo.remove(contact.id)}>
              Really unsave
            </button>
            <button onClick={() => setConfirmDelete(false)}>Keep</button>
          </>
        ) : (
          <button className="danger" title="Remove this person from your contacts" onClick={() => setConfirmDelete(true)}>
            Unsave
          </button>
        )}
      </div>

      {editing && (
        <EditFields
          contact={contact}
          onSave={(fields) => {
            patch(fields);
            setEditing(false);
          }}
        />
      )}

      <textarea
        rows={1}
        placeholder="Notes (what you sent, what they said...)"
        value={notes}
        onChange={(e) => {
          setNotes(e.target.value);
          saveNotes(e.target.value);
        }}
      />
    </div>
  );
}

function EditFields({ contact, onSave }: { contact: Contact; onSave: (fields: Partial<Contact>) => void }) {
  const [name, setName] = useState(contact.name);
  const [company, setCompany] = useState(contact.company ?? '');
  const [headline, setHeadline] = useState(contact.headline ?? '');
  const [details, setDetails] = useState<Record<ContactDetailField, string>>(() => {
    const d = {} as Record<ContactDetailField, string>;
    for (const k of CONTACT_DETAIL_FIELDS) d[k] = contact[k] ?? '';
    return d;
  });
  const save = () => {
    const clean = contactDetails(details);
    // An emptied box clears the field (undefined is dropped when stored).
    const fields: Partial<Contact> = { name: name.trim() || contact.name, company: company.trim() || undefined, headline: headline.trim() || undefined };
    for (const k of CONTACT_DETAIL_FIELDS) fields[k] = clean[k];
    onSave(fields);
  };
  return (
    <div>
      <div className="row">
        <input className="grow" placeholder="Name" value={name} onChange={(e) => setName(e.target.value)} />
        <input className="grow" placeholder="Company" list={COMPANY_LIST_ID} value={company} onChange={(e) => setCompany(e.target.value)} />
      </div>
      <div className="row">
        <input className="grow" placeholder="Headline" value={headline} onChange={(e) => setHeadline(e.target.value)} />
      </div>
      <DetailInputs values={details} onChange={(k, v) => setDetails((d) => ({ ...d, [k]: v }))} fields={CONTACT_DETAIL_FIELDS} />
      <div className="row">
        <button onClick={save}>Save</button>
      </div>
    </div>
  );
}

/** Inline company box on a card that has none: suggestions from companies already used. */
function AddCompany({ onSave }: { onSave: (company: string) => void }) {
  const [company, setCompany] = useState('');
  const save = () => company.trim() && onSave(company.trim());
  return (
    <div className="row">
      <input
        className="grow"
        placeholder="Add company"
        list={COMPANY_LIST_ID}
        value={company}
        onChange={(e) => setCompany(e.target.value)}
        onKeyDown={(e) => e.key === 'Enter' && save()}
      />
      <button onClick={save} disabled={!company.trim()}>
        Add
      </button>
    </div>
  );
}

/** Text boxes for the given detail fields, two per row (one for links and topics). */
export function DetailInputs({
  values,
  onChange,
  fields,
}: {
  values: Record<ContactDetailField, string>;
  onChange: (key: ContactDetailField, value: string) => void;
  fields: readonly ContactDetailField[];
}) {
  const wide = fields.filter((k) => k === 'postUrl' || k === 'topic');
  const narrow = fields.filter((k) => k !== 'postUrl' && k !== 'topic');
  const box = (k: ContactDetailField) => (
    <input
      key={k}
      className="grow"
      type={k === 'email' ? 'email' : k === 'phone' ? 'tel' : k === 'postUrl' ? 'url' : 'text'}
      title={DETAIL_INPUTS[k].label}
      placeholder={DETAIL_INPUTS[k].placeholder}
      value={values[k]}
      onChange={(e) => onChange(k, e.target.value)}
    />
  );
  const pairs: ContactDetailField[][] = [];
  for (let i = 0; i < narrow.length; i += 2) pairs.push(narrow.slice(i, i + 2));
  return (
    <>
      {wide.map((k) => (
        <div key={k} className="row">
          {box(k)}
        </div>
      ))}
      {pairs.map((pair) => (
        <div key={pair.join()} className="row">
          {pair.map(box)}
        </div>
      ))}
    </>
  );
}
