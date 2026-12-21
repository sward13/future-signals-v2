import { test } from 'node:test';
import assert from 'node:assert/strict';

import { buildBaseline, projectRefFromUrl, referencedInputIds, BASELINE_VERSION } from './ai-baseline.js';

test('projectRefFromUrl extracts the ref and rejects anything else', () => {
  assert.equal(projectRefFromUrl('https://abc123.supabase.co'), 'abc123');
  assert.equal(projectRefFromUrl('https://abc123.supabase.co/'), 'abc123');
  assert.equal(projectRefFromUrl('http://abc123.supabase.co'), null);
  assert.equal(projectRefFromUrl('https://evil.com/abc123.supabase.co'), null);
  assert.equal(projectRefFromUrl(undefined), null);
});

test('referencedInputIds dedupes across suggestions, keeping first-seen order', () => {
  assert.deepEqual(
    referencedInputIds([{ input_ids: ['a', 'b'] }, { input_ids: ['b', 'c'] }, { input_ids: null }]),
    ['a', 'b', 'c'],
  );
});

const P = { id: 'p1', name: 'Data centers', question: 'Q?', focus: 'F', domains: ['Tech'], custom_domain: null, scope_in: ['grid'], scope_out: null };

test('buildBaseline embeds project context, members and original output', () => {
  const b = buildBaseline({
    projects: [P],
    clusters: [{ id: 'c1', project_id: 'p1', name: 'Grid strain', description: 'd' }],
    suggestions: [
      { id: 's1', project_id: 'p1', type: 'new_cluster', status: 'pending', name: 'N', description: 'D', subtype: 'trend', rationale: 'R', relevance: 'core', input_ids: ['i1', 'i2'] },
      { id: 's2', project_id: 'p1', type: 'assignment', status: 'accepted', name: 'Grid strain', target_cluster_id: 'c1', rationale: 'because', confidence: 'high', input_ids: ['i3'] },
    ],
    inputs: [
      { id: 'i1', name: 'one', description: 'x' },
      { id: 'i2', name: 'two', description: null },
      { id: 'i3', name: 'three', description: 'z' },
    ],
    candidates: [{ id: 'k1', title: 'T', summary_raw: 'raw', summary_ai: 'ai', steepled: ['Social'], ingested_at: '2026-12-01' }],
    meta: { exportedAt: 'now', sourceRef: 'ref', assumedModel: 'gpt-4o-mini' },
  });

  assert.equal(b.version, BASELINE_VERSION);
  assert.deepEqual(b.counts, { projects: 1, new_cluster_suggestions: 1, assignment_suggestions: 1, candidates: 1 });
  const p = b.projects[0];
  assert.deepEqual(p.context.scope_out, []);
  assert.deepEqual(p.existing_cluster_names, ['Grid strain']);
  assert.deepEqual(p.new_cluster_suggestions[0].output, { name: 'N', description: 'D', subtype: 'trend', rationale: 'R', relevance: 'core' });
  assert.deepEqual(p.new_cluster_suggestions[0].inputs.map((i) => i.name), ['one', 'two']);
  assert.equal(p.assignment_suggestions[0].cluster.name, 'Grid strain');
  assert.equal(p.assignment_suggestions[0].output.rationale, 'because');
  assert.deepEqual(b.candidates[0].output, { summary_ai: 'ai', steepled: ['Social'] });
  assert.deepEqual(b.meta.missing_input_ids, []);
});

test('suggestions are scoped to their own project', () => {
  const b = buildBaseline({
    projects: [P, { ...P, id: 'p2', name: 'Other' }],
    clusters: [],
    suggestions: [{ id: 's1', project_id: 'p2', type: 'new_cluster', name: 'N', input_ids: [] }],
    inputs: [], candidates: [], meta: {},
  });
  assert.equal(b.projects[0].new_cluster_suggestions.length, 0);
  assert.equal(b.projects[1].new_cluster_suggestions.length, 1);
});

test('deleted inputs and clusters are recorded, not thrown on', () => {
  const b = buildBaseline({
    projects: [P],
    clusters: [],
    suggestions: [
      { id: 's1', project_id: 'p1', type: 'new_cluster', name: 'N', input_ids: ['gone', 'i1'] },
      { id: 's2', project_id: 'p1', type: 'assignment', name: 'Old cluster', target_cluster_id: 'cX', input_ids: ['i1'] },
    ],
    inputs: [{ id: 'i1', name: 'one' }],
    candidates: [], meta: {},
  });
  assert.deepEqual(b.projects[0].new_cluster_suggestions[0].inputs.map((i) => i.id), ['i1']);
  assert.deepEqual(b.meta.missing_input_ids, ['gone']);
  assert.deepEqual(b.projects[0].assignment_suggestions[0].cluster, { id: 'cX', name: 'Old cluster', description: null, deleted: true });
});
