import { describe, expect, it } from 'vitest';
import { missingOnServer, planPosts, planSearches } from '../src/shared/moveToServer';
import type { ExtractedPost, SearchPage } from '../src/shared/types';

const post = (over: Partial<ExtractedPost> = {}): ExtractedPost => ({
  id: 'p1',
  url: 'https://www.linkedin.com/feed/update/urn:li:activity:1/',
  author: { name: 'A' },
  text: 'hiring react',
  emails: [],
  links: [],
  capturedAt: '2026-11-17T10:00:00.000Z',
  lastSeenAt: '2026-11-17T10:00:00.000Z',
  searchIds: ['search:a'],
  matchedKeywords: [],
  excludedBy: [],
  status: 'new',
  ...over,
});

const search = (id: string, firstSeenAt: string, lastSeenAt: string): SearchPage => ({ id, url: `https://x/${id}`, firstSeenAt, lastSeenAt });

describe('move browser data to the server', () => {
  it('adds only rows the server does not have', () => {
    const server = [{ id: 'a' }, { id: 'b' }];
    const browser = [{ id: 'b' }, { id: 'c' }];
    expect(missingOnServer(server, browser)).toEqual([{ id: 'c' }]);
  });

  it('adds new searches and widens the seen times of known ones', () => {
    const server = [search('s1', '2026-11-13T00:00:00Z', '2026-11-13T00:00:00Z'), search('s2', '2026-11-13T00:00:00Z', '2026-11-17T00:00:00Z')];
    const browser = [
      search('s1', '2026-11-12T00:00:00Z', '2026-11-22T00:00:00Z'),
      search('s2', '2026-11-14T00:00:00Z', '2026-11-15T00:00:00Z'),
      search('s3', '2026-11-22T00:00:00Z', '2026-11-22T00:00:00Z'),
    ];
    const out = planSearches(server, browser);
    expect(out.map((s) => s.id)).toEqual(['s1', 's3']);
    expect(out[0]).toMatchObject({ firstSeenAt: '2026-11-12T00:00:00Z', lastSeenAt: '2026-11-22T00:00:00Z' });
  });

  it('adds new posts and leaves posts that are identical on both sides alone', () => {
    const { added, updated } = planPosts([post()], [post(), post({ id: 'p2' })]);
    expect(added.map((p) => p.id)).toEqual(['p2']);
    expect(updated).toEqual([]);
  });

  it('merges a post both stores have without losing the server status, notes or search ids', () => {
    const server = post({ status: 'contacted', notes: 'emailed them', searchIds: ['search:a'] });
    const browser = post({
      status: 'ignored',
      notes: 'other',
      searchIds: ['search:b'],
      emails: ['hr@example.com'],
      capturedAt: '2026-11-22T10:00:00.000Z',
      lastSeenAt: '2026-11-22T10:00:00.000Z',
    });
    const { updated } = planPosts([server], [browser]);
    expect(updated).toHaveLength(1);
    expect(updated[0]).toMatchObject({
      status: 'contacted',
      notes: 'emailed them',
      searchIds: ['search:a', 'search:b'],
      emails: ['hr@example.com'],
      capturedAt: '2026-11-17T10:00:00.000Z',
      lastSeenAt: '2026-11-22T10:00:00.000Z',
    });
  });

  it('takes the browser status and notes where the server still has the defaults', () => {
    const { updated } = planPosts([post()], [post({ status: 'contacted', notes: 'called' })]);
    expect(updated[0]).toMatchObject({ status: 'contacted', notes: 'called' });
  });

  it('never moves lastSeenAt back to an older browser sighting', () => {
    const server = post({ lastSeenAt: '2026-11-20T00:00:00.000Z' });
    const browser = post({ lastSeenAt: '2026-11-18T00:00:00.000Z', emails: ['a@b.co'] });
    expect(planPosts([server], [browser]).updated[0]?.lastSeenAt).toBe('2026-11-20T00:00:00.000Z');
  });
});
