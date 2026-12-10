import { describe, expect, it } from 'vitest';
import {
  canonicalProfileUrl,
  companyFromHeadline,
  companyKey,
  companyPeers,
  contactDetails,
  contactFromPost,
  FIRST_REVIEW_DAYS,
  followUpQueue,
  knownCompanies,
  looksLikeRecruiter,
  mergeConnections,
  mergeContact,
  newContact,
  profileSlug,
  reviewCutoff,
  setStage,
} from '../src/shared/contacts';
import { parseConnectedOn, readConnections, type ConnectionRow } from '../src/content/linkedin/connections';
import { readProfile } from '../src/content/linkedin/profile';
import type { Contact, ExtractedPost } from '../src/shared/types';

// Fake people only (README rule 3).
const T0 = '2026-11-20T10:00:00.000Z';
const T1 = '2026-11-21T10:00:00.000Z';
const T2 = '2026-11-22T10:00:00.000Z';

const jane = (over: Partial<Contact> = {}): Contact => ({
  ...newContact({ slug: 'jane-doe-12ab', name: 'Jane Doe', headline: 'Talent Partner at Acme' }, { kind: 'profile' }, T0),
  ...over,
});

describe('profileSlug', () => {
  it('reads the public id from absolute and relative profile URLs', () => {
    expect(profileSlug('https://www.linkedin.com/in/Jane-Doe-12ab/?miniProfileUrn=x')).toBe('jane-doe-12ab');
    expect(profileSlug('/in/jane-doe-12ab')).toBe('jane-doe-12ab');
    expect(profileSlug('https://www.linkedin.com/in/j%C3%B6rg-m/')).toBe('jörg-m');
  });
  it('keeps the case of internal ACoA ids and rejects non-profiles', () => {
    expect(profileSlug('https://www.linkedin.com/in/ACoAABcdEfGh123/')).toBe('ACoAABcdEfGh123');
    expect(profileSlug('https://www.linkedin.com/company/acme/')).toBeNull();
    expect(profileSlug('https://www.linkedin.com/feed/update/urn:li:activity:1/')).toBeNull();
    expect(profileSlug(undefined)).toBeNull();
  });
  it('builds the canonical URL back', () => {
    expect(canonicalProfileUrl('jane-doe-12ab')).toBe('https://www.linkedin.com/in/jane-doe-12ab/');
  });
});

describe('companyFromHeadline', () => {
  it.each([
    ['Talent Partner at Acme Corp | Ex-Globex', 'Acme Corp'],
    ['Senior Recruiter at Initech - Hiring Node.js devs', 'Initech'],
    ['Hiring @Umbrella', 'Umbrella'],
    ['TA Specialist at Acme Technologies Pvt. Ltd.', 'Acme Technologies Pvt. Ltd.'],
    ['Engineer at Hooli.', 'Hooli'],
    ['Full Stack Developer', undefined],
    [undefined, undefined],
  ])('%s -> %s', (headline, company) => {
    expect(companyFromHeadline(headline)).toBe(company);
  });
});

describe('looksLikeRecruiter', () => {
  it('flags recruiting and HR headlines only', () => {
    expect(looksLikeRecruiter('Technical Recruiter at Acme')).toBe(true);
    expect(looksLikeRecruiter('HR Manager')).toBe(true);
    expect(looksLikeRecruiter('Talent Acquisition | Hiring for SDE')).toBe(true);
    expect(looksLikeRecruiter('Chrome extension developer')).toBe(false);
    expect(looksLikeRecruiter(undefined)).toBe(false);
  });
});

