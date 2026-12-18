/**
 * ai-baseline — pure shaping logic for scripts/ai-baseline.js.
 *
 * Builds a self-contained snapshot of AI output the app already produced, so a
 * replacement chat model (gpt-4o-mini retires 2027-01-14) and later prompt
 * rewrites can be judged side by side against the same inputs. Everything the
 * comparison needs is embedded: the project context the prompts saw, each
 * suggestion's member inputs (title + description), and the original output.
 *
 * No I/O here — the script does the (read-only) fetching.
 */

export const BASELINE_VERSION = 1;

/** Supabase project ref from a URL like https://<ref>.supabase.co */
export function projectRefFromUrl(url) {
  const m = /^https:\/\/([a-z0-9]+)\.supabase\.co\/?$/.exec(String(url ?? '').trim());
  return m ? m[1] : null;
}

/** Every input id referenced by any suggestion, deduped, order-stable. */
export function referencedInputIds(suggestions) {
  const seen = new Set();
  for (const s of suggestions ?? []) for (const id of s.input_ids ?? []) seen.add(id);
  return [...seen];
}

function inputView(input) {
  return { id: input.id, name: input.name, description: input.description ?? null };
}

/**
 * @param {object}   args
 * @param {object[]} args.projects     rows: id, name, question, focus, domains, custom_domain, scope_in, scope_out
 * @param {object[]} args.clusters     rows: id, project_id, name, description
 * @param {object[]} args.suggestions  cluster_suggestions rows
 * @param {object[]} args.inputs       rows: id, name, description
 * @param {object[]} args.candidates   rows: id, title, summary_raw, summary_ai, steepled, ingested_at
 * @param {object}   args.meta         { exportedAt, sourceRef, assumedModel }
 */
export function buildBaseline({ projects, clusters, suggestions, inputs, candidates, meta }) {
  const inputById = new Map((inputs ?? []).map((i) => [i.id, i]));
  const clusterById = new Map((clusters ?? []).map((c) => [c.id, c]));
  const missingInputIds = new Set();

  const members = (ids) =>
    (ids ?? []).flatMap((id) => {
      const input = inputById.get(id);
      if (!input) { missingInputIds.add(id); return []; }
      return [inputView(input)];
    });

  const projectsOut = (projects ?? []).map((p) => {
    const mine = (suggestions ?? []).filter((s) => s.project_id === p.id);
    const newClusters = mine
      .filter((s) => s.type === 'new_cluster')
      .map((s) => ({
        id: s.id,
        status: s.status,
        generated_at: s.generated_at ?? null,
        output: {
          name: s.name,
          description: s.description ?? null,
          subtype: s.subtype ?? null,
          rationale: s.rationale ?? null,
          relevance: s.relevance ?? null,
        },
        inputs: members(s.input_ids),
      }));
    const assignments = mine
      .filter((s) => s.type === 'assignment')
      .map((s) => {
        const target = clusterById.get(s.target_cluster_id);
        return {
          id: s.id,
          status: s.status,
          generated_at: s.generated_at ?? null,
          confidence: s.confidence ?? null,
          cluster: target
            ? { id: target.id, name: target.name, description: target.description ?? null }
            : { id: s.target_cluster_id ?? null, name: s.name, description: null, deleted: true },
          output: { rationale: s.rationale ?? null },
          inputs: members(s.input_ids),
        };
      });
    return {
      id: p.id,
      name: p.name,
      context: {
        question: p.question ?? null,
        focus: p.focus ?? null,
        domains: p.domains ?? [],
        custom_domain: p.custom_domain ?? null,
        scope_in: p.scope_in ?? [],
        scope_out: p.scope_out ?? [],
      },
      // Current cluster names — the naming prompt is shown "existing clusters".
      // The set at original generation time isn't recorded, so this is the best
      // available stand-in for a re-run.
      existing_cluster_names: (clusters ?? []).filter((c) => c.project_id === p.id).map((c) => c.name),
      new_cluster_suggestions: newClusters,
      assignment_suggestions: assignments,
    };
  });

  const candidatesOut = (candidates ?? []).map((c) => ({
    id: c.id,
    ingested_at: c.ingested_at ?? null,
    input: { title: c.title, summary_raw: c.summary_raw ?? null },
    output: { summary_ai: c.summary_ai ?? null, steepled: c.steepled ?? [] },
  }));

  return {
    version: BASELINE_VERSION,
    meta: { ...meta, missing_input_ids: [...missingInputIds] },
    counts: {
      projects: projectsOut.length,
      new_cluster_suggestions: projectsOut.reduce((n, p) => n + p.new_cluster_suggestions.length, 0),
      assignment_suggestions: projectsOut.reduce((n, p) => n + p.assignment_suggestions.length, 0),
      candidates: candidatesOut.length,
    },
    projects: projectsOut,
    candidates: candidatesOut,
  };
}
