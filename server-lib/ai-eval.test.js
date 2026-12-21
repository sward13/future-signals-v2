import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  parseVariant, requestBody, buildJobs, checkRelevance, checkClassify, checkNaming,
  checkRationale, summarize, blindOrder, stockPhraseHits, TASK_BUDGETS,
} from './ai-eval.js';
import { buildReviewHtml, pickReply } from './ai-eval-report.js';

test('parseVariant reads label=model[:effort] and rejects bad input', () => {
  assert.deepEqual(parseVariant('luna=gpt-6-luna:none'), { label: 'luna', model: 'gpt-6-luna', effort: 'none' });
  assert.deepEqual(parseVariant('mini=gpt-4o-mini'), { label: 'mini', model: 'gpt-4o-mini', effort: null });
  assert.throws(() => parseVariant('luna=gpt-6-luna:max'), /Bad effort/);
  assert.throws(() => parseVariant('nolabel'), /Bad --variant/);
  assert.throws(() => parseVariant('saved=gpt-4o-mini'), /reserved/);
});

test('requestBody mirrors production: budget per task, reasoning_effort only when set', () => {
  const job = { task: 'relevance', messages: [{ role: 'user', content: 'x' }] };
  assert.deepEqual(requestBody({ model: 'gpt-4o-mini', effort: null }, job),
    { model: 'gpt-4o-mini', max_completion_tokens: 16, messages: job.messages });
  assert.equal(requestBody({ model: 'gpt-6-luna', effort: 'none' }, job).reasoning_effort, 'none');
  assert.deepEqual(TASK_BUDGETS, { relevance: 16, classify: 300, naming: 512, rationale: 128 });
});

test('checkRelevance reads replies like production and reports what scan would do', () => {
  assert.equal(checkRelevance('1').value, '1');
  assert.deepEqual([checkRelevance(' 0\n').value, checkRelevance(' 0\n').exact], ['0', true]);
  for (const r of ['0.', '**0**', '0 - commercial', '"0"']) {
    assert.equal(checkRelevance(r).value, '0', r);
    assert.equal(checkRelevance(r).exact, false, r);
  }
  assert.equal(checkRelevance('10').schemaOk, false);
  assert.equal(checkRelevance('').empty, true);
  // Unreadable → scan fails open, so the decision is "let through".
  assert.deepEqual([checkRelevance('Yes').schemaOk, checkRelevance('Yes').value], [false, '1']);
});

test('checkClassify parses like production (no fence stripping) and validates the schema', () => {
  const ok = checkClassify('{"relevant":true,"steepled":["Social","Economic"],"summary":"S"}');
  assert.equal(ok.schemaOk, true);
  assert.deepEqual(ok.value.steepled, ['Social', 'Economic']);
  assert.equal(checkClassify('{"relevant": false}').schemaOk, true);
  assert.equal(checkClassify('```json\n{"relevant":false}\n```').parsed, false);
  assert.deepEqual(checkClassify('{"relevant":true,"steepled":["Vibes"],"summary":"S"}').problems, ['unknown steepled value']);
  assert.deepEqual(checkClassify('{"relevant":true,"steepled":[],"summary":""}').problems, ['steepled empty', 'summary missing']);
  assert.equal(checkClassify('{"relevant":true,"steepled":["Social","Legal","Political","Economic"],"summary":"S"}').schemaOk, true, '4+ tags allowed');
});

test('checkNaming strips fences like production and validates both actions', () => {
  const good = '```json\n{"action":"create_new","name":"N","description":"D","subtype":"tension","rationale":"R","relevance":"core"}\n```';
  assert.equal(checkNaming(good).schemaOk, true);
  assert.deepEqual(checkNaming('{"action":"create_new","name":"N","description":"D","subtype":"Trend","rationale":"R","relevance":"core"}').problems, ['subtype invalid']);
  assert.equal(checkNaming('{"action":"assign_to_existing","cluster_name":"grid strain"}', ['Grid Strain']).schemaOk, true);
  assert.equal(checkNaming('{"action":"assign_to_existing","cluster_name":"Nope"}', ['Grid Strain']).schemaOk, false);
});

test('checkRationale allows slack over 20 words but flags long replies', () => {
  assert.equal(checkRationale('Short and to the point.').schemaOk, true);
  assert.equal(checkRationale(Array(35).fill('word').join(' ')).schemaOk, false);
});

