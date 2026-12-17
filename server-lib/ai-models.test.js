import { test } from 'node:test';
import assert from 'node:assert/strict';

import { chatModel, DEFAULT_MODELS } from './ai-models.js';

const env = (vars) => (name) => vars[name];

test('defaults keep current behaviour (gpt-4o-mini) when no override is set', () => {
  assert.equal(chatModel('fast', env({})), 'gpt-4o-mini');
  assert.equal(chatModel('synthesis', env({})), 'gpt-4o-mini');
  assert.deepEqual(DEFAULT_MODELS, { fast: 'gpt-4o-mini', synthesis: 'gpt-4o-mini' });
});

test('each role reads its own env var', () => {
  const get = env({ OPENAI_MODEL_FAST: 'model-a', OPENAI_MODEL_SYNTHESIS: 'model-b' });
  assert.equal(chatModel('fast', get), 'model-a');
  assert.equal(chatModel('synthesis', get), 'model-b');
});

test('blank or whitespace override falls back to the default', () => {
  assert.equal(chatModel('fast', env({ OPENAI_MODEL_FAST: '' })), 'gpt-4o-mini');
  assert.equal(chatModel('fast', env({ OPENAI_MODEL_FAST: '   ' })), 'gpt-4o-mini');
});

test('override is trimmed', () => {
  assert.equal(chatModel('synthesis', env({ OPENAI_MODEL_SYNTHESIS: ' model-b \n' })), 'model-b');
});

test('unknown role throws instead of silently picking a model', () => {
  assert.throws(() => chatModel('reasoning', env({})), /unknown role/);
});

test('default reader uses process.env under Node', () => {
  const prev = process.env.OPENAI_MODEL_FAST;
  process.env.OPENAI_MODEL_FAST = 'from-process-env';
  try {
    assert.equal(chatModel('fast'), 'from-process-env');
  } finally {
    if (prev === undefined) delete process.env.OPENAI_MODEL_FAST;
    else process.env.OPENAI_MODEL_FAST = prev;
  }
});

test('inherited Object.prototype names are not accepted as roles', () => {
  for (const role of ['toString', 'constructor', 'hasOwnProperty', '__proto__']) {
    assert.throws(() => chatModel(role, env({})), /unknown role/, role);
  }
});
