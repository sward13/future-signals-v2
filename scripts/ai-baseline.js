#!/usr/bin/env node
/**
 * ai-baseline — READ-ONLY export of AI output the app already produced
 * (cluster suggestions + scanner article summaries), as a yardstick for the
 * gpt-4o-mini → replacement model swap (OpenAI retires gpt-4o-mini 2027-01-14)
 * and the later cluster-prompt rewrite. Shaping logic: server-lib/ai-baseline.js.
 *
 * Usage:
 *   node --env-file=.env.local scripts/ai-baseline.js export \
 *     --expect-ref <supabase-project-ref> \
 *     --project <project-id> [--project <project-id> ...] \
 *     [--candidates 60] [--out ai-baselines/<file>.json] [--force]
 *
 * Needs SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY. --expect-ref must match the
 * project ref in SUPABASE_URL, so you can't export from the wrong database by
 * accident. Only SELECTs are issued. Output goes to ai-baselines/ (gitignored)
 * because it contains project content.
 */
import { createClient } from '@supabase/supabase-js';
import { mkdirSync, existsSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import { buildBaseline, projectRefFromUrl, referencedInputIds } from '../server-lib/ai-baseline.js';

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const opts = { command, projects: [], candidates: 60, force: false };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    const next = () => {
      const v = rest[++i];
      if (v === undefined || v.startsWith('--')) throw new Error(`${a} needs a value`);
      return v;
    };
    if (a === '--project') opts.projects.push(next());
    else if (a === '--expect-ref') opts.expectRef = next();
    else if (a === '--candidates') opts.candidates = Number(next());
    else if (a === '--out') opts.out = next();
    else if (a === '--force') opts.force = true;
    else throw new Error(`Unknown argument: ${a}`);
  }
  return opts;
}

function fail(msg) {
  console.error(`ai-baseline: ${msg}`);
  process.exit(1);
}

/** Pages a select past PostgREST's ~1000-row cap. `build` returns a fresh query. */
async function selectAll(build, pageSize = 1000) {
  const rows = [];
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await build().range(from, from + pageSize - 1);
    if (error) throw new Error(error.message);
    rows.push(...data);
    if (data.length < pageSize) return rows;
  }
}

async function selectIn(supabase, table, columns, ids, chunk = 100) {
  const rows = [];
  for (let i = 0; i < ids.length; i += chunk) {
    const { data, error } = await supabase.from(table).select(columns).in('id', ids.slice(i, i + chunk));
    if (error) throw new Error(`${table}: ${error.message}`);
    rows.push(...data);
  }
  return rows;
}

async function exportBaseline(opts) {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) fail('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set (use --env-file).');
  const ref = projectRefFromUrl(url);
  if (!opts.expectRef) fail('--expect-ref <project-ref> is required.');
  if (ref !== opts.expectRef) fail(`SUPABASE_URL points at "${ref}", not --expect-ref "${opts.expectRef}". Nothing exported.`);
  if (opts.projects.length === 0) fail('Pass at least one --project <id>.');
  if (!Number.isInteger(opts.candidates) || opts.candidates < 0) fail('--candidates must be a non-negative integer.');

  const today = new Date().toISOString().slice(0, 10);
  const out = opts.out ?? `ai-baselines/${ref}-${today}.json`;
  if (existsSync(out) && !opts.force) fail(`${out} already exists. Pass --force to overwrite.`);

  const supabase = createClient(url, key, { auth: { persistSession: false } });

  const projects = await selectIn(supabase, 'projects',
    'id, name, question, focus, domains, custom_domain, scope_in, scope_out', opts.projects);
  const found = new Set(projects.map((p) => p.id));
  const missing = opts.projects.filter((id) => !found.has(id));
  if (missing.length) fail(`Project(s) not found: ${missing.join(', ')}`);

  const clusters = await selectAll(() => supabase.from('clusters')
    .select('id, project_id, name, description').in('project_id', opts.projects).order('id'));
  const suggestions = await selectAll(() => supabase.from('cluster_suggestions')
    .select('id, project_id, type, status, name, description, subtype, rationale, relevance, confidence, target_cluster_id, input_ids, generated_at')
    .in('project_id', opts.projects).order('id'));
  const inputs = await selectIn(supabase, 'inputs', 'id, name, description', referencedInputIds(suggestions));

  let candidates = [];
  if (opts.candidates > 0) {
    const { data, error } = await supabase.from('candidates')
      .select('id, title, summary_raw, summary_ai, steepled, ingested_at')
      .not('summary_ai', 'is', null)
      .order('ingested_at', { ascending: false })
      .limit(opts.candidates);
    if (error) throw new Error(`candidates: ${error.message}`);
    candidates = data;
  }

  const baseline = buildBaseline({
    projects, clusters, suggestions, inputs, candidates,
    meta: {
      exportedAt: new Date().toISOString(),
      sourceRef: ref,
      // Every chat call was hardcoded to gpt-4o-mini until server-lib/ai-models.js.
      assumedModel: 'gpt-4o-mini',
    },
  });

  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(baseline, null, 2) + '\n');

  console.log(`Wrote ${out}`);
  for (const p of baseline.projects) {
    console.log(`  ${p.name}: ${p.new_cluster_suggestions.length} new-cluster, ${p.assignment_suggestions.length} assignment`);
  }
  console.log(`  candidates: ${baseline.counts.candidates}`);
  if (baseline.meta.missing_input_ids.length) {
    console.log(`  note: ${baseline.meta.missing_input_ids.length} referenced input(s) no longer exist (left out of their groups)`);
  }
}

const opts = (() => {
  try { return parseArgs(process.argv.slice(2)); } catch (e) { fail(e.message); }
})();

if (opts.command === 'export') {
  exportBaseline(opts).catch((e) => fail(e.message));
} else {
  fail('Usage: scripts/ai-baseline.js export --expect-ref <ref> --project <id> [...]  (see header)');
}