const BASELINE = {
  candidates: [{ id: 'k1', input: { title: 'T', summary_raw: 'R' }, output: { summary_ai: 'S', steepled: ['Social'] } }],
  projects: [{
    name: 'P', context: { question: 'Q?', focus: null, domains: [], custom_domain: null, scope_in: [], scope_out: [] },
    existing_cluster_names: ['Accepted Name', 'Other Cluster'],
    new_cluster_suggestions: [
      { id: 's1', output: { name: 'Accepted name', description: 'D', subtype: 'trend', rationale: null, relevance: 'core' }, inputs: [{ id: 'i1', name: 'a' }, { id: 'i2', name: 'b' }] },
      { id: 's2', output: { name: 'Too small' }, inputs: [{ id: 'i3', name: 'c' }] },
    ],
    assignment_suggestions: [
      { id: 'a1', cluster: { id: 'c1', name: 'Other Cluster', description: null }, output: { rationale: 'because' }, inputs: [{ id: 'i4', name: 'd' }] },
      { id: 'a2', cluster: { id: 'cX', name: 'Gone', deleted: true }, output: { rationale: null }, inputs: [{ id: 'i5', name: 'e' }] },
    ],
  }],
};
const FIXTURES = [{ id: 'promo', title: 'Promo', summary_raw: '40% off', expected_relevant: false }];

test('buildJobs: articles + fixtures, usable groups only, own cluster name excluded', () => {
  const jobs = buildJobs(BASELINE, FIXTURES);
  const by = (t) => jobs.filter((j) => j.task === t);
  assert.deepEqual(by('relevance').map((j) => [j.itemId, j.expected]), [['article:k1', '1'], ['fixture:promo', '0']]);
  assert.deepEqual(by('classify').map((j) => j.expected), [true, false]);
  assert.deepEqual(by('classify')[0].baselineSteepled, ['Social']);
  assert.deepEqual(by('naming').map((j) => j.itemId), ['group:s1']);
  assert.deepEqual(by('naming')[0].existingClusterNames, ['Other Cluster']);
  assert.ok(!by('naming')[0].messages[0].content.includes('Accepted Name'));
  assert.deepEqual(by('rationale').map((j) => j.itemId), ['assign:a1']);
});

test('buildJobs namingExisting none hides the project clusters from the naming prompt', () => {
  const [job] = buildJobs(BASELINE, FIXTURES, { tasks: ['naming'], namingExisting: 'none' });
  assert.deepEqual(job.existingClusterNames, []);
  assert.match(job.messages[0].content, /meaningfully distinct from all of these:\n\(none\)\n/);
  assert.throws(() => buildJobs(BASELINE, FIXTURES, { namingExisting: 'some' }), /namingExisting/);
});

test('buildJobs honours task selection; limits trim baseline articles but never the fixtures', () => {
  const twoArticles = { ...BASELINE, candidates: [...BASELINE.candidates, { id: 'k2', input: { title: 'T2' }, output: {} }] };
  const jobs = buildJobs(twoArticles, FIXTURES, { tasks: ['relevance'], limit: { relevance: 1 } });
  assert.deepEqual(jobs.map((j) => j.itemId), ['article:k1', 'fixture:promo']);
});

const r = (over) => ({ task: 'relevance', itemId: 'x', variant: 'm', repeat: 1, ok: true, latencyMs: 100, usage: { prompt_tokens: 10, completion_tokens: 1 }, check: checkRelevance('1'), expected: '1', ...over });

test('summarize: validity, empties, HTTP errors, repeat consistency, agreement', () => {
  const rows = summarize([
    r({ repeat: 1 }), r({ repeat: 2 }), r({ repeat: 3, check: checkRelevance('0') }),
    r({ itemId: 'y', repeat: 1, check: checkRelevance('') }),
    r({ itemId: 'y', repeat: 2, ok: false, error: 'HTTP 400', latencyMs: null, usage: null, check: { parsed: false, schemaOk: false, empty: false, value: null } }),
    r({ itemId: 'z', repeat: 1, usage: { completion_tokens: 1, completion_tokens_details: { reasoning_tokens: 7 } } }),
  ]);
  // agreement now includes y's unreadable reply (scan would let it through → '1' = agrees)
  assert.equal(rows.length, 1);
  const row = rows[0];
  assert.equal(row.calls, 6);
  assert.equal(row.httpErrors, 1);
  assert.equal(row.empty, 1);
  assert.equal(row.schemaOkPct, 4 / 5);
  assert.equal(row.consistencyPct, 0);            // x flips 1→0; y has an empty + error
  assert.equal(row.expectedAgreePct, 4 / 5);      // x:1,1,0 + y:(unreadable→1) + z:1
  assert.equal(row.reasoningTokens, 7);
});