describe('contacts', () => {
  it('newContact fills company and recruiter from the headline', () => {
    const c = jane();
    expect(c).toMatchObject({ id: 'li:jane-doe-12ab', company: 'Acme', recruiter: true, stage: 'saved', savedAt: T0 });
    expect(c.sources).toEqual([{ kind: 'profile', at: T0 }]);
  });

  it('contactFromPost uses the author, and skips company pages', () => {
    const post = {
      id: 'activity:1',
      url: 'https://www.linkedin.com/feed/update/urn:li:activity:1/',
      author: { name: 'Jane Doe', headline: 'Recruiter at Acme', profileUrl: 'https://www.linkedin.com/in/jane-doe-12ab/' },
    } as ExtractedPost;
    expect(contactFromPost(post, T0)).toMatchObject({ id: 'li:jane-doe-12ab', company: 'Acme', sources: [{ kind: 'post', postId: 'activity:1', url: post.url, at: T0 }] });
    expect(contactFromPost({ ...post, author: { name: 'Acme', profileUrl: 'https://www.linkedin.com/company/acme/' } }, T0)).toBeNull();
  });

  it('setStage moves forward and stamps once; backwards only with force', () => {
    const requested = setStage(jane(), 'requested', T1);
    expect(requested).toMatchObject({ stage: 'requested', requestedAt: T1 });
    const messaged = setStage(setStage(requested, 'connected', T2), 'messaged', T2);
    expect(setStage(messaged, 'requested', T2)).toBe(messaged); // automatic updates never go back
    expect(setStage(messaged, 'requested', T2, { force: true })).toMatchObject({ stage: 'requested', requestedAt: T1 });
  });

  it('setStage back by hand clears the dates of later stages', () => {
    const messaged = setStage(setStage(setStage(jane(), 'requested', T0), 'connected', T1), 'messaged', T2);
    const back = setStage(messaged, 'connected', T2, { force: true });
    expect(back).toMatchObject({ stage: 'connected', requestedAt: T0, connectedAt: T1 });
    expect('messagedAt' in back).toBe(false);
    expect(followUpQueue([back], T2).accepted).toHaveLength(1);
  });

  it('mergeContact keeps stage, earliest times, notes and recruiter; takes fresh fields; unions sources', () => {
    const stored = setStage(jane({ notes: 'met at meetup', recruiter: true }), 'connected', T1);
    const fresh = newContact(
      { slug: 'jane-doe-12ab', name: 'Jane D.', headline: 'Head of Talent at Globex', recruiter: false },
      { kind: 'post', postId: 'activity:9' },
      T2,
    );
    const merged = mergeContact(stored, setStage(fresh, 'requested', T2));
    expect(merged).toMatchObject({
      name: 'Jane D.',
      company: 'Globex',
      recruiter: true,
      stage: 'connected',
      savedAt: T0,
      requestedAt: T2,
      connectedAt: T1,
      notes: 'met at meetup',
    });
    expect(merged.sources.map((s) => s.kind)).toEqual(['post', 'profile']);
    expect(mergeContact(merged, merged).sources).toHaveLength(2);
  });

  it('newContact stores typed details trimmed, cleans the post link, and stamps createdAt', () => {
    const c = newContact(
      {
        slug: 'jane-doe-12ab',
        name: 'Jane Doe',
        postUrl: ' https://www.linkedin.com/feed/update/urn:li:activity:7/?utm_source=share&trk=x ',
        topic: ' referral for SDE-2 ',
        email: 'jane@example.com',
        phone: '',
        hiringFor: 'Node.js, 2-5 yrs',
      },
      { kind: 'profile' },
      T0,
    );
    expect(c).toMatchObject({
      createdAt: T0,
      postUrl: 'https://www.linkedin.com/feed/update/urn:li:activity:7/',
      topic: 'referral for SDE-2',
      email: 'jane@example.com',
      hiringFor: 'Node.js, 2-5 yrs',
    });
    expect('phone' in c).toBe(false);
    expect(contactDetails({ postUrl: 'not a link', location: '  ' })).toEqual({ postUrl: 'not a link' });
  });

  it('contactFromPost remembers the post to discuss', () => {
    const post = { id: 'activity:1', url: 'https://www.linkedin.com/feed/update/urn:li:activity:1/', author: { name: 'Jane', profileUrl: 'https://www.linkedin.com/in/jane-doe-12ab/' } } as ExtractedPost;
    expect(contactFromPost(post, T0)?.postUrl).toBe(post.url);
  });

  it('mergeContact: fresh typed details win, stored ones survive an update without them, createdAt stays the earliest', () => {
    const legacy = jane({ email: 'old@example.com', topic: 'old topic', createdAt: undefined });
    const fresh = newContact({ slug: 'jane-doe-12ab', name: 'Jane Doe', topic: 'new topic' }, { kind: 'connections' }, T2);
    const merged = mergeContact(legacy, fresh);
    expect(merged).toMatchObject({ email: 'old@example.com', topic: 'new topic', createdAt: T0 });
    expect(mergeContact(jane({ createdAt: T1 }), { ...fresh, createdAt: T0 }).createdAt).toBe(T0);
  });

  it('companyKey groups spellings of one company', () => {
    expect(companyKey('Acme Pvt. Ltd.')).toBe('acme');
    expect(companyKey('ACME private limited')).toBe('acme');
    expect(companyKey(' Stella-Spire Inc ')).toBe('stella spire');
    expect(companyKey(undefined)).toBe('');
  });

  it('knownCompanies: one per company, latest spelling, most recently used first', () => {
    const list = knownCompanies([
      jane({ id: 'li:a', company: 'Acme Pvt Ltd', updatedAt: T0 }),
      jane({ id: 'li:b', company: 'Globex', updatedAt: T1 }),
      jane({ id: 'li:c', company: 'ACME', updatedAt: T2 }),
      jane({ id: 'li:d', company: undefined }),
    ]);
    expect(list.map((c) => [c.name, c.people])).toEqual([
      ['ACME', 2],
      ['Globex', 1],
    ]);
  });

  it('companyPeers lists other people at the company and their links, without repeats', () => {
    const link = 'https://www.glassdoor.co.in/job-listing/x.htm?jl=1';
    const peers = companyPeers(
      [
        jane({ id: 'li:a', name: 'A', company: 'Stellaspire', postUrl: link, updatedAt: T0 }),
        jane({ id: 'li:b', name: 'B', company: 'stellaspire pvt ltd', postUrl: link, updatedAt: T1 }),
        jane({ id: 'li:me', name: 'Me', company: 'Stellaspire' }),
        jane({ id: 'li:c', name: 'C', company: 'Globex', postUrl: 'https://globex.com/jobs/1' }),
      ],
      'Stellaspire',
      'li:me',
    );
    expect(peers.people.map((p) => p.name)).toEqual(['B', 'A']);
    expect(peers.links).toEqual([link]);
    expect(companyPeers([], '  ').people).toEqual([]);
  });

  it('followUpQueue splits accepted requests, new connections and waiting requests, oldest first', () => {
    const a = setStage(jane({ id: 'li:a', name: 'A' }), 'requested', T1);
    const b = setStage(jane({ id: 'li:b', name: 'B' }), 'requested', T0);
    const c = setStage(setStage(jane({ id: 'li:c', name: 'C' }), 'requested', T0), 'connected', T1);
    const d = setStage(setStage(jane({ id: 'li:d', name: 'D' }), 'connected', T0), 'messaged', T1);
    const n = setStage(jane({ id: 'li:n', name: 'N' }), 'connected', T0);
    const gone = { ...setStage(jane({ id: 'li:x', name: 'X' }), 'connected', T0), dismissedAt: T1 };
    const q = followUpQueue([a, b, c, d, n, gone, jane({ id: 'li:e' })], T2);
    expect(q.waiting.map((f) => [f.contact.name, f.days])).toEqual([
      ['B', 2],
      ['A', 1],
    ]);
    expect(q.accepted.map((f) => [f.contact.name, f.days])).toEqual([['C', 1]]);
    expect(q.newConnections.map((f) => [f.contact.name, f.days])).toEqual([['N', 2]]);
  });
});

