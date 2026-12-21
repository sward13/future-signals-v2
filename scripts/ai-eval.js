#!/usr/bin/env node
/**
 * ai-eval — run the app's production prompts against several OpenAI models
 * and compare them with the gpt-4o-mini baseline (gpt-4o-mini retires from
 * the API 2027-01-14). Talks to OpenAI only — no database access.
 *
 * Usage:
 *   node --env-file=.env.local scripts/ai-eval.js \
 *     --baseline ai-baselines/<file>.json \
 *     --variant 4o-mini=gpt-4o-mini \
 *     --variant luna=gpt-6-luna:none \
 *     --variant terra=gpt-6.1-terra:none \
 *     [--repeats 3] [--tasks relevance,classify,naming,rationale]
 *     [--limit naming=10 --limit rationale=30] [--concurrency 4] [--dry-run]
 *     [--naming-existing project|none]   (none: hide current clusters so every model names every group)
 *
 * A variant is label=model or label=model:reasoning_effort. Request shape and
 * output budgets match the production call sites (server-lib/ai-eval.js).
 * Writes ai-baselines/eval-<runId>/{results.json, summary.json, review.html}.
 * Prompts come from server-lib/ai-prompts.js — the same module the app uses.
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { TASKS, buildJobs, checkReply, parseVariant, requestBody, summarize } from '../server-lib/ai-eval.js';
import { buildReviewHtml } from '../server-lib/ai-eval-report.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const OPENAI_URL = 'https://api.openai.com/v1/chat/completions';

function fail(msg) {
  console.error(`ai-eval: ${msg}`);
  process.exit(1);
}

function parseArgs(argv) {
  const o = { variants: [], repeats: 3, tasks: [...TASKS], limit: {}, concurrency: 4, dryRun: false,
    fixtures: join(HERE, 'fixtures/relevance-cases.json') };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new Error(`${a} needs a value`);
      return v;
    };
    if (a === '--baseline') o.baseline = next();
    else if (a === '--variant') o.variants.push(parseVariant(next()));
    else if (a === '--repeats') o.repeats = Number(next());
    else if (a === '--tasks') o.tasks = next().split(',').map((t) => t.trim());
    else if (a === '--limit') {
      const [t, n] = next().split('=');
      o.limit[t] = Number(n);
    } else if (a === '--concurrency') o.concurrency = Number(next());
    else if (a === '--fixtures') o.fixtures = next();
    else if (a === '--out') o.out = next();
    else if (a === '--naming-existing') o.namingExisting = next();
    else if (a === '--dry-run') o.dryRun = true;
    else throw new Error(`Unknown argument: ${a}`);
  }
  if (!o.baseline) throw new Error('--baseline <file> is required');
  if (!o.variants.length) throw new Error('Pass at least one --variant label=model[:effort]');
  const labels = o.variants.map((v) => v.label);
  if (new Set(labels).size !== labels.length) throw new Error('Variant labels must be unique');
  for (const t of o.tasks) if (!TASKS.includes(t)) throw new Error(`Unknown task "${t}" (${TASKS.join(', ')})`);
  for (const [t, n] of Object.entries(o.limit)) {
    if (!TASKS.includes(t) || !Number.isInteger(n) || n < 1) throw new Error(`Bad --limit ${t}=${n}`);
  }
  if (!Number.isInteger(o.repeats) || o.repeats < 1) throw new Error('--repeats must be a positive integer');
  if (!Number.isInteger(o.concurrency) || o.concurrency < 1) throw new Error('--concurrency must be a positive integer');
  return o;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** One call with bounded retries on 429/5xx/network errors. */
async function callOpenAI(apiKey, body) {
  let lastError = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt) await sleep(1000 * 2 ** attempt);
    const started = Date.now();
    try {
      const res = await fetch(OPENAI_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify(body),
      });
      const latencyMs = Date.now() - started;
      if (res.ok) {
        const data = await res.json();
        return { ok: true, latencyMs, content: data.choices?.[0]?.message?.content ?? '', finishReason: data.choices?.[0]?.finish_reason ?? null, usage: data.usage ?? null };
      }
      const text = (await res.text()).slice(0, 300);
      lastError = `HTTP ${res.status}: ${text}`;
      if (res.status !== 429 && res.status < 500) return { ok: false, latencyMs, error: lastError };
    } catch (e) {
      lastError = `network: ${e.message}`;
    }
  }
  return { ok: false, latencyMs: null, error: lastError };
}