test('summarize: STEEPLED overlap and stock phrases for classify', () => {
  const [row] = summarize([{
    task: 'classify', itemId: 'a', variant: 'm', repeat: 1, ok: true, latencyMs: 1, usage: null, expected: true,
    baselineSteepled: ['Social', 'Economic'],
    check: checkClassify('{"relevant":true,"steepled":["Social"],"summary":"This highlights a growing shift."}'),
  }]);
  assert.equal(row.steepledJaccard, 0.5);
  assert.equal(row.stockPhrasesPerReply, 3);
});

test('summarize: classify rejections (no summary) are left out of the stock-phrase rate', () => {
  const base = { task: 'classify', variant: 'm', repeat: 1, ok: true, latencyMs: 1, usage: null };
  const [row] = summarize([
    { ...base, itemId: 'a', check: checkClassify('{"relevant":true,"steepled":["Social"],"summary":"A growing shift."}') },
    { ...base, itemId: 'b', check: checkClassify('{"relevant":false}') },
  ]);
  assert.equal(row.stockPhrasesPerReply, 2);
  assert.deepEqual(stockPhraseHits('A significant SHIFT'), ['shift', 'significant']);
});

test('summarize: an unreadable reply to an expected-0 case counts as a miss, not an exclusion', () => {
  const [row] = summarize([r({ expected: '0', check: checkRelevance('nope') }), r({ itemId: 'b', expected: '0', check: checkRelevance('0') })]);
  assert.equal(row.expectedAgreePct, 1 / 2);
});

test('summarize: rationale repeat-consistency is not reported', () => {
  const base = { task: 'rationale', itemId: 'a', variant: 'm', ok: true, latencyMs: 1, usage: null };
  const [row] = summarize([{ ...base, repeat: 1, check: checkRationale('One.') }, { ...base, repeat: 2, check: checkRationale('Two.') }]);
  assert.equal(row.consistencyPct, null);
});

test('blindOrder is deterministic per item and a permutation of the labels', () => {
  const labels = ['a', 'b', 'c', 'saved'];
  const o1 = blindOrder(labels, 'item1', 'seed');
  assert.deepEqual(o1, blindOrder(labels, 'item1', 'seed'));
  assert.deepEqual(o1.map((x) => x.letter), ['A', 'B', 'C', 'D']);
  assert.deepEqual(o1.map((x) => x.label).sort(), [...labels].sort());
  const orders = new Set(Array.from({ length: 20 }, (_, i) => blindOrder(labels, `item${i}`, 'seed').map((x) => x.label).join()));
  assert.ok(orders.size > 1, 'different items should get different orders');
});

test('review page escapes content, includes saved output blind, and hides the key until reveal', () => {
  const jobs = buildJobs(BASELINE, FIXTURES, { tasks: ['naming'] });
  const evil = '{"action":"create_new","name":"<script>alert(1)</script>","description":"D","subtype":"trend","rationale":"R","relevance":"core"}';
  const results = [{ task: 'naming', itemId: 'group:s1', variant: 'luna', repeat: 1, ok: true, latencyMs: 5, check: checkNaming(evil) }];
  const html = buildReviewHtml({ jobs, results, variants: [{ label: 'luna', model: 'gpt-6-luna', effort: 'none' }], summary: summarize(results), meta: { runId: 'r1', seed: 's', repeats: 1, createdAt: 'now' } });
  assert.ok(!html.includes('<script>alert(1)</script>'));
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(html.includes('Accepted name'), 'saved baseline output shown as a candidate');
  assert.match(html, /#key\{display:none\}/);
  const cards = html.slice(html.indexOf('<section>'), html.indexOf('<section id="key">'));
  assert.ok(!cards.includes('luna') && !cards.includes('saved'), 'no model labels in the card markup');
  assert.equal(pickReply(results, 'naming', 'group:s1', 'luna').variant, 'luna');
});
