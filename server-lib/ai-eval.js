/**
 * ai-eval — pure logic for scripts/ai-eval.js (model comparison runner).
 *
 * Builds the evaluation jobs from a baseline file (scripts/ai-baseline.js),
 * checks each model reply the same way production code would read it, and
 * aggregates the results per task × model. No I/O.
 */
import {
  MAX_COMPLETION_TOKENS,
  STEEPLED,
  parseRelevanceAnswer,
  RELEVANCE_SYSTEM_PROMPT,
  CLASSIFY_SYSTEM_PROMPT,
  scannerUserMessage,
  buildClusterNamingPrompt,
  buildAssignmentRationalePrompt,
} from './ai-prompts.js';

export const TASKS = Object.freeze(['relevance', 'classify', 'naming', 'rationale']);

/** Output budgets — read from the same constant the production call sites use. */
export const TASK_BUDGETS = Object.freeze({
  relevance: MAX_COMPLETION_TOKENS.relevance,
  classify: MAX_COMPLETION_TOKENS.classify,
  naming: MAX_COMPLETION_TOKENS.clusterNaming,
  rationale: MAX_COMPLETION_TOKENS.assignmentRationale,
});

// Stock phrasing seen across the gpt-4o-mini baseline (68 cluster summaries).
export const STOCK_PHRASES = Object.freeze([
  'highlight', 'shift', 'growing', 'significant', 'emerging', 'landscape', 'reflect',
  'transformative', 'underscore', 'crucial', 'evolving', 'rather than a coincidental',
]);

const EFFORTS = ['none', 'minimal', 'low', 'medium', 'high'];

/** "luna=gpt-6-luna:none" → { label: 'luna', model: 'gpt-6-luna', effort: 'none' } */
export function parseVariant(spec) {
  const m = /^([A-Za-z0-9_-]+)=([A-Za-z0-9._-]+)(?::([a-z]+))?$/.exec(String(spec ?? '').trim());
  if (!m) throw new Error(`Bad --variant "${spec}". Use label=model or label=model:effort`);
  const [, label, model, effort] = m;
  if (label === 'saved') throw new Error('"saved" is reserved for the baseline\'s stored output');
  if (effort && !EFFORTS.includes(effort)) throw new Error(`Bad effort "${effort}" in --variant "${spec}" (${EFFORTS.join('|')})`);
  return { label, model, effort: effort ?? null };
}

/** Chat Completions request body for one job under one variant. */
export function requestBody(variant, job) {
  return {
    model: variant.model,
    ...(variant.effort ? { reasoning_effort: variant.effort } : {}),
    max_completion_tokens: TASK_BUDGETS[job.task],
    messages: job.messages,
  };
}

// ─── Jobs ──────────────────────────────────────────────────────────────────────

/**
 * One job = one prompt, run once per variant × repeat.
 * `expected` (when present) is a comparison point, NOT ground truth:
 * baseline articles passed gpt-4o-mini's filter (expected relevant), and
 * hand-written fixtures carry a human label.
 *
 * @param {object}   baseline  output of scripts/ai-baseline.js
 * @param {object[]} fixtures  [{ id, title, summary_raw, expected_relevant, note }]
 * @param {object}   opts      { tasks: string[], limit: { [task]: number }, namingExisting: 'project' | 'none' }
 *   namingExisting 'none' hides the project's current clusters from the naming
 *   prompt. Use it to compare naming quality: the baseline groups were mostly
 *   accepted (and often renamed) since, so with 'project' a careful model
 *   rightly answers "assign to existing" and there's nothing to compare.
 */
