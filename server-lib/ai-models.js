/**
 * ai-models — the one place that names which OpenAI chat model each AI job uses.
 *
 * Shared by Vercel functions (Node, `process.env`) and Supabase Edge Functions
 * (Deno, `Deno.env`); compute-cluster-suggestions already imports from
 * server-lib the same way. Swapping a model is an env-var change plus a
 * redeploy, not a code change in five files.
 *
 * Roles:
 *   fast      — high-volume, short-output calls: the scanner's relevance filter
 *               (api/scan.js), candidate classification/summaries
 *               (api/classify.js), and find-related-inputs categorisation.
 *   synthesis — practitioner-facing writing: cluster names, descriptions and
 *               rationales (compute-cluster-suggestions).
 *
 * Env vars (all optional):
 *   OPENAI_MODEL_FAST, OPENAI_MODEL_SYNTHESIS          — model id per role
 *   OPENAI_REASONING_FAST, OPENAI_REASONING_SYNTHESIS  — reasoning_effort per role
 *     (none | minimal | low | medium | high | omit). Unset is only allowed
 *     while the role is on its default model (gpt-4o-mini rejects the
 *     parameter, so nothing is sent). Overriding the model REQUIRES setting
 *     this too — newer models otherwise reason at their default (gpt-6-luna:
 *     medium) and empty small budgets; chatParams throws instead. "omit"
 *     sends nothing, for a non-reasoning model that rejects the parameter.
 * Defaults keep current behaviour. Call sites use chatParams(role), which
 * returns { model, reasoning_effort? } to spread into the request body.
 *
 * A swap has to be set in TWO places per environment (staging and prod):
 *   - Vercel env vars        → api/scan.js, api/classify.js
 *   - Supabase Edge secrets  → find-related-inputs, compute-cluster-suggestions
 * Setting only one leaves the other half on the default model. Edge Functions
 * bundle this module at deploy time, so changing THIS FILE needs a function
 * redeploy; changing only a secret does not.
 *
 * Callers send `max_completion_tokens`, not `max_tokens`: newer OpenAI models
 * reject `max_tokens`, and every model still accepts `max_completion_tokens`.
 * Reasoning models spend part of that budget on hidden reasoning, so a tiny
 * budget (scan relevance: MAX_COMPLETION_TOKENS in ai-prompts.js) can come back empty — check budgets when
 * testing a replacement model.

 *
 * Embeddings are deliberately NOT covered here: changing the embedding model
 * invalidates every stored vector, so it is a migration, not a config flip.
 */

export const DEFAULT_MODELS = Object.freeze({
  fast: 'gpt-4o-mini',
  synthesis: 'gpt-4o-mini',
});

const ENV_VARS = Object.freeze({
  fast: 'OPENAI_MODEL_FAST',
  synthesis: 'OPENAI_MODEL_SYNTHESIS',
});

const REASONING_ENV_VARS = Object.freeze({
  fast: 'OPENAI_REASONING_FAST',
  synthesis: 'OPENAI_REASONING_SYNTHESIS',
});

export const REASONING_EFFORTS = Object.freeze(['none', 'minimal', 'low', 'medium', 'high']);
// 'omit' = deliberately send no reasoning_effort (for a non-reasoning model
// that rejects the parameter). Distinct from unset, which is only allowed
// while the role is on its default model.
const OMIT = 'omit';

function readEnv(name) {
  const deno = globalThis.Deno;
  if (deno?.env?.get) return deno.env.get(name);
  return globalThis.process?.env?.[name];
}

/**
 * @param {'fast'|'synthesis'} role
 * @param {(name: string) => string|undefined} [getEnv]  injectable for tests
 * @returns {string} the model id to send to the OpenAI API
 */
export function chatModel(role, getEnv = readEnv) {
  if (!Object.hasOwn(DEFAULT_MODELS, role)) throw new Error(`chatModel: unknown role "${role}"`);
  const override = getEnv(ENV_VARS[role])?.trim();
  return override || DEFAULT_MODELS[role];
}

/**
 * Reasoning effort for a role, or null when unset (= don't send the parameter).
 * An unrecognised value throws rather than silently falling back: a typo here
 * would otherwise leave a reasoning model at its default effort.
 */
export function reasoningEffort(role, getEnv = readEnv) {
  if (!Object.hasOwn(DEFAULT_MODELS, role)) throw new Error(`reasoningEffort: unknown role "${role}"`);
  const raw = getEnv(REASONING_ENV_VARS[role])?.trim().toLowerCase();
  if (!raw) {
    // A newer model with no effort set reasons at its own default (gpt-6-luna:
    // medium), which empties small budgets — the relevance filter then fails
    // open on every article. Make that combination an error, not a footgun.
    const model = chatModel(role, getEnv);
    if (model !== DEFAULT_MODELS[role]) {
      throw new Error(
        `${ENV_VARS[role]}="${model}" needs ${REASONING_ENV_VARS[role]} set too ` +
        `(${REASONING_EFFORTS.join(' | ')}, or "${OMIT}" for a model without reasoning)`,
      );
    }
    return null;
  }
  if (raw === OMIT) return null;
  if (!REASONING_EFFORTS.includes(raw)) {
    throw new Error(`${REASONING_ENV_VARS[role]}="${raw}" is not one of ${[...REASONING_EFFORTS, OMIT].join(', ')}`);
  }
  return raw;
}

/** Request-body fields for a role: { model } plus reasoning_effort when configured. */
export function chatParams(role, getEnv = readEnv) {
  const effort = reasoningEffort(role, getEnv);
  return { model: chatModel(role, getEnv), ...(effort ? { reasoning_effort: effort } : {}) };
}
