/**
 * promotion-dedup — decides whether a scored candidate is already present in
 * the destination workspace, so api/score.js doesn't promote a duplicate into
 * its Inbox.
 *
 * Replaces a check that (a) searched `inputs` by source_url across EVERY
 * workspace and (b) used `.single()`, which errors on 2+ rows and was read as
 * "not found". Together these meant:
 *   - an article any other user already had was never promoted to you, and
 *   - an article you'd already added during onboarding was promoted AGAIN
 *     once a second copy existed anywhere (2 rows → .single() error → insert).
 *
 * A candidate counts as "already present" if the workspace has an input with
 * the same source_url OR the same metadata.candidate_id (onboarding stores the
 * candidate id; manually-added inputs only share the URL).
 *
 * URLs are compared canonically (server-lib/canonical-url.js), so a link
 * saved with tracking params matches the scanner's stripped version.
 *
 * Fails closed: a query error throws, so the caller skips the promotion rather
 * than risking a duplicate.
 */

import { canonicalUrl } from './canonical-url.js';

/**
 * @param {object} supabase  service-role client (injectable for tests)
 * @param {{ workspaceId: string, sourceUrl?: string|null, candidateId?: string|null }} args
 * @returns {Promise<boolean>} true when the workspace already has this candidate
 */
export async function workspaceHasCandidate(supabase, { workspaceId, sourceUrl, candidateId }) {
  if (!workspaceId) throw new Error('workspaceHasCandidate: workspaceId is required');

  // URL check, compared on canonical URLs (tracking params stripped): scanner
  // candidates now store canonical links, while inputs keep whatever link was
  // saved (e.g. a STAT link with ?utm_campaign=rss). Fetch the workspace's
  // inputs sharing the URL's base (everything before ? or #) and compare
  // canonically in JS. Separate queries rather than one `.or()`: URLs
  // routinely contain commas/parentheses (Lancet PII URLs), which break
  // PostgREST's or() syntax.
  const canonical = sourceUrl ? canonicalUrl(sourceUrl) : '';
  if (canonical) {
    // Fast path: an exact match on the canonical or the given URL (the common
    // case) is one indexed-equality query; the paged prefix scan below runs
    // only when both miss.
    for (const exact of new Set([canonical, sourceUrl.trim()])) {
      const { data, error } = await supabase
        .from('inputs')
        .select('id')
        .eq('workspace_id', workspaceId)
        .eq('source_url', exact)
        .limit(1);
      if (error) throw new Error(`dedup check on source_url failed: ${error.message}`);
      if (data && data.length > 0) return true;
    }

    // Prefix for LIKE: the base, cut at any backslash (LIKE's escape char).
    // Deliberately not escaped otherwise: a `%`/`_` in a URL only widens the
    // match, never excludes the literal URL, and the canonical comparison
    // filters out anything extra.
    const prefix = canonical.split(/[?#]/)[0].split('\\')[0];
    // Paged, not capped: when a kept param identifies the content (YouTube's
    // ?v=), every article on the site shares the base.
    for (let from = 0; ; from += URL_PAGE_SIZE) {
      const { data, error } = await supabase
        .from('inputs')
        .select('id, source_url')
        .eq('workspace_id', workspaceId)
        .like('source_url', `${prefix}%`)
        .order('id')
        .range(from, from + URL_PAGE_SIZE - 1);

      if (error) throw new Error(`dedup check on source_url failed: ${error.message}`);
      const rows = data ?? [];
      if (rows.some((row) => canonicalUrl(row.source_url) === canonical)) return true;
      if (rows.length < URL_PAGE_SIZE) break;
    }
  }

  if (candidateId) {
    const { data, error } = await supabase
      .from('inputs')
      .select('id')
      .eq('workspace_id', workspaceId)
      .eq('metadata->>candidate_id', candidateId)
      .limit(1);

    if (error) throw new Error(`dedup check on metadata->>candidate_id failed: ${error.message}`);
    if (data && data.length > 0) return true;
  }

  return false;
}

const URL_PAGE_SIZE = 500;
