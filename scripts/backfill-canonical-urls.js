/**
 * One-time backfill: moves the newest copy of each scanner candidate onto its
 * canonical URL (tracking params stripped — server-lib/canonical-url.js), so
 * the scanner's dedup recognizes articles it already has. Run once, right
 * after the canonical-URL scanner change deploys and before the next scan.
 *
 * Uses the same canonicalUrl() the scanner uses, so the two can't disagree.
 * Older copies keep their raw URL (nothing is deleted); a canonical URL already
 * stored on some candidate is skipped. Safe to re-run: a second run plans 0.
 *
 * Usage (dry run by default — prints the plan, changes nothing):
 *   node --env-file=.env.prod.local scripts/backfill-canonical-urls.js \
 *     --expect-ref <supabase-project-ref> [--apply]
 *
 * Needs SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY. --expect-ref must match the
 * project ref in SUPABASE_URL, so it can't run against the wrong database.
 */

import { createClient } from '@supabase/supabase-js';

import { canonicalUrl } from '../server-lib/canonical-url.js';
import { planCanonicalBackfill } from '../server-lib/canonical-url-backfill.js';

function fail(msg) {
  console.error(`backfill-canonical-urls: ${msg}`);
  process.exit(1);
}

function parseArgs(argv) {
  const opts = { apply: false, expectRef: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--apply') opts.apply = true;
    else if (a === '--expect-ref') opts.expectRef = argv[++i];
    else fail(`unknown argument "${a}"`);
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) fail('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set (use --env-file).');
  if (!opts.expectRef) fail('--expect-ref <project-ref> is required.');
  const ref = new URL(url).hostname.split('.')[0];
  if (ref !== opts.expectRef) fail(`SUPABASE_URL points at "${ref}", not --expect-ref "${opts.expectRef}". Nothing changed.`);

  const supabase = createClient(url, key, { auth: { persistSession: false } });

  // Every candidate whose URL has a query string (only those can change).
  const rows = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase
      .from('candidates')
      .select('id, url, ingested_at')
      .like('url', '%?%')
      .order('id')
      .range(from, from + 999);
    if (error) fail(`reading candidates: ${error.message}`);
    rows.push(...data);
    if (data.length < 1000) break;
  }

  // Which canonical targets already exist on some candidate?
  const targets = [...new Set(rows.map((r) => canonicalUrl(r.url)).filter((u, i) => u && u !== rows[i].url))];
  const taken = new Set();
  // Chunks of 10: long URLs in one .in() GET can exceed URL length limits.
  for (let i = 0; i < targets.length; i += 10) {
    const { data, error } = await supabase.from('candidates').select('url').in('url', targets.slice(i, i + 10));
    if (error) fail(`checking existing canonical URLs: ${error.message}`);
    for (const r of data) taken.add(r.url);
  }

  const plan = planCanonicalBackfill(rows, taken, canonicalUrl);
  const hosts = {};
  for (const p of plan) {
    const host = new URL(p.to).hostname;
    hosts[host] = (hosts[host] || 0) + 1;
  }
  console.log(`project ${ref}: ${rows.length} candidates with a query string; ${plan.length} to update.`);
  console.log('by host:', hosts);
  for (const p of plan.slice(0, 3)) console.log(`  e.g. ${p.from}\n    → ${p.to}`);

  if (!opts.apply) {
    console.log('Dry run — nothing changed. Re-run with --apply to update.');
    return;
  }

  let updated = 0;
  const failures = [];
  for (let i = 0; i < plan.length; i += 10) {
    await Promise.all(plan.slice(i, i + 10).map(async (p) => {
      // .eq('url', p.from) — only if the row hasn't changed since we read it.
      const { data, error } = await supabase
        .from('candidates').update({ url: p.to }).eq('id', p.id).eq('url', p.from).select('id');
      if (error) failures.push(`${p.id}: ${error.message}`);
      else updated += data.length;
    }));
  }
  console.log(`Updated ${updated} of ${plan.length}.`);
  if (failures.length) {
    console.error(`${failures.length} failed:\n  ${failures.slice(0, 10).join('\n  ')}`);
    process.exit(1);
  }
}

main().catch((e) => fail(e.message));
