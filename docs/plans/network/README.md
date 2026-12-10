# Plan: Network tab (recruiter connections, follow-ups, referrals)

Started 2026-11-22 by Claude Opus 5.5 (Claude Code), requested by Ayush. Built **part by part**: after each part the agent stops so Ayush can review and test in Chrome before the next one.

## Goal

Stop losing track of people on LinkedIn. Today profile and job links go into a Chrome bookmarks folder `check_later` and are never revisited. The Network tab replaces that folder:

1. Save a LinkedIn profile (profile id, name, headline, company) in one click.
2. Track recruiters from job posts you sent a connection request to, so you message them once they accept.
3. A daily review on `linkedin.com/mynetwork/invite-connect/connections/` finds who accepted and who is new, and lists who still needs a message.
4. Referral networking: match new connections (name, company) against saved job descriptions and show who could refer you.
5. A "check later" list for profile and job links, without duplicates, that the daily review brings back (the bookmarks folder replacement).
6. Stay lightweight: nothing runs while you are not looking.

## Decisions (agreed with Ayush on 2026-11-22)

| Question | Decision |
| --- | --- |
| Separate extension or part of this one? | A **Network** tab in this extension. Reuses the LinkedIn content script, the SQLite server and the side panel |
| Bookmarks / Save for Later | **No bookmarks integration and no import** of the old `check_later` folder. The extension's own check-later list replaces it (Part 5). No `bookmarks` permission |
| Which records count as "saved JDs" for referral matching | **Open.** Options explained to Ayush; decide before Part 4 |
| Pace | Part by part. Parts 1 and 2 ship together (same contacts store) |
| Order after Part 3 (2026-11-23) | Ayush asked to save a profile **with the post to discuss**, extra recruiter details, and job links that are not on LinkedIn (a Google Form to apply later), with created / updated / saved dates. Built part by part: **5A** contact details first, then **5B** check-later list for any link, then **5C** profile reader fix (needs a saved profile page sample). Part 4 (referrals) waits |
| Check-later scope (2026-11-23) | **Any http(s) link**, not only `linkedin.com/jobs/view/`: Google Forms, careers pages, ATS pages, LinkedIn jobs/posts/profiles. Own collection, own side-panel tab (it is not LinkedIn-only) |

## Lightweight rules (Part 6, applies to every part)

- No `chrome.alarms`, no timers in the service worker, no polling. The background only answers messages.
- No new content script and no new host permission: the existing LinkedIn content script (already injected on `www.linkedin.com`) gets new message handlers and stays idle until the panel asks.
- The Network tab reads the open page only when the active tab's URL changes to a LinkedIn profile or the connections page, and only while the panel is open.
- The "daily" review is a list you open, not a background job. It runs when you visit the connections page.
- Contacts live in the local SQLite server like all job data (browser storage mode was removed on 2026-11-22). Nothing is cached in the browser.

## Data model

New collection `contacts` (server `ALLOWED`, SQL view `contacts`). Type `Contact` in `src/shared/types.ts`:

| Field | Meaning |
| --- | --- |
| `id` | `li:<slug>`, the slug being the public profile id from `/in/<slug>/`, decoded and lower-cased. One person = one row however you reach them |
| `slug`, `profileUrl` | public id and canonical `https://www.linkedin.com/in/<slug>/` |
| `name`, `headline`, `company` | from the profile page or the post author; company falls back to a guess from the headline ("Talent Partner at Acme" -> Acme). Editable |
| `recruiter` | true when you tick it, or when the headline looks like a recruiter's (recruiter, talent, hiring, HR, sourcing, staffing) |
| `stage` | `saved` -> `requested` -> `connected` -> `messaged` -> `replied`. Automatic updates only move forward; you can set any stage by hand |
| `savedAt`, `requestedAt`, `connectedAt`, `messagedAt`, `repliedAt` | when each stage was reached |
| `sources[]` | where you found them: `{ kind: 'profile' \| 'post' \| 'connections', url?, postId?, at }`, newest 20, no repeats |
| `notes` | free text |
| `updatedAt` | last change |

Later parts add fields (referral matches) and record them here.

Part 5A adds (all optional, editable, stored on the contact):