describe('connections page', () => {
  // Same shape as the live page saved on 2026-11-16 (class-less, componentkey hooks), fake people.
  const card = (n: number, slug: string, name: string, headline: string, date: string) => `
    <div componentkey="ConnectionCard_${n}-${slug}">
      <a href="https://www.linkedin.com/in/${slug}/" componentkey="ConnectionCardProfileImage_${n}-${slug}"><figure><img alt="${name}" src="x.jpg"></figure></a>
      <div><div>
        <a href="https://www.linkedin.com/in/${slug}/" componentkey="abc-${n}"><div><p>${name}</p><div><p><span>${headline}</span></p></div></div></a>
        <p>${date}</p>
      </div></div>
      <div><a href="https://www.linkedin.com/messaging/compose/?recipient=${slug}" aria-label="Send a message to ${name}"><span><span>Message</span></span></a><button aria-label="More actions for ${name}"></button></div>
    </div>`;
  const page = (html: string) => {
    const doc = document.implementation.createHTMLDocument('My Network');
    doc.body.innerHTML = `<main><div data-testid="lazy-column">${html}</div></main>`;
    return doc;
  };

  it('parses "Connected on" dates', () => {
    expect(parseConnectedOn('November 16, 2026')).toBe('2026-11-16');
    expect(parseConnectedOn('Sep 3, 2025')).toBe('2025-09-03');
    expect(parseConnectedOn('3 September 2025')).toBe('2025-09-03');
    expect(parseConnectedOn('yesterday')).toBeUndefined();
  });

  it('reads name, headline, slug and date from each card, once per person', () => {
    const doc = page(
      card(0, 'jane-doe-12ab', 'Jane Doe', 'Talent Partner at Acme | Hiring', 'Connected on November 21, 2026') +
        card(1, 'raj-k', 'Raj K', 'SDE at Initech', 'Connected on November 2, 2026') +
        card(2, 'jane-doe-12ab', 'Jane Doe', 'dup', 'Connected on November 21, 2026'),
    );
    expect(readConnections(doc)).toEqual([
      { slug: 'jane-doe-12ab', name: 'Jane Doe', headline: 'Talent Partner at Acme | Hiring', connectedOn: '2026-11-21' },
      { slug: 'raj-k', name: 'Raj K', headline: 'SDE at Initech', connectedOn: '2026-11-02' },
    ]);
  });

  it('a card without a date still gives the person, without connectedOn', () => {
    expect(readConnections(page(card(0, 'raj-k', 'Raj K', 'SDE', 'Recently added')))).toEqual([{ slug: 'raj-k', name: 'Raj K', headline: 'SDE' }]);
  });

  it(`first review stores new connections from the last ${FIRST_REVIEW_DAYS} days only; later reviews start the day before the newest stored one`, () => {
    expect(reviewCutoff([], '2026-11-22')).toBe('2026-11-08');
    const stored = { ...setStage(jane(), 'connected', '2026-11-20T12:00:00.000Z'), sources: [{ kind: 'connections' as const, at: T2 }] };
    expect(reviewCutoff([stored], '2026-11-30')).toBe('2026-11-19');
  });

  it('mergeConnections: tracked people accept with LinkedIn date, new ones are added, old and undated are counted only', () => {
    const now = '2026-11-22T09:00:00.000Z';
    const requested = setStage(jane(), 'requested', T0);
    const messaged = setStage(setStage(jane({ id: 'li:sam', slug: 'sam', name: 'Sam' }), 'connected', T0), 'messaged', T1);
    const rows: ConnectionRow[] = [
      { slug: 'jane-doe-12ab', name: 'Jane Doe', headline: 'Talent Partner at Acme', connectedOn: '2026-11-21' },
      { slug: 'new-person', name: 'New Person', headline: 'Engineer at Hooli', connectedOn: '2026-11-20' },
      { slug: 'sam', name: 'Sam', connectedOn: '2026-11-19' },
      { slug: 'old-friend', name: 'Old Friend', connectedOn: '2024-01-05' },
      { slug: 'no-date', name: 'No Date' },
    ];
    const review = mergeConnections([requested, messaged], rows, now, 'https://www.linkedin.com/mynetwork/invite-connect/connections/');
    expect(review.accepted.map((c) => [c.id, c.stage, c.connectedAt, c.requestedAt])).toEqual([['li:jane-doe-12ab', 'connected', '2026-11-21T12:00:00.000Z', T0]]);
    expect(review.accepted[0]!.sources[0]).toMatchObject({ kind: 'connections', at: now });
    expect(review.added.map((c) => [c.id, c.stage, c.connectedAt, c.company, c.savedAt])).toEqual([['li:new-person', 'connected', '2026-11-20T12:00:00.000Z', 'Hooli', now]]);
    expect(review).toMatchObject({ known: 1, older: 1, undated: 1, cutoff: '2026-11-08' });
    expect(review.changed.map((c) => c.id)).toEqual(['li:jane-doe-12ab', 'li:new-person']);

    // Reading the same page again right after writes nothing.
    const again = mergeConnections([...review.changed, messaged], rows, now, 'x');
    expect(again.changed).toEqual([]);
    expect(again).toMatchObject({ accepted: [], added: [], known: 3, older: 1, undated: 1 });
  });
});

