/**
 * ai-prompts — the production prompts for every OpenAI chat call, in one place.
 *
 * Imported by the call sites (api/scan.js, api/classify.js,
 * supabase/functions/compute-cluster-suggestions) AND by the model evaluation
 * runner (scripts/ai-eval.js), so an evaluation always measures exactly what
 * the app sends. Moved here verbatim from those files on 2026-12-17 — the
 * text is unchanged; ai-prompts.test.js pins it.
 *
 * Prompt rewrites (e.g. the planned interpretive cluster-synthesis prompt)
 * should be added as new, separately named builders here, so the evaluation
 * can run old and new side by side before the call site switches.
 */

/**
 * Output budget (max_completion_tokens) per prompt — the single source for the
 * call sites AND the evaluation runner, so they can't drift.
 *
 * relevance was 1 (enough for gpt-4o-mini's one-character answer). gpt-6-luna
 * and gpt-6.1-terra reject a 1-token budget outright (HTTP 400 "max_tokens or
 * model output limit was reached" — found by the 2026-12-17 eval trial run),
 * which scan.js would fail open on, disabling the filter. 16 leaves room for
 * the answer plus end-of-message tokens; the answer is still read as an exact
 * "0"/"1" after trimming.
 */
export const MAX_COMPLETION_TOKENS = Object.freeze({
  relevance: 16,
  classify: 300,
  clusterNaming: 512,
  assignmentRationale: 128,
});

export const STEEPLED = [
  'Social', 'Technological', 'Economic', 'Environmental',
  'Political', 'Legal', 'Ethical', 'Demographic'
];

// api/scan.js — per-article relevance gate. Expects exactly "1" or "0".
export const RELEVANCE_SYSTEM_PROMPT =
  'You are a filter for a strategic foresight platform. Return 1 if this item is relevant ' +
  'to strategic foresight — evidence of structural change in society, technology, economics, ' +
  'policy, environment, or culture that a professional analyst would track. Return 0 if it is ' +
  'commercial content (deals, discounts, promo codes, product roundups, gift guides, sponsored ' +
  'content, advertisements, or product reviews). Return only 1 or 0. No other output.';

// api/classify.js — summary + STEEPLED tags, with a second relevance check.
export const CLASSIFY_SYSTEM_PROMPT = `You are a strategic foresight analyst. Given a news item, first determine whether it is relevant to strategic foresight — evidence of structural change in society, technology, economics, policy, environment, or culture that a professional analyst would track.

If it is NOT relevant (commercial content, deals, product promotions, sponsored content, lifestyle content with no structural implications): return exactly: {"relevant": false}

If it IS relevant, return JSON with three fields:
- "relevant": true
- "steepled": array of 1-3 categories from [${STEEPLED.join(', ')}]
- "summary": 2-3 sentence summary focusing on future implications

Return only valid JSON, no markdown.`;

/**
 * Reads a relevance reply the way api/scan.js acts on it. With a 16-token
 * budget a model can add punctuation or a few words ("0.", "**0**",
 * "0 - commercial"), so take the first 0/1 digit standing on its own at the
 * start, ignoring leading non-word characters. Returns '0', '1', or null
 * (unreadable — scan fails open on null, but counts it).
 */
export function parseRelevanceAnswer(content) {
  const m = /^\W*([01])(?![0-9])/.exec(String(content ?? '').trim());
  return m ? m[1] : null;
}

/** User message for both scanner calls. */
export function scannerUserMessage(title, summaryRaw) {
  return `${title}\n\n${summaryRaw || ''}`.trim();
}

// ─── Cluster suggestions (compute-cluster-suggestions) ───────────────────────

/**
 * @param {{ question: string|null, focus: string|null, scope_in: string[]|null, scope_out: string[]|null }} project
 */
export function formatScopeLines(project) {
  const lines = [];
  if (project.scope_in?.length) lines.push(`In scope: ${project.scope_in.join(", ")}`);
  if (project.scope_out?.length) lines.push(`Out of scope (exclude): ${project.scope_out.join(", ")}`);
  return lines.length ? "\n" + lines.join("\n") : "";
}

// Combines every selected predefined domain with the freeform custom domain
// (a project can have several predefined domains since
// 20260817120000_project_domains_multiselect.sql).
export function formatProjectContext(project) {
  const domainList = [...(project.domains ?? []), ...(project.custom_domain ? [project.custom_domain] : [])];
  const lines = [
    `This is for a foresight project investigating: "${project.question ?? "Not specified"}"`,
  ];
  if (project.focus) lines.push(`Focus: ${project.focus}`);
  if (domainList.length) lines.push(`Domain: ${domainList.join(", ")}`);
  return lines.join("\n") + formatScopeLines(project);
}

