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
 * Env vars (both optional): OPENAI_MODEL_FAST, OPENAI_MODEL_SYNTHESIS.
 * Defaults keep current behaviour.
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
  if (!(role in DEFAULT_MODELS)) throw new Error(`chatModel: unknown role "${role}"`);
  const override = getEnv(ENV_VARS[role])?.trim();
  return override || DEFAULT_MODELS[role];
}
