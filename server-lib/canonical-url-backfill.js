/**
 * Plans the one-time backfill that moves existing candidates onto canonical
 * URLs (see canonical-url.js), so the scanner's dedup recognizes articles it
 * already has whose feed links change on every fetch (PubMed).
 *
 * For each canonical URL, only the NEWEST candidate is updated; older copies
 * keep their raw URL. That keeps candidates_url_key satisfied without deleting
 * anything. A canonical URL that some candidate already uses is skipped.
 *
 * Pure: scripts/backfill-canonical-urls.js does the I/O.
 *
 * @param {{ id: string, url: string, ingested_at: string|null }[]} rows
 * @param {Set<string>} takenUrls  every canonical URL already stored on some candidate
 * @param {(url: string) => string} canonicalUrl
 * @returns {{ id: string, from: string, to: string }[]}
 */
export function planCanonicalBackfill(rows, takenUrls, canonicalUrl) {
  const newest = new Map();
  for (const row of rows) {
    const to = canonicalUrl(row.url);
    if (!to || to === row.url || takenUrls.has(to)) continue;
    const current = newest.get(to);
    if (!current || isNewer(row, current)) newest.set(to, row);
  }
  return [...newest].map(([to, row]) => ({ id: row.id, from: row.url, to }));
}

function isNewer(a, b) {
  const ta = a.ingested_at ? Date.parse(a.ingested_at) : -Infinity;
  const tb = b.ingested_at ? Date.parse(b.ingested_at) : -Infinity;
  return ta !== tb ? ta > tb : a.id > b.id;
}
