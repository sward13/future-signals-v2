import { createClient } from '@supabase/supabase-js';
import OpenAI from 'openai';
import Parser from 'rss-parser';
import { lookupUrls, newItemsOnly, uniqueByCanonicalUrl } from '../server-lib/canonical-url.js';
import { cronSecretOk } from '../server-lib/cron-auth.js';
import { chatParams } from '../server-lib/ai-models.js';
import { MAX_COMPLETION_TOKENS, RELEVANCE_SYSTEM_PROMPT, parseRelevanceAnswer, scannerUserMessage } from '../server-lib/ai-prompts.js';

export const config = {
  maxDuration: 60,
};

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

const parser = new Parser({
  timeout: 10000,
  headers: { 'User-Agent': 'Mozilla/5.0 (compatible; FutureSignals/1.0; +https://futuresignals.io)' },
});

const MAX_CANDIDATES_PER_SOURCE = 20;
const LOOKUP_CHUNK = 10;

// An unparseable pubDate made toISOString() throw and lost the source's whole
// batch; a bad date now just becomes null.
function parsePubDate(value) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}
const SOURCE_CONCURRENCY = 10;     // parallel RSS fetches at a time

// ── Source URL validation (same rules as api/scrape.js) ──────────────────────
// Sources are user-creatable via a direct client insert, so every URL must be
// re-validated here before the server fetches it — otherwise a malicious
// source row can point the nightly cron at internal hosts or cloud metadata.
// Blocks loopback, private ranges, and IMDS
const PRIVATE_IP = /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|::1$|fc00:|fe80:)/;

function validateUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { return 'Invalid URL'; }
  if (u.protocol !== 'https:') return 'Only HTTPS URLs are supported';
  if (PRIVATE_IP.test(u.hostname)) return 'Disallowed host';
  return null;
}

// ── Change 3: URL-pattern rejection (synchronous, no API call) ────────────────
// Catches the most obvious commercial content before spending tokens on relevance.
const COMMERCIAL_PATH_PATTERNS = [
  '/deals', '/coupons', '/promo', '/discount',
  '/gift-guide', '/reviews/best', '/shopping',
  '/sponsored', '/affiliate',
];

function isCommercialUrl(url) {
  return COMMERCIAL_PATH_PATTERNS.some((pattern) => url.includes(pattern));
}

// ── Change 1: LLM relevance gate ──────────────────────────────────────────────
// Returns true (insert) on "1" or on any failure — fail open so a flaky API
// call never blocks ingestion. Returns false only on a confident "0".

async function checkRelevance(title, summaryRaw, sourceName, fastParams, results) {
  try {
    const resp = await openai.chat.completions.create({
      ...fastParams,
      max_completion_tokens: MAX_COMPLETION_TOKENS.relevance,
      messages: [
        { role: 'system', content: RELEVANCE_SYSTEM_PROMPT },
        { role: 'user',   content: scannerUserMessage(title, summaryRaw) },
      ],
    });
    const choice = resp.choices[0];
    const raw    = choice?.message?.content ?? null;
    const answer = parseRelevanceAnswer(raw);
    if (answer === '0') {
      console.debug(`[scan] rejected: ${title} (${sourceName})`);
      return false;
    }
    if (answer !== '1') {
      // Still fails open, but counted and logged: an empty reply or
      // finish_reason "length" usually means a reasoning model spent the
      // small output budget on hidden reasoning (set OPENAI_REASONING_FAST), and
      // left silent it would let every article through unfiltered.
      results.relevance_unreadable = (results.relevance_unreadable || 0) + 1;
      console.error(`[scan] relevance reply unreadable for "${title}" (finish_reason=${choice?.finish_reason ?? 'none'}, content=${JSON.stringify(raw)})`);
    }
    return true;
  } catch (err) {
    // Fail open — a flaky relevance check never blocks ingestion
    results.relevance_errors = (results.relevance_errors || 0) + 1;
    console.error(`[scan] relevance check failed for "${title}":`, err.message);
    return true;
  }
}

