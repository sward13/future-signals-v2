import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import * as P from './ai-prompts.js';

// The prompts were moved here verbatim from api/scan.js, api/classify.js and
// compute-cluster-suggestions on 2026-12-17 (checked byte-for-byte at the time).
// These hashes pin the text: if one fails, a production prompt changed. That
// must be deliberate — evaluate it with scripts/ai-eval.js, then update the hash.
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 16);
const PROJECT = { question: 'Q?', focus: 'F', domains: ['Tech'], custom_domain: 'X', scope_in: ['a', 'b'], scope_out: ['c'] };

test('production prompt text is pinned', () => {
  assert.equal(sha(P.RELEVANCE_SYSTEM_PROMPT), 'e7ebed106fc3c954', 'relevance prompt changed');
  assert.equal(sha(P.CLASSIFY_SYSTEM_PROMPT), '78ba5df137c62b8f', 'classify prompt changed');
  assert.equal(
    sha(P.buildClusterNamingPrompt([{ name: 'One', description: 'd1' }, { name: 'Two', description: null }], ['A', 'B'], PROJECT)),
    'a5d365236941ade3', 'cluster naming prompt changed',
  );
  assert.equal(
    sha(P.buildAssignmentRationalePrompt({ name: 'In', description: 'desc' }, 'C', 'cd', PROJECT)),
    'fdb9fc4d7a3cff69', 'assignment rationale prompt changed',
  );
});

test('formatProjectContext combines domains + custom domain and appends scope', () => {
  assert.equal(
    P.formatProjectContext(PROJECT),
    'This is for a foresight project investigating: "Q?"\nFocus: F\nDomain: Tech, X\nIn scope: a, b\nOut of scope (exclude): c',
  );
  assert.equal(
    P.formatProjectContext({ question: null, focus: null, domains: [], custom_domain: null, scope_in: null, scope_out: null }),
    'This is for a foresight project investigating: "Not specified"',
  );
});

test('naming prompt lists inputs and existing clusters, with "(none)" when empty', () => {
  const p = P.buildClusterNamingPrompt([{ name: 'One', description: 'd1' }, { name: 'Two', description: null }], [], PROJECT);
  assert.match(p, /\n- One: d1\n- Two\n/);
  assert.match(p, /meaningfully distinct from all of these:\n\(none\)\n/);
});

test('scannerUserMessage matches the old inline format', () => {
  assert.equal(P.scannerUserMessage('T', 'body'), 'T\n\nbody');
  assert.equal(P.scannerUserMessage('T', null), 'T');
});

test('classify prompt lists all eight STEEPLED categories', () => {
  assert.equal(P.STEEPLED.length, 8);
  for (const c of P.STEEPLED) assert.ok(P.CLASSIFY_SYSTEM_PROMPT.includes(c), c);
});

test('parseRelevanceAnswer takes a leading standalone 0/1 and rejects anything else', () => {
  for (const [input, want] of [['0', '0'], ['1', '1'], [' 1\n', '1'], ['0.', '0'], ['**0**', '0'], ['"1"', '1'], ['0 - commercial', '0'],
    ['10', null], ['01', null], ['Yes', null], ['', null], [null, null], ['The answer is 0', null]]) {
    assert.equal(P.parseRelevanceAnswer(input), want, JSON.stringify(input));
  }
});
