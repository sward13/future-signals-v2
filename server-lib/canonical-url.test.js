import { test } from 'node:test';
import assert from 'node:assert/strict';

import { canonicalUrl, firstPerCanonicalUrl, lookupUrls, newItemsOnly, newestPerCanonicalUrl, uniqueByCanonicalUrl } from './canonical-url.js';

// Real prod links (2026-12): the same PubMed paper, fetched on consecutive days.
// Only the tracking params differ (ff= is the fetch timestamp), so the scanner's
// exact-URL dedup treated each day's copy as a new article — 531 papers were
// ingested 2,828 times.
const PUBMED_DAY_1 = 'https://pubmed.ncbi.nlm.nih.gov/42909227/?utm_source=Other&utm_medium=rss&utm_campaign=None&utm_content=14uXQruajoLb7ViR2Tx9KcJh4YoMldy5CYo2Z0iWq1vzYURQzC&fc=None&ff=20261124210004&v=2.20.1.post6+d419cc9';
const PUBMED_DAY_2 = 'https://pubmed.ncbi.nlm.nih.gov/42909227/?utm_source=Other&utm_medium=rss&utm_campaign=None&utm_content=14uXQruajoLb7ViR2Tx9KcJh4YoMldy5CYo2Z0iWq1vzYURQzC&fc=None&ff=20261125210004&v=2.20.1.post6+d419cc9';
const PUBMED_OTHER_FEED = 'https://pubmed.ncbi.nlm.nih.gov/42909227/?utm_source=Other&utm_medium=rss&utm_campaign=None&utm_content=1Ne_Qaa-aKBUTXYzYUdfTO6Nz__aiiuZcGmNd8j-GEwzVMXgYK&fc=None&ff=20260830220004&v=2.20.1';

test('the same PubMed paper fetched on different days has one canonical URL', () => {
  assert.equal(canonicalUrl(PUBMED_DAY_1), 'https://pubmed.ncbi.nlm.nih.gov/42909227/');
  assert.equal(canonicalUrl(PUBMED_DAY_2), canonicalUrl(PUBMED_DAY_1));
  assert.equal(canonicalUrl(PUBMED_OTHER_FEED), canonicalUrl(PUBMED_DAY_1));
});

test('different PubMed papers stay different', () => {
  const other = PUBMED_DAY_1.replace('42909227', '42666971');
  assert.notEqual(canonicalUrl(other), canonicalUrl(PUBMED_DAY_1));
});

test('generic tracking params are removed on any site', () => {
  assert.equal(
    canonicalUrl('https://www.statnews.com/2026/04/02/biotech-news/?utm_campaign=rss'),
    'https://www.statnews.com/2026/04/02/biotech-news/',
  );
  assert.equal(
    canonicalUrl('https://example.com/a?id=7&fbclid=abc&gclid=x&mc_cid=1&mc_eid=2'),
    'https://example.com/a?id=7',
  );
});

test('params that identify content are kept', () => {
  assert.equal(canonicalUrl('https://www.youtube.com/watch?v=kVblTamUhp4'), 'https://www.youtube.com/watch?v=kVblTamUhp4');
  // "v" is only tracking on PubMed — elsewhere it can be the content id.
  assert.notEqual(canonicalUrl('https://www.youtube.com/watch?v=a'), canonicalUrl('https://www.youtube.com/watch?v=b'));
});

test('URLs with nothing to strip are returned byte-for-byte unchanged', () => {
  // Re-serializing could re-encode kept params and make every existing
  // candidate look new, so untouched URLs must not be rebuilt.
  for (const url of [
    'https://www.thelancet.com/journals/lancet/article/PIIS0140-6736(26)00649-5/fulltext?rss=yes',
    'https://www.nejm.org/doi/full/10.1056/NEJMra2500106?af=R&rss=currentIssue',
    'https://example.com/search?q=a+b%20c&page=2#section',
    'https://example.com/plain',
    'https://example.com/a?',
    'https://example.com/a?id=1&',
    'https://example.com/a?&id=1',
  ]) assert.equal(canonicalUrl(url), url);
});

test('kept params keep their original encoding and order', () => {
  assert.equal(
    canonicalUrl('https://example.com/p?q=a+b%2Fc&utm_source=x&page=2#top'),
    'https://example.com/p?q=a+b%2Fc&page=2#top',
  );
});

test('tracking param names match case-insensitively', () => {
  assert.equal(canonicalUrl('https://example.com/a?UTM_Source=x&id=1'), 'https://example.com/a?id=1');
});

