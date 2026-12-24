/**
 * canonical-url — strips tracking parameters from feed links so the scanner's
 * URL dedup sees one article as one URL.
 *
 * Why: PubMed RSS links carry params that change on every fetch (e.g.
 * `ff=20261124210004`, the fetch timestamp). The scanner deduped on the exact
 * link, so each day's copy of a paper looked new — 531 papers were ingested
 * 2,828 times by 2026-12, and the duplicates reached users' Inboxes and
 * cluster suggestions.
 *
 * Deliberately conservative:
 *   - Only known tracking params are removed; anything else may identify the
 *     content (YouTube's `v=`, a CMS's `?id=`), so it stays.
 *   - A URL with nothing to remove is returned byte-for-byte unchanged, and
 *     kept params keep their original encoding and order. Re-serializing
 *     through URLSearchParams would re-encode some links and make existing
 *     candidates look new.
 */

// Removed on every host. Matched case-insensitively.
const TRACKING_PARAMS = new Set([
  'fbclid', 'gclid', 'dclid', 'msclkid', 'mc_cid', 'mc_eid', '_hsenc', '_hsmi', 'igshid',
]);
const TRACKING_PREFIXES = ['utm_'];

// Removed only on these hosts (they mean something else elsewhere).
const HOST_TRACKING_PARAMS = {
  'pubmed.ncbi.nlm.nih.gov': new Set(['fc', 'ff', 'v']),
};

function paramName(segment) {
  const raw = segment.split('=')[0];
  try {
    return decodeURIComponent(raw.replace(/\+/g, ' ')).toLowerCase();
  } catch {
    return raw.toLowerCase();
  }
}

/**
 * @param {string|null|undefined} url
 * @returns {string|null|undefined} the canonical URL; non-URL input is returned as given
 */
export function canonicalUrl(url) {
  if (typeof url !== 'string') return url;
  const trimmed = url.trim();
  if (!trimmed) return trimmed;

  let host;
  try {
    host = new URL(trimmed).hostname.toLowerCase();
  } catch {
    return trimmed;
  }

  const queryStart = trimmed.indexOf('?');
  if (queryStart === -1) return trimmed;

  const hashStart = trimmed.indexOf('#', queryStart);
  const base = trimmed.slice(0, queryStart);
  const query = trimmed.slice(queryStart + 1, hashStart === -1 ? undefined : hashStart);
  const hash = hashStart === -1 ? '' : trimmed.slice(hashStart);

  const hostParams = HOST_TRACKING_PARAMS[host];
  const segments = query.split('&');
  const kept = segments.filter((segment) => {
    if (segment === '') return false;
    const name = paramName(segment);
    if (TRACKING_PARAMS.has(name)) return false;
    if (TRACKING_PREFIXES.some((prefix) => name.startsWith(prefix))) return false;
    if (hostParams?.has(name)) return false;
    return true;
  });

  // Nothing removed → return exactly what we were given.
  if (kept.length === segments.length) return trimmed;

  return base + (kept.length ? `?${kept.join('&')}` : '') + hash;
}

/**
 * Canonicalizes each item's `link` and drops later items whose canonical link
 * repeats an earlier one (a feed can list the same article twice, and two
 * copies in one bulk insert would hit the url unique constraint and fail the
 * whole batch). Returns new objects; the input is not mutated.
 *
 * @template {{ link: string }} T
 * @param {T[]} items
 * @returns {T[]}
 */
export function uniqueByCanonicalUrl(items) {
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const link = canonicalUrl(item.link);
    if (seen.has(link)) continue;
    seen.add(link);
    out.push({ ...item, link });
  }
  return out;
}