async function runPool(items, limit, fn) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      await fn(items[i], i);
    }
  }));
}

const fmtPct = (x) => (x == null ? '   —' : `${String(Math.round(x * 100)).padStart(3)}%`);

async function main() {
  let o;
  try { o = parseArgs(process.argv.slice(2)); } catch (e) { fail(e.message); }

  const baseline = JSON.parse(readFileSync(o.baseline, 'utf8'));
  const fixtures = JSON.parse(readFileSync(o.fixtures, 'utf8'));
  const jobs = buildJobs(baseline, fixtures, { tasks: o.tasks, limit: o.limit, namingExisting: o.namingExisting ?? 'project' });

  const runs = [];
  for (const job of jobs) for (const variant of o.variants) for (let repeat = 1; repeat <= o.repeats; repeat++) runs.push({ job, variant, repeat });

  const perTask = Object.fromEntries(o.tasks.map((t) => [t, jobs.filter((j) => j.task === t).length]));
  console.log(`Jobs: ${JSON.stringify(perTask)} × ${o.variants.length} model(s) × ${o.repeats} repeat(s) = ${runs.length} calls`);
  if (!jobs.length) fail('No jobs to run for these --tasks / --limit settings and this baseline.');
  if (o.dryRun) {
    console.log('Dry run — example request body:');
    console.log(JSON.stringify({ ...requestBody(o.variants[0], jobs[0]), messages: '[…]' }, null, 2));
    return;
  }

  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) fail('OPENAI_API_KEY must be set (use --env-file).');

  const runId = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const outDir = o.out ?? `ai-baselines/eval-${runId}`;
  mkdirSync(outDir, { recursive: true });

  const results = [];
  let done = 0;
  await runPool(runs, o.concurrency, async ({ job, variant, repeat }) => {
    const reply = await callOpenAI(apiKey, requestBody(variant, job));
    const check = reply.ok ? checkReply(job, reply.content) : { parsed: false, schemaOk: false, empty: false, value: null };
    results.push({
      task: job.task, itemId: job.itemId, variant: variant.label, repeat,
      ok: reply.ok, error: reply.error ?? null, latencyMs: reply.latencyMs, usage: reply.usage ?? null,
      finishReason: reply.finishReason ?? null, content: reply.content ?? null, check,
      ...(job.expected !== undefined ? { expected: job.expected } : {}),
      ...(job.baselineSteepled ? { baselineSteepled: job.baselineSteepled } : {}),
    });
    if (++done % 25 === 0 || done === runs.length) process.stdout.write(`\r  ${done}/${runs.length} calls`);
  });
  process.stdout.write('\n');

  const summary = summarize(results);
  const meta = { runId, seed: runId, repeats: o.repeats, createdAt: new Date().toISOString(), baseline: o.baseline, variants: o.variants };
  writeFileSync(join(outDir, 'results.json'), JSON.stringify({ meta, results }, null, 2) + '\n');
  writeFileSync(join(outDir, 'summary.json'), JSON.stringify({ meta, summary }, null, 2) + '\n');
  writeFileSync(join(outDir, 'review.html'), buildReviewHtml({ jobs, results, variants: o.variants, summary, meta }));

  console.log('\ntask       model        calls  http-err  empty  valid  repeat-same  agrees  stock/reply  p50ms  reasoning-tok');
  for (const r of summary) {
    console.log([
      r.task.padEnd(10), r.variant.padEnd(12), String(r.calls).padStart(5), String(r.httpErrors).padStart(9),
      String(r.empty).padStart(6), fmtPct(r.schemaOkPct).padStart(6), fmtPct(r.consistencyPct).padStart(12),
      fmtPct(r.expectedAgreePct).padStart(7), (r.stockPhrasesPerReply == null ? '—' : r.stockPhrasesPerReply.toFixed(2)).padStart(12),
      String(r.latencyP50 ?? '—').padStart(6), String(r.reasoningTokens).padStart(14),
    ].join(' '));
  }
  const firstErrors = [...new Set(results.filter((r) => !r.ok).map((r) => `${r.variant}: ${r.error}`))].slice(0, 5);
  if (firstErrors.length) console.log('\nErrors (first distinct):\n  ' + firstErrors.join('\n  '));
  console.log(`\nWrote ${outDir}/ (results.json, summary.json, review.html)`);
  console.log(`Open the review: open ${join(outDir, 'review.html')}`);
}

main().catch((e) => fail(e.stack || e.message));