/**
 * Naming prompt for one similarity group. Expects JSON back:
 * { action: "create_new", name, description, subtype, rationale, relevance }
 * or { action: "assign_to_existing", cluster_name }.
 * @param {{ name: string, description: string|null }[]} inputs
 * @param {string[]} existingClusterNames
 */
export function buildClusterNamingPrompt(inputs, existingClusterNames, project) {
  const inputList = inputs
    .map((i) => `- ${i.name}${i.description ? `: ${i.description}` : ""}`)
    .join("\n");

  const existingNames = existingClusterNames.length > 0
    ? existingClusterNames.join("\n")
    : "(none)";

  return `You are helping a strategic foresight practitioner identify patterns in a group of signals.
The following inputs have been grouped together by semantic similarity.

## Project context

${formatProjectContext(project)}

Every cluster you propose must be interpreted against this project's actual question and scope — not just the topic area implied by its domain. A group of inputs can share a domain (e.g. they're all "AI" news) without having any real bearing on what this project is investigating.

## Grouped inputs

${inputList}

Existing clusters in this project — your suggested name must be clearly and meaningfully distinct from all of these:
${existingNames}

If the inputs you've been given are better described as belonging to one of the existing clusters above rather than forming a genuinely new pattern, respond with:
{ "action": "assign_to_existing", "cluster_name": "<name of the existing cluster>" }

Otherwise, suggest a new cluster:
{ "action": "create_new", "name": "...", "description": "...", "subtype": "trend" | "driver" | "tension", "rationale": "...", "relevance": "core" | "low" }

Return JSON only with no preamble.

Rules for "create_new":
- subtype 'trend' = an emerging pattern or direction of change
- subtype 'driver' = a structural force shaping the future
- subtype 'tension' = competing dynamics creating uncertainty or friction

Relevance check — decide this before naming:
- Set "relevance": "core" only if the group connects to the project's key question or its "In scope" items in a substantive way — not merely by sharing the project's broad domain.
- Set "relevance": "low" if the group's only real connection to the project is generic domain overlap (e.g. it's relevant only because the project's domain is "Technology & AI" and these inputs happen to also be about AI, with no material tie to the actual question or "In scope" items).
- Treat anything matching an "Out of scope" line as a strong signal to set "relevance": "low", even if it otherwise resembles a coherent pattern.
- A "low" relevance cluster still gets a name and description (still describe the real pattern in the inputs) — it is deprioritized in the UI, not discarded. Do not force a group into "core" just to make it sound more important than it is.

For "rationale" (1–3 sentences):
- If relevance is "core": explain what these inputs have in common thematically, describe what pattern or dynamic they point to together, and explain why they form a meaningful cluster rather than a coincidental grouping.
- If relevance is "low": state plainly, in one sentence, why this pattern doesn't materially bear on the project's actual question or scope (e.g. "This is a general AI-industry pattern that doesn't touch data-center infrastructure, demand, or the other scope_in items this project tracks.").
- Write in the voice of a strategic foresight analyst. Reference the content of the inputs, not statistical similarity. Do not mention embeddings, cosine similarity, or any mathematical concepts.

Naming rules — this is the most important part:
- Names must describe what the force is DOING, not just what it IS
- Use the format "[Subject] is/are [verb phrase]" or "[Subject] [verb]s [object]"
- Avoid flat category labels, noun phrases, and abstract titles

Good examples (use this style):
- "Regulatory pressure is constraining AI deployment timelines"
- "Consumer demand is accelerating EV infrastructure buildout"
- "Tactile interfaces are converging toward standardised interaction norms"
- "Institutional trust is eroding faster than alternatives emerge"
- "Remote work norms are fragmenting urban commercial real estate demand"

Bad examples (never use this style):
- "AI Regulation" (noun label — says nothing about what is happening)
- "EV Market Trends" (vague category with no direction or force)
- "Fluid dynamics of tactile interaction" (abstract and passive)
- "Digital Transformation" (cliché with no specificity)`;
}

/** One-sentence "why this input belongs in this cluster" prompt. */
export function buildAssignmentRationalePrompt(input, clusterName, clusterDescription, project) {
  const clusterLine = clusterDescription
    ? `Cluster: ${clusterName} — ${clusterDescription}`
    : `Cluster: ${clusterName}`;

  return `You are a strategic foresight analyst. In one sentence, explain why the following input belongs in the given cluster.

## Project context

${formatProjectContext(project)}

Frame the rationale against what this project is actually investigating, not just the surface-level topic the input and cluster happen to share.

Reference the content and theme of both — what they share, what dynamic connects them. Do not mention embeddings, similarity scores, or any mathematical concepts. Write as if explaining a judgment call to a colleague.

Input: ${input.name}${input.description ? ` — ${input.description}` : ""}
${clusterLine}

Respond with a single sentence of no more than 20 words. No preamble.`;
}