| Field | Meaning |
| --- | --- |
| `createdAt` | when the row was first stored. Older rows have none; the panel falls back to `savedAt`. Merge keeps the earliest |
| `postUrl` | the post you want to discuss with them (any http(s) link; LinkedIn links lose their query string). **Request sent** on a Posts card fills it with that post when empty |
| `topic` | what to discuss ("referral for SDE-2", "asked about notice period") |
| `email`, `phone` | how to reach them outside LinkedIn (phone digits as typed) |
| `hiringFor` | roles they hire for ("Node.js backend, 2-5 yrs") |
| `location` | where they are / the role is |

Merge rule for these: a fresh non-empty value wins (you just typed it), else the stored one stays, so the connections review never wipes them. SQL view `contacts` gains `created`, `post_url`, `topic`, `email`, `phone`, `hiring_for`, `location` (it already has `saved_at`, `updated_at` and the row's `created_at`).

Part 5B: new collection `savedLinks` (server `ALLOWED`, SQL view `saved_links`), type `SavedLink` in `src/shared/types.ts`:

| Field | Meaning |
| --- | --- |
| `id` | `link:<hash>` of the clean URL, so the same link saved twice is one row |
| `url` | clean URL: `#hash` and tracking params (`utm_*`, `fbclid`, `gclid`, `trk`, `refId`, `trackingId`, Google Forms `usp`) dropped; LinkedIn job links become `https://www.linkedin.com/jobs/view/<id>/` |
| `title` | the tab title when saved from the open tab, else the host. Editable |
| `kind` | `form` (Google/Microsoft Forms, Typeform), `job` (LinkedIn jobs, ATS hosts, `/careers`, `/jobs`), `post`, `profile`, `other`. Guessed from the URL, editable |
| `company`, `role`, `note` | optional, typed by you |
| `applyBy` | optional deadline, `YYYY-MM-DD` |
| `status` | `todo` -> `applied` / `skipped` (any status can be set back by hand) |
| `contactId` | optional link to a contact (the recruiter who shared it) |
| `createdAt` | when you saved it (the "saved" date) |
| `updatedAt` | last change |
| `appliedAt`, `skippedAt` | first time each status was set |

## Parts

### Part 1 + 2: contacts store, save profile, track sent requests (done 2026-11-22, not yet tried in Chrome)

- `src/shared/contacts.ts` (pure, unit-tested): `profileSlug`, `contactIdOf`, `canonicalProfileUrl`, `companyFromHeadline`, `looksLikeRecruiter`, `mergeContact`, `setStage`, `contactFromPost`, `followUpQueue`.
- Profile page reader: `src/content/linkedin/profile.ts` (`readProfile(doc, url)`), selectors in `PROFILE` in `src/content/linkedin/selectors.ts`. New message `LINKEDIN_PROFILE_READ` (panel -> LinkedIn content). Best effort: the panel shows the result in editable fields before saving, and a wrong field can be fixed by hand. **No profile page sample exists yet**; if fields come out wrong, save one with Posts > Save page sample on a profile page and fix `PROFILE`.
- Panel: new **Network** tab (`src/sidepanel/pages/NetworkPage.tsx`, `components/ContactCard.tsx`):
  - On a profile page: "This profile" box with the read fields, **Save** and **Save + request sent**. If the person is stored, it shows their stage instead.
  - **Follow up** list: requested (oldest first, with "N days ago"), then connected but not messaged.
  - All contacts: stage filter with counts, recruiters only, text search, stage buttons, notes, delete.
- Posts tab: each post card with an author profile link gets **Request sent**, which stores the author as a `requested` contact with the post as the source.
- The panel follows the user: a LinkedIn profile opens the Network tab, a search opens Posts.
- Server: `contacts` in `ALLOWED`, `contacts` view.

### Part 3: daily accepted-connections review (done 2026-11-22, not yet tried in Chrome)

On `linkedin.com/mynetwork/invite-connect/connections/` the panel reads the visible connections (name, slug, headline, "Connected on" date; a saved snippet of the page is in `server/data/manual/`, git-ignored, read from disk only). The background merges them: `requested` contacts become `connected`, unknown people are stored as new `connected` contacts. The Network tab shows "accepted since your last review" and "new connections" with a **Messaged** button each. It reads only the cards already on screen and never scrolls (see the changelog).

### Part 4: referral matching (after the JD decision)

Compare each connection's company (and current-company fields) against the companies in the chosen JD source, normalising names ("Acme Technologies Pvt Ltd" = "Acme"). Show "N connections at companies you have JDs for" with the JD next to each person and a referral stage. Pure matching code, unit-tested.

### Part 5: check later (split into 5A, 5B, 5C on 2026-11-23)

Original idea: **Check later** on a profile (and a **Save job** link for `linkedin.com/jobs/view/<id>` pages) adds the URL to a list, deduplicated by canonical URL. The daily review shows the oldest unchecked items first; **Done** clears one. Widened on 2026-11-23 (see Decisions):

#### Part 5A: contact details, post to discuss, dates (done 2026-11-23, not yet tried in Chrome)

- `Contact` gains the fields in the Data model table (`createdAt`, `postUrl`, `topic`, `email`, `phone`, `hiringFor`, `location`). `cleanLink(url)` in new `src/shared/utils/url.ts` (shared with 5B, tested in `tests/url.test.ts`); in `src/shared/contacts.ts`: detail fields in `newContact`/`mergeContact`, `contactFromPost` sets `postUrl`.
- "This profile" form: **Post to discuss** (paste the post link) and **To discuss** boxes always; **Hiring for**, **Email**, **Phone**, **Location** under the recruiter tick (shown when ticked).
- Contact card: post link + topic line, email (mailto) / phone / hiring for / location line, and a dates line **created · saved · updated** with day and time, then the stage dates. **edit** covers every field. Search also looks in topic, hiring for, email, location.
- SQL view columns as in the Data model. No new messages, permissions, content scripts or timers.
- Tests in `tests/contacts.test.ts`.

#### Part 5A.1: company box, same-company shortcuts, small fixes (done 2026-11-23, not yet tried in Chrome)

Asked by Ayush after the first real use (9 contacts saved, all without company or headline because the reader still misses them; the same Glassdoor link pasted on two Stellaspire recruiters):

- **Company box with suggestions**: the company input (This profile, card edit) suggests companies already used (`<datalist>`, most recent first, one entry per company). A card without a company gets an inline **Add company** box. A **last: <company>** chip fills the company you saved most recently, for saving several people at one company in a row.
- **Same company, no re-pasting**: when the typed company matches saved contacts, the form shows "<Company>: N saved (names and stages)" and the company's links (post-to-discuss links of those people, newest first) with **use** to fill **Post to discuss** in one click. Matching uses `companyKey` (lower case, punctuation and suffixes like Pvt Ltd / Private Limited / Inc / LLC dropped).
- **All contacts** gets a company filter (with counts, and "no company").
- **Saved banner**: on a stored profile "This profile" starts with "Saved <day, time> · <stage>". **Delete** on contact cards is renamed **Unsave** (two-step, same as before).
- **Fix**: setting an earlier stage in the stage menu clears the dates of the later stages (Ayushi showed "connected" with a leftover "messaged Nov 23", so she would never come back to the follow-up list correctly).
- **cleanLink**: Glassdoor job links keep only `jl`, Indeed only `jk` (the rest is tracking; the saved Glassdoor link was 600 characters).
- Pure helpers in `contacts.ts`: `companyKey`, `knownCompanies`, `companyPeers`. Tests in `contacts.test.ts` / `url.test.ts`. No new collection, message, permission or timer.

Part 5B builds on this: links saved on the **Later** tab carry a company (same suggestions), and a profile at that company lists them too, so one job link serves every recruiter there.

#### Part 5B: check-later list for any link

- New **Later** tab in the side panel (works on any page): **Save this tab** (URL + title of the open tab) and a paste box for a link, with optional company, role, note, apply-by date. Saving an existing link updates it instead of adding a second row and says "already saved on <date>".
- List: status chips with counts (todo / applied / skipped / all), kind filter, text search, oldest todo first with apply-by dates near or past shown in red; each row: open link, kind, company/role, note, created / updated dates, **Applied**, **Skip**, status menu, edit, delete; JSON/CSV export.
- Contact card gets **Save post for later** when it has a `postUrl` (links the item to the contact).
- Pure helpers `src/shared/savedLinks.ts` (`linkKind`, `savedLinkId`, `newSavedLink`, `mergeSavedLink`, `setLinkStatus`, `laterQueue`) with `tests/savedLinks.test.ts`. Server: `savedLinks` in `ALLOWED`, `saved_links` view. No new permission: the panel already reads the active tab's URL and title (`tabs`).

#### Part 5C: profile reader fix

The first live profile (2026-11-23) read the name but not the headline, company or "Pending". Needs a saved profile page (**Posts > Save page sample** on a profile); then fix `PROFILE` in `src/content/linkedin/selectors.ts` and add a test from the sample's structure.

### Part 6: lightweight check

Verify the rules above in the final code (no alarms, no polling, no new content scripts or permissions) and record it in the README.

## Changelog

| Date | Change | By |
| --- | --- | --- |
| 2026-11-22 | Plan written. Decisions: Network tab in this extension, no bookmarks integration, part by part. JD source still open | Claude Opus 5.5 (Claude Code) |
| 2026-11-22 | Parts 1-2 built as planned: `contacts` collection + view, `src/shared/contacts.ts`, `profile.ts` + `PROFILE` selectors + `LINKEDIN_PROFILE_READ`, Network tab, **Request sent** on Posts cards, auto-switch to Network on profile/My Network pages. Deviation: a separate "edit" toggle on each card instead of always-visible inputs, to keep cards short. 134 tests, build passes. Next: Part 3 after Ayush tests in Chrome (`docs/LIVE_TEST.md` 2d) | Claude Opus 5.5 (Claude Code) |
| 2026-11-22 | Part 3 built. Deviations from the plan: **no scrolling at all** (not even on request), because LinkedIn paused search on the account after an automated Extract earlier today; the review reads only the loaded cards and the user scrolls by hand. New connections are stored only from a cutoff (first review: 14 days back; later: the day before the newest stored connection), derived from the contacts so no extra state is kept, so the ~360+ old connections never flood the list. Follow up split into accepted / new connections / waiting, and `dismissedAt` added for new connections you won't message. Reader checked against the saved connections page: 360/360 people with name, headline and date. 145 tests | Claude Opus 5.5 (Claude Code) |
| 2026-11-23 | First live look at a profile (screenshot): name read, headline/company/"Pending" missed. Ayush asked for the post to discuss, recruiter details, created/updated/saved dates, and a later list for any job link (Google Forms). Part 5 split into 5A (contact details), 5B (check-later list for any link, new **Later** tab, `savedLinks` collection), 5C (profile reader fix). Part by part, 5A first | Claude Opus 5.5 (Claude Code) |
| 2026-11-23 | Part 5A built as planned. Detail boxes are shared by the "This profile" form and the card's **edit** (`DetailInputs` in `ContactCard.tsx`); saving an edit closes it. The card always shows created/updated with time (legacy rows: created = savedAt). 151 tests, build passes. Next: 5B after Ayush tries 5A in Chrome (`docs/LIVE_TEST.md` 2d step 9) | Claude Opus 5.5 (Claude Code) |
| 2026-11-23 | First real use: 9 contacts, all missing company/headline (reader, 5C), one Glassdoor link pasted on two Stellaspire recruiters, a stale "messaged" date after moving a stage back. Ayush asked for a company box with suggestions and an easy way to connect with several people at one company without re-pasting links. Added Part 5A.1 (company suggestions, same-company links, company filter, saved banner, Unsave, stage-back fix, Glassdoor/Indeed cleaning); 5B links get a company | Claude Opus 5.5 (Claude Code) |
| 2026-11-23 | Part 5A.1 built as planned. The same-company box shows at most 6 names; links are the peers' `postUrl`s (5B adds the company's saved links). Existing rows are not rewritten: old long Glassdoor links stay until edited, and a stale later-stage date clears on the next stage-menu change. 156 tests, build passes | Claude Opus 5.5 (Claude Code) |
