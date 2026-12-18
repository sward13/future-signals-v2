import { test } from 'node:test';
import assert from 'node:assert/strict';

import { chatModel, chatParams, reasoningEffort, DEFAULT_MODELS } from './ai-models.js';

const env = (vars) => (name) => vars[name];

test('defaults keep current behaviour (gpt-4o-mini) when no override is set', () => {
  assert.equal(chatModel('fast', env({})), 'gpt-4o-mini');
  assert.equal(chatModel('synthesis', env({})), 'gpt-4o-mini');
  assert.deepEqual(DEFAULT_MODELS, { fast: 'gpt-4o-mini', synthesis: 'gpt-4o-mini' });
});

test('each role reads its own env var', () => {
  const get = env({ OPENAI_MODEL_FAST: 'model-a', OPENAI_MODEL_SYNTHESIS: 'model-b', OPENAI_REASONING_FAST: 'none', OPENAI_REASONING_SYNTHESIS: 'none' });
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

test('chatParams omits reasoning_effort when unset (gpt-4o-mini rejects the parameter)', () => {
  assert.deepEqual(chatParams('fast', env({})), { model: 'gpt-4o-mini' });
  assert.equal('reasoning_effort' in chatParams('synthesis', env({})), false);
});

test('chatParams includes the configured reasoning effort per role', () => {
  const get = env({
    OPENAI_MODEL_FAST: 'gpt-6-luna', OPENAI_REASONING_FAST: 'none',
    OPENAI_MODEL_SYNTHESIS: 'gpt-6.2-sol', OPENAI_REASONING_SYNTHESIS: 'medium',
  });
  assert.deepEqual(chatParams('fast', get), { model: 'gpt-6-luna', reasoning_effort: 'none' });
  assert.deepEqual(chatParams('synthesis', get), { model: 'gpt-6.2-sol', reasoning_effort: 'medium' });
});

test('reasoning effort is trimmed and case-insensitive; blank means unset on the default model', () => {
  assert.equal(reasoningEffort('fast', env({ OPENAI_REASONING_FAST: ' None ' })), 'none');
  assert.equal(reasoningEffort('fast', env({ OPENAI_REASONING_FAST: '  ' })), null);
});

test('overriding the model without a reasoning effort throws (would empty small budgets)', () => {
  assert.throws(() => chatParams('fast', env({ OPENAI_MODEL_FAST: 'gpt-6-luna' })), /OPENAI_MODEL_FAST="gpt-6-luna" needs OPENAI_REASONING_FAST/);
  // Explicitly naming the default model is still fine without an effort.
  assert.deepEqual(chatParams('fast', env({ OPENAI_MODEL_FAST: 'gpt-4o-mini' })), { model: 'gpt-4o-mini' });
});

test('"omit" deliberately sends no reasoning_effort for an overridden model', () => {
  assert.deepEqual(
    chatParams('synthesis', env({ OPENAI_MODEL_SYNTHESIS: 'some-non-reasoning-model', OPENAI_REASONING_SYNTHESIS: 'omit' })),
    { model: 'some-non-reasoning-model' },
  );
});

test('an unrecognised reasoning effort throws instead of silently using the model default', () => {
  assert.throws(() => reasoningEffort('fast', env({ OPENAI_REASONING_FAST: 'off' })), /OPENAI_REASONING_FAST="off"/);
  assert.throws(() => chatParams('synthesis', env({ OPENAI_REASONING_SYNTHESIS: 'max' })), /not one of/);
  assert.throws(() => reasoningEffort('toString', env({})), /unknown role/);
});