describe('readProfile', () => {
  const page = (html: string, title = 'Jane Doe | LinkedIn') => {
    const doc = document.implementation.createHTMLDocument(title);
    doc.body.innerHTML = html;
    return doc;
  };
  const url = 'https://www.linkedin.com/in/jane-doe-12ab/';

  it('reads the classic top card', () => {
    const doc = page(`
      <main><section>
        <div><h1>Jane Doe</h1><span>(She/Her)</span></div>
        <span>· 2nd</span>
        <div class="text-body-medium break-words">Talent Partner at Acme | Hiring engineers</div>
        <button aria-label="Current company: Acme Corp. Click to skip to experience card">Acme Corp</button>
        <button aria-label="Pending, click to withdraw invitation sent to Jane Doe">Pending</button>
        <button>More</button>
      </section></main>`);
    expect(readProfile(doc, url)).toEqual({
      slug: 'jane-doe-12ab',
      name: 'Jane Doe',
      headline: 'Talent Partner at Acme | Hiring engineers',
      company: 'Acme Corp',
      degree: '2nd',
      pending: true,
    });
  });

  it('falls back to class-free markup: headline is the first text after the name', () => {
    const doc = page(`
      <main><section>
        <div><h1>Jane Doe</h1></div>
        <div><span>· 1st</span></div>
        <div><span>Recruiter at Initech</span></div>
        <div><span>Bengaluru, Karnataka</span></div>
        <button>Message</button><button>More</button>
      </section></main>`);
    expect(readProfile(doc, url)).toMatchObject({ name: 'Jane Doe', headline: 'Recruiter at Initech', degree: '1st', pending: false, company: undefined });
  });

  it('uses the page title when there is no h1, and ignores non-profile URLs', () => {
    expect(readProfile(page('<main><p>loading</p></main>', '(3) Jane Doe | LinkedIn'), url)).toMatchObject({ name: 'Jane Doe', headline: undefined });
    expect(readProfile(page('<main><h1>Acme</h1></main>'), 'https://www.linkedin.com/company/acme/')).toBeNull();
  });
});
