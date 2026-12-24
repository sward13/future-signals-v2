import { test } from 'node:test';
import assert from 'node:assert/strict';

import { canonicalUrl } from './canonical-url.js';
import { planCanonicalBackfill } from './canonical-url-backfill.js';

const P = (ff) => `https://pubmed.ncbi.nlm.nih.gov/42909227/?utm_source=Other&utm_medium=rss&fc=None&ff=${ff}&v=2.20.2`;
const CANON = 'https://pubmed.ncbi.nlm.nih.gov/42909227/';

test('updates only the newest copy of each article to the canonical URL', () => {
  const rows = [
    { id: 'a', url: P('20261201'), ingested_at: '2026-12-01T00:00:00Z' },
    { id: 'c', url: P('20261203'), ingested_at: '2026-12-03T00:00:00Z' },
    { id: 'b', url: P('20261202'), ingested_at: '2026-12-02T00:00:00Z' },
  ];
  assert.deepEqual(planCanonicalBackfill(rows, new Set(), canonicalUrl), [
    { id: 'c', from: P('20261203'), to: CANON },
  ]);
});

test('skips URLs that are already canonical and canonical URLs already taken', () => {
  const rows = [
    { id: 'a', url: CANON, ingested_at: '2026-12-01T00:00:00Z' },
    { id: 'b', url: P('20261202'), ingested_at: '2026-12-02T00:00:00Z' },
    { id: 'c', url: 'https://www.ft.com/content/x?syn-25a6b1a6=1', ingested_at: null },
  ];
  assert.deepEqual(planCanonicalBackfill(rows, new Set([CANON]), canonicalUrl), []);
});

test('every planned target is unique (no unique-constraint clash within the plan)', () => {
  const rows = [
    { id: 'a', url: P('1'), ingested_at: null },
    { id: 'b', url: P('2'), ingested_at: null },
    { id: 'c', url: 'https://example.com/x?utm_source=a', ingested_at: '2026-12-01T00:00:00Z' },
    { id: 'd', url: 'https://example.com/x?utm_source=b', ingested_at: '2026-12-01T00:00:00Z' },
  ];
  const plan = planCanonicalBackfill(rows, new Set(), canonicalUrl);
  assert.equal(new Set(plan.map((p) => p.to)).size, plan.length);
  assert.deepEqual(plan.map((p) => p.id).sort(), ['b', 'd']); // ties → higher id, deterministic
});