export function buildJobs(baseline, fixtures, { tasks = TASKS, limit = {}, namingExisting = 'project' } = {}) {
  if (!['project', 'none'].includes(namingExisting)) throw new Error(`namingExisting must be 'project' or 'none'`);
  const jobs = [];
  const want = (t) => tasks.includes(t);
  const cap = (t, list) => (Number.isInteger(limit[t]) ? list.slice(0, limit[t]) : list);

  const baselineArticles = (baseline.candidates ?? []).map((c) => ({
    itemId: `article:${c.id}`, title: c.input.title, summary_raw: c.input.summary_raw,
    expectedRelevant: true, saved: c.output, source: 'baseline',
  }));
  const fixtureArticles = (fixtures ?? []).map((f) => ({
    itemId: `fixture:${f.id}`, title: f.title, summary_raw: f.summary_raw,
    expectedRelevant: f.expected_relevant, saved: null, source: 'fixture', note: f.note ?? null,
  }));
  // --limit trims baseline articles only. The hand-labelled fixtures hold the
  // only expected-"0" cases, so they are always included.
  const articlesFor = (t) => [...cap(t, baselineArticles), ...fixtureArticles];

  if (want('relevance')) {
    for (const a of articlesFor('relevance')) {
      jobs.push({
        task: 'relevance', itemId: a.itemId, expected: a.expectedRelevant ? '1' : '0',
        context: { title: a.title, summary_raw: a.summary_raw, source: a.source, note: a.note },
        messages: [
          { role: 'system', content: RELEVANCE_SYSTEM_PROMPT },
          { role: 'user', content: scannerUserMessage(a.title, a.summary_raw) },
        ],
      });
    }
  }
  if (want('classify')) {
    for (const a of articlesFor('classify')) {
      jobs.push({
        task: 'classify', itemId: a.itemId, expected: a.expectedRelevant,
        baselineSteepled: a.saved?.steepled ?? null,
        saved: a.saved ? { relevant: true, steepled: a.saved.steepled, summary: a.saved.summary_ai } : null,
        context: { title: a.title, summary_raw: a.summary_raw, source: a.source, note: a.note },
        messages: [
          { role: 'system', content: CLASSIFY_SYSTEM_PROMPT },
          { role: 'user', content: scannerUserMessage(a.title, a.summary_raw) },
        ],
      });
    }
  }
  for (const p of baseline.projects ?? []) {
    if (want('naming')) {
      const groups = p.new_cluster_suggestions.filter((s) => s.inputs.length >= 2);
      for (const s of groups) {
        // An accepted suggestion became a cluster with (usually) this name;
        // leaving it in "existing clusters" would invite assign_to_existing.
        const own = String(s.output.name ?? '').trim().toLowerCase();
        const existing = namingExisting === 'none'
          ? []
          : p.existing_cluster_names.filter((n) => n.trim().toLowerCase() !== own);
        jobs.push({
          task: 'naming', itemId: `group:${s.id}`, existingClusterNames: existing,
          saved: { action: 'create_new', ...s.output },
          context: { project: p.name, question: p.context.question, inputs: s.inputs },
          messages: [{ role: 'user', content: buildClusterNamingPrompt(s.inputs, existing, p.context) }],
        });
      }
    }
    if (want('rationale')) {
      const usable = p.assignment_suggestions.filter((a) => a.inputs.length >= 1 && !a.cluster.deleted);
      for (const a of usable) {
        jobs.push({
          task: 'rationale', itemId: `assign:${a.id}`,
          saved: a.output.rationale ? { text: a.output.rationale } : null,
          context: { project: p.name, question: p.context.question, inputs: a.inputs, cluster: a.cluster },
          messages: [{ role: 'user', content: buildAssignmentRationalePrompt(a.inputs[0], a.cluster.name, a.cluster.description, p.context) }],
        });
      }
    }
  }
  // Per-task caps for naming/rationale apply across projects.
  const counts = {};
  return jobs.filter((j) => {
    if (j.task === 'relevance' || j.task === 'classify') return true;
    counts[j.task] = (counts[j.task] ?? 0) + 1;
    return !Number.isInteger(limit[j.task]) || counts[j.task] <= limit[j.task];
  });
}

// ─── Reply checks — mirror how production reads each reply ───────────────────

/**
 * Read with production's parser (parseRelevanceAnswer). `value` is what
 * api/scan.js would DO: '0' rejects, anything else — including an unreadable
 * reply — lets the article through (fail open). `parsed`/`schemaOk` say
 * whether the reply was readable; `exact` whether it was a bare 0/1.
 */
export function checkRelevance(content) {
  const text = (content ?? '').trim();
  const answer = parseRelevanceAnswer(text);
  return {
    parsed: answer !== null, schemaOk: answer !== null, empty: !text, exact: text === '0' || text === '1',
    value: answer === '0' ? '0' : '1',
    ...(answer === null && text ? { raw: text.slice(0, 80) } : {}),
  };
}