async function processSource(source, results, fastParams) {
  try {
    const urlError = validateUrl(source.url);
    if (urlError) {
      // Skip this source but keep the run going for the rest
      console.error(`[scan] skipped source ${source.name}: ${urlError} (${source.url})`);
      results.errors.push(`Source ${source.name}: skipped — ${urlError}`);
      return;
    }

    const feed = await parser.parseURL(source.url);
    results.sources_processed++;

    // Links are canonicalized (tracking params stripped) before dedup and
    // insert — PubMed's per-fetch params otherwise make one paper a new URL
    // every day. Also drops repeats within this feed. See server-lib/canonical-url.js.
    const items = uniqueByCanonicalUrl(
      feed.items
        .slice(0, MAX_CANDIDATES_PER_SOURCE)
        .filter((item) => item.link && item.title && typeof item.title !== 'object'),
    );

    if (items.length === 0) return;

    // Batch dedup: one query for all URLs in this feed. Looks up both the
    // canonical and the original link, so candidates stored before
    // canonicalization (with tracking params) still match.
    // Chunked: raw PubMed links run ~350 characters, and 20 items × (raw +
    // canonical) in one GET can exceed URL length limits. A failed lookup
    // skips the source rather than treating every item as new (which would
    // spend a relevance call on each).
    const existingUrls = new Set();
    const urls = lookupUrls(items);
    for (let i = 0; i < urls.length; i += LOOKUP_CHUNK) {
      const { data: existing, error: lookupError } = await supabase
        .from('candidates')
        .select('url')
        .in('url', urls.slice(i, i + LOOKUP_CHUNK));
      if (lookupError) throw new Error(`dedup lookup failed: ${lookupError.message}`);
      for (const r of existing ?? []) existingUrls.add(r.url);
    }
    const newItems = newItemsOnly(items, existingUrls);

    // Stamp the fetch once the feed has real items and the dedup lookup worked,
    // but before the "nothing new" early returns: with dedup working, a healthy
    // feed often has nothing new, and check-scanner-health reads a stale
    // last_fetched_at as a dead source. An empty or broken feed stays unstamped.
    const { error: stampError } = await supabase
      .from('sources')
      .update({ last_fetched_at: new Date().toISOString() })
      .eq('id', source.id);
    if (stampError) results.errors.push(`Source ${source.name}: last_fetched_at update failed — ${stampError.message}`);

    if (newItems.length > 0) {
      // Change 3: URL pattern filter — synchronous, no API cost
      const urlFiltered = newItems.filter((item) => {
        if (isCommercialUrl(item.link)) {
          console.debug(`[scan] url-filtered: ${item.title.trim()} (${item.link})`);
          return false;
        }
        return true;
      });

      if (urlFiltered.length === 0) return;

      // Change 1: Batch relevance checks in parallel before insert.
      // Failures default to true (insert) so the gate never blocks on flaky API calls.
      const relevanceResults = await Promise.allSettled(
        urlFiltered.map((item) =>
          checkRelevance(
            item.title.trim(),
            item.contentSnippet || item.summary || null,
            source.name,
            fastParams,
            results,
          )
        )
      );

      const relevantItems = urlFiltered.filter((_, i) => {
        const r = relevanceResults[i];
        return r.status === 'rejected' || r.value === true;
      });

      if (relevantItems.length === 0) return;

      // Bulk insert, skipping URLs already stored. Two feeds can list the same
      // article (two PubMed feeds now share one canonical link); a plain insert
      // would fail on the url unique constraint and lose the whole batch.
      const { data: inserted, error: insertError } = await supabase
        .from('candidates')
        .upsert(
          relevantItems.map((item) => ({
            source_id: source.id,
            title: item.title.trim(),
            url: item.link,
            published_at: parsePubDate(item.pubDate),
            summary_raw: item.contentSnippet || item.summary || null,
            status: 'pending',
          })),
          { onConflict: 'url', ignoreDuplicates: true },
        )
        .select('id');

      if (insertError) {
        results.errors.push(`Insert error for source ${source.name}: ${insertError.message}`);
      } else {
        // Count only rows actually saved (skipped duplicates aren't returned).
        results.candidates_fetched += inserted?.length ?? 0;
      }
    }

  } catch (sourceError) {
    results.errors.push(`Source ${source.name}: ${sourceError.message}`);
  }
}

// ── Handler ────────────────────────────────────────────────────────────────────

export default async function handler(req, res) {
  // Verify cron secret to prevent unauthorised triggers
  if (!cronSecretOk(req.headers['x-cron-secret'])) {
    return res.status(401).json({ error: 'Unauthorised' });
  }

  const results = {
    sources_processed: 0,
    candidates_fetched: 0,
    errors: [],
  };

  // Resolve the model config once, outside the per-article fail-open path, so
  // a bad OPENAI_MODEL_FAST / OPENAI_REASONING_FAST fails the run loudly
  // instead of silently disabling the relevance filter for every article.
  let fastParams;
  try {
    fastParams = chatParams('fast');
  } catch (err) {
    console.error('[scan] AI model config invalid:', err.message);
    return res.status(500).json({ success: false, error: `AI model config: ${err.message}` });
  }

  try {
    // Step 1: Fetch all active sources
    const { data: sources, error: sourcesError } = await supabase
      .from('sources')
      .select('*')
      .eq('active', true);

    if (sourcesError) throw sourcesError;

    // Step 2: Fetch + dedup all sources concurrently
    await Promise.allSettled((sources || []).map((source) => processSource(source, results, fastParams)));

    // Trigger classify + embed in a separate function — fire and forget so scan
    // doesn't share its timeout budget with the AI classification phase
    fetch(`${process.env.APP_URL}/api/classify`, {
      method: 'GET',
      headers: { 'x-cron-secret': process.env.CRON_SECRET },
    }).catch((e) => {
      // Non-fatal — classify will pick up pending candidates on next run
      console.error('Classify trigger failed:', e.message);
    });

    return res.status(200).json({ success: true, results });

  } catch (error) {
    return res.status(500).json({ success: false, error: error.message, results });
  }
}