test('surrounding whitespace is trimmed; unparseable or empty input is returned as-is', () => {
  assert.equal(canonicalUrl('  https://example.com/a?utm_source=x \n'), 'https://example.com/a');
  assert.equal(canonicalUrl('not a url'), 'not a url');
  assert.equal(canonicalUrl(''), '');
  assert.equal(canonicalUrl(null), null);
});

test('uniqueByCanonicalUrl canonicalizes links and drops repeats within one feed', () => {
  const items = [
    { title: 'A', link: PUBMED_DAY_1 },
    { title: 'A again', link: PUBMED_DAY_2 },
    { title: 'B', link: 'https://example.com/b?utm_medium=rss' },
  ];
  assert.deepEqual(uniqueByCanonicalUrl(items), [
    { title: 'A', link: 'https://pubmed.ncbi.nlm.nih.gov/42909227/', rawLinks: [PUBMED_DAY_1, PUBMED_DAY_2] },
    { title: 'B', link: 'https://example.com/b', rawLinks: ['https://example.com/b?utm_medium=rss'] },
  ]);
  // Input items are not mutated.
  assert.equal(items[0].link, PUBMED_DAY_1);
});

test('empty segments are tidied only when a tracking param is actually removed', () => {
  assert.equal(canonicalUrl('https://example.com/a?id=1&&utm_source=x&'), 'https://example.com/a?id=1');
});

test('an item is known if either its canonical or its original link is stored', () => {
  const STAT_RAW = 'https://www.statnews.com/2026/04/02/x/?utm_campaign=rss';
  const items = uniqueByCanonicalUrl([
    { link: STAT_RAW },                                  // stored before canonicalization
    { link: PUBMED_DAY_2 },                              // stored canonical (after backfill)
    { link: 'https://example.com/new?utm_source=feed' }, // genuinely new
  ]);
  assert.deepEqual(lookupUrls(items).sort(), [
    'https://example.com/new', 'https://example.com/new?utm_source=feed',
    'https://pubmed.ncbi.nlm.nih.gov/42909227/', PUBMED_DAY_2,
    'https://www.statnews.com/2026/04/02/x/', STAT_RAW,
  ].sort());
  const existing = new Set([STAT_RAW, 'https://pubmed.ncbi.nlm.nih.gov/42909227/']);
  assert.deepEqual(newItemsOnly(items, existing).map((i) => i.link), ['https://example.com/new']);
});

test('a repeat in one feed is still recognized by its own original link', () => {
  // The feed lists the paper twice; only the SECOND raw link was stored before.
  const items = uniqueByCanonicalUrl([{ link: PUBMED_DAY_1 }, { link: PUBMED_DAY_2 }]);
  assert.equal(items.length, 1);
  assert.ok(lookupUrls(items).includes(PUBMED_DAY_2));
  assert.deepEqual(newItemsOnly(items, new Set([PUBMED_DAY_2])), []);
});

test('blank links are dropped', () => {
  assert.deepEqual(uniqueByCanonicalUrl([{ link: '   ' }, { link: '' }]), []);
});

test('a ? inside the fragment is not treated as a query string', () => {
  assert.equal(canonicalUrl('https://example.com/app#/post?utm_source=x'), 'https://example.com/app#/post?utm_source=x');
  assert.equal(canonicalUrl('https://example.com/a?utm_source=x#/p?q=1'), 'https://example.com/a#/p?q=1');
});

test('newestPerCanonicalUrl keeps only the newest copy of each article, in order', () => {
  const rows = [
    { id: 'old', url: PUBMED_DAY_1 },
    { id: 'other', url: 'https://example.com/z' },
    { id: 'new', url: 'https://pubmed.ncbi.nlm.nih.gov/42909227/' },
  ];
  assert.deepEqual(newestPerCanonicalUrl(rows).map((r) => r.id), ['other', 'new']);
});

test('firstPerCanonicalUrl keeps the first item per article', () => {
  const rows = [
    { id: 'best', u: PUBMED_DAY_2 },
    { id: 'x', u: 'https://example.com/x' },
    { id: 'worse', u: PUBMED_DAY_1 },
  ];
  assert.deepEqual(rows.filter(firstPerCanonicalUrl((r) => r.u)).map((r) => r.id), ['best', 'x']);
});

test('items without a URL are never treated as copies of each other', () => {
  const rows = [{ id: 'a', u: null }, { id: 'b', u: null }, { id: 'c', u: '' }, { id: 'd', u: '' }];
  assert.deepEqual(rows.filter(firstPerCanonicalUrl((r) => r.u)).map((r) => r.id), ['a', 'b', 'c', 'd']);
  assert.deepEqual(newestPerCanonicalUrl([{ id: 'a', url: null }, { id: 'b', url: null }]).map((r) => r.id), ['a', 'b']);
});