/** api/classify.js JSON.parses the reply directly (no fence stripping). */
export function checkClassify(content) {
  const text = (content ?? '').trim();
  if (!text) return { parsed: false, schemaOk: false, empty: true, value: null };
  let v;
  try { v = JSON.parse(text); } catch { return { parsed: false, schemaOk: false, empty: false, value: null, raw: text.slice(0, 120) }; }
  const problems = [];
  if (typeof v?.relevant !== 'boolean') problems.push('relevant not boolean');
  if (v?.relevant === true) {
    // More than 3 tags is fine (product decision 2026-12-18), even though the
    // prompt asks for 1-3; at least one known category is still required.
    if (!Array.isArray(v.steepled) || v.steepled.length < 1) problems.push('steepled empty');
    else if (v.steepled.some((s) => !STEEPLED.includes(s))) problems.push('unknown steepled value');
    if (typeof v.summary !== 'string' || !v.summary.trim()) problems.push('summary missing');
  }
  return {
    parsed: true, schemaOk: problems.length === 0, empty: false, problems,
    value: { relevant: v?.relevant ?? null, steepled: Array.isArray(v?.steepled) ? v.steepled : [], summary: v?.summary ?? null },
  };
}

/** compute-cluster-suggestions strips ``` fences, then JSON.parses. */
export function checkNaming(content, existingClusterNames = []) {
  const text = (content ?? '').trim();
  if (!text) return { parsed: false, schemaOk: false, empty: true, value: null };
  const json = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  let v;
  try { v = JSON.parse(json); } catch { return { parsed: false, schemaOk: false, empty: false, value: null, raw: text.slice(0, 120) }; }
  const problems = [];
  if (v?.action === 'assign_to_existing') {
    const known = existingClusterNames.some((n) => n.trim().toLowerCase() === String(v.cluster_name ?? '').trim().toLowerCase());
    if (!known) problems.push('assign_to_existing names an unknown cluster');
    return { parsed: true, schemaOk: problems.length === 0, empty: false, problems, value: { action: 'assign_to_existing', cluster_name: v.cluster_name ?? null } };
  }
  if (v?.action !== 'create_new') problems.push('action missing/unknown');
  for (const f of ['name', 'description', 'rationale']) if (typeof v?.[f] !== 'string' || !v[f].trim()) problems.push(`${f} missing`);
  if (!['trend', 'driver', 'tension'].includes(v?.subtype)) problems.push('subtype invalid');
  if (!['core', 'low'].includes(v?.relevance)) problems.push('relevance invalid');
  return {
    parsed: true, schemaOk: problems.length === 0, empty: false, problems,
    value: { action: 'create_new', name: v?.name ?? null, description: v?.description ?? null, subtype: v?.subtype ?? null, rationale: v?.rationale ?? null, relevance: v?.relevance ?? null },
  };
}

/** One sentence, ≤ 20 words requested; allow slack before calling it a miss. */
export function checkRationale(content) {
  const text = (content ?? '').trim();
  if (!text) return { parsed: false, schemaOk: false, empty: true, value: null };
  const words = text.split(/\s+/).length;
  const problems = [];
  if (words > 30) problems.push(`${words} words`);
  return { parsed: true, schemaOk: problems.length === 0, empty: false, problems, value: { text, words } };
}

export function checkReply(job, content) {
  switch (job.task) {
    case 'relevance': return checkRelevance(content);
    case 'classify': return checkClassify(content);
    case 'naming': return checkNaming(content, job.existingClusterNames);
    case 'rationale': return checkRationale(content);
    default: throw new Error(`unknown task ${job.task}`);
  }
}

// ─── Metrics ─────────────────────────────────────────────────────────────────

export function stockPhraseHits(text) {
  const t = String(text ?? '').toLowerCase();
  return STOCK_PHRASES.filter((p) => t.includes(p));
}

function percentile(sorted, p) {
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
}

function jaccard(a, b) {
  const A = new Set(a), B = new Set(b);
  if (!A.size && !B.size) return 1;
  let inter = 0;
  for (const x of A) if (B.has(x)) inter++;
  return inter / (A.size + B.size - inter);
}

/** A comparable "decision" per reply, used for repeat-consistency. */
function decisionKey(task, check) {
  if (!check.schemaOk || !check.value) return null;
  if (task === 'relevance') return check.value;
  if (task === 'classify') return `${check.value.relevant}|${[...check.value.steepled].sort().join(',')}`;
  if (task === 'naming') return `${check.value.action}|${check.value.subtype ?? check.value.cluster_name}`;
  return null; // rationale: free text — no meaningful "same decision"

}

