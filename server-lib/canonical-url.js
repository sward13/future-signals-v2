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

  // The fragment is found first: a `?` after `#` (hash routers) is part of
  // the fragment, not a query string, and is left alone.
  const hashStart = trimmed.indexOf('#');
  const beforeHash = hashStart === -1 ? trimmed : trimmed.slice(0, hashStart);
  const hash = hashStart === -1 ? '' : trimmed.slice(hashStart);

  const queryStart = beforeHash.indexOf('?');
  if (queryStart === -1) return trimmed;

  const base = beforeHash.slice(0, queryStart);
  const query = beforeHash.slice(queryStart + 1);

  const hostParams = HOST_TRACKING_PARAMS[host];
  const isTracking = (segment) => {
    if (segment === '') return false;
    const name = paramName(segment);
    return TRACKING_PARAMS.has(name)
      || TRACKING_PREFIXES.some((prefix) => name.startsWith(prefix))
      || Boolean(hostParams?.has(name));
  };

  const segments = query.split('&');
  // No tracking param → return exactly what we were given (even a bare `?`
  // or trailing `&`), so stored candidate URLs still match.
  if (!segments.some(isTracking)) return trimmed;

  const kept = segments.filter((segment) => segment !== '' && !isTracking(segment));
  return base + (kept.length ? `?${kept.join('&')}` : '') + hash;
}

/**
 * Canonicalizes each item's `link` and drops later items whose canonical link
 * repeats an earlier one (a feed can list the same article twice), and items
 * whose link is blank. Every original link per article is kept in `rawLinks`
 * so dedup can also match candidates stored before canonicalization. Returns
 * new objects; the input is not mutated.
 *
 * @template {{ link: string }} T
 * @param {T[]} items
 * @returns {(T & { rawLinks: string[] })[]}
 */
export function uniqueByCanonicalUrl(items) {
  const byLink = new Map();
  for (const item of items) {
    const link = canonicalUrl(item.link);
    if (!link) continue;
    const kept = byLink.get(link);
    if (kept) {
      if (!kept.rawLinks.includes(item.link)) kept.rawLinks.push(item.link);
      continue;
    }
    byLink.set(link, { ...item, link, rawLinks: [item.link] });
  }
  return [...byLink.values()];
}

/** Every URL to look up for these items: canonical and all original forms. */
export function lookupUrls(items) {
  return [...new Set(items.flatMap((item) => [item.link, ...item.rawLinks]).filter(Boolean))];
}

/**
 * Items none of whose links (canonical or original) are already stored.
 * Matching originals too means a candidate saved before canonicalization
 * (stored with its tracking params) still counts as known.
 */
export function newItemsOnly(items, existingUrls) {
  return items.filter((item) =>
    !existingUrls.has(item.link) && !item.rawLinks.some((raw) => existingUrls.has(raw)));
}

/**
 * Keeps one candidate per canonical URL — the last one in the given order
 * (callers pass candidates oldest-first, so the newest wins). Older copies of
 * the same article, stored under different raw URLs before canonicalization,
 * would otherwise each be promoted. Result keeps the input's relative order.
 *
 * @template {{ url: string }} T
 * @param {T[]} candidates
 * @returns {T[]}
 */
export function newestPerCanonicalUrl(candidates) {
  const lastIndex = new Map();
  candidates.forEach((c, i) => { const k = canonicalUrl(c.url); if (k) lastIndex.set(k, i); });
  // No URL → nothing to dedup on; keep it.
  return candidates.filter((c, i) => { const k = canonicalUrl(c.url); return !k || lastIndex.get(k) === i; });
}

/**
 * Returns a stateful predicate for Array#filter that keeps the first item per
 * canonical URL. Sort first so the item you want to keep comes first.
 *
 * @template T
 * @param {(item: T) => string} getUrl
 * @returns {(item: T) => boolean}
 */
export function firstPerCanonicalUrl(getUrl) {
  const seen = new Set();
  return (item) => {
    const key = canonicalUrl(getUrl(item));
    if (!key) return true; // no URL → nothing to dedup on; keep it
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  };
}