/**
 * @param {object[]} results  { task, variant, itemId, repeat, ok(http), error?, latencyMs, usage?, check, expected? }
 * @returns {object[]} one row per task × variant
 */
export function summarize(results) {
  const groups = new Map();
  for (const r of results) {
    const k = `${r.task}\u0000${r.variant}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }
  const rows = [];
  for (const [k, rs] of groups) {
    const [task, variant] = k.split('\u0000');
    const answered = rs.filter((r) => r.ok);
    const lat = answered.map((r) => r.latencyMs).sort((a, b) => a - b);
    const byItem = new Map();
    for (const r of rs) {
      if (!byItem.has(r.itemId)) byItem.set(r.itemId, []);
      byItem.get(r.itemId).push(r);
    }
    let consistent = 0, multi = 0;
    for (const reps of byItem.values()) {
      if (reps.length < 2 || task === 'rationale') continue;
      multi++;
      const keys = reps.map((r) => (r.ok ? decisionKey(task, r.check) : null));
      if (keys[0] !== null && keys.every((x) => x === keys[0])) consistent++;
    }
    // Relevance is scored on what production would do (unreadable → let
    // through), so formatting failures count as misses, not exclusions.
    const withExpected = answered.filter((r) => r.expected !== undefined && (task === 'relevance' || r.check.schemaOk));
    const agree = withExpected.filter((r) => {
      if (task === 'relevance') return r.check.value === r.expected;
      if (task === 'classify') return r.check.value.relevant === r.expected;
      return false;
    }).length;
    const steepledJ = task === 'classify'
      ? answered.filter((r) => r.check.schemaOk && r.baselineSteepled && r.check.value.relevant).map((r) => jaccard(r.check.value.steepled, r.baselineSteepled))
      : [];
    // Classify replies that reject an article carry no summary; counting them
    // as zero-phrase prose would flatter models that reject more.
    const prose = answered.filter((r) => r.check.schemaOk && !(task === 'classify' && r.check.value.relevant !== true)).map((r) =>
      task === 'naming' ? `${r.check.value.description ?? ''} ${r.check.value.rationale ?? ''}`
      : task === 'classify' ? r.check.value.summary ?? ''
      : task === 'rationale' ? r.check.value.text : '');
    const stock = task === 'relevance' ? null
      : prose.length ? prose.reduce((n, t) => n + stockPhraseHits(t).length, 0) / prose.length : null;
    const sum = (f) => answered.reduce((n, r) => n + (f(r) ?? 0), 0);
    rows.push({
      task, variant,
      calls: rs.length,
      httpErrors: rs.length - answered.length,
      empty: answered.filter((r) => r.check.empty).length,
      parsedPct: answered.length ? answered.filter((r) => r.check.parsed).length / answered.length : null,
      schemaOkPct: answered.length ? answered.filter((r) => r.check.schemaOk).length / answered.length : null,
      consistencyPct: multi ? consistent / multi : null,
      expectedAgreePct: withExpected.length ? agree / withExpected.length : null,
      steepledJaccard: steepledJ.length ? steepledJ.reduce((a, b) => a + b, 0) / steepledJ.length : null,
      stockPhrasesPerReply: stock,
      latencyP50: percentile(lat, 0.5),
      latencyP95: percentile(lat, 0.95),
      completionTokens: sum((r) => r.usage?.completion_tokens),
      reasoningTokens: sum((r) => r.usage?.completion_tokens_details?.reasoning_tokens),
      promptTokens: sum((r) => r.usage?.prompt_tokens),
    });
  }
  return rows.sort((a, b) => TASKS.indexOf(a.task) - TASKS.indexOf(b.task) || a.variant.localeCompare(b.variant));
}

// ─── Blinding ────────────────────────────────────────────────────────────────

function hash32(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

/**
 * Deterministic per-item shuffle of variant labels → letters A, B, C…
 * Same seed + item gives the same order; different items get different orders.
 */
export function blindOrder(labels, itemId, seed) {
  const arr = [...labels];
  let s = hash32(`${seed}:${itemId}`) || 1;
  for (let i = arr.length - 1; i > 0; i--) {
    s = Math.imul(s ^ (s >>> 15), 2246822507) >>> 0;
    s = Math.imul(s ^ (s >>> 13), 3266489909) >>> 0;
    const j = s % (i + 1);
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr.map((label, i) => ({ letter: String.fromCharCode(65 + i), label }));
}
