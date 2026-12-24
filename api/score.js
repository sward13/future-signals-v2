import { newestPerCanonicalUrl } from '../server-lib/canonical-url.js';
import { createClient } from '@supabase/supabase-js';
import OpenAI from 'openai';
import {
  norm, dot, CREDIBILITY_SCORES, deriveSourceConfidence,
  buildPrimaryEmbeddingText, negativePoolDecayWeight, weightedPoolSimilarity,
  blendRelevanceScore, applyScopeOutPenalty, applyNegativePoolPenalty,
} from '../server-lib/scoring.js';
import { cronSecretOk, bearerToken } from '../server-lib/cron-auth.js';
import { workspaceHasCandidate } from '../server-lib/promotion-dedup.js';

export const config = {
  maxDuration: 120,
};

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

const SCORE_THRESHOLD = 30;
const CANDIDATE_LOOKBACK_DAYS = 30;
const INSERT_CHUNK = 500;
const PAGE_SIZE = 1000;

// PostgREST caps unpaginated responses at 1000 rows — page through with a
// stable order so scoredByProject reflects the true already-scored set.
async function fetchAllAlreadyScored(projectIds) {
  let from = 0;
  const all = [];
  while (true) {
    const { data, error } = await supabase
      .from('project_candidates')
      .select('project_id, candidate_id')
      .in('project_id', projectIds)
      .order('id', { ascending: true })
      .range(from, from + PAGE_SIZE - 1);
    if (error) throw error;
    all.push(...(data ?? []));
    if (!data || data.length < PAGE_SIZE) break;
    from += PAGE_SIZE;
  }
  return all;
}

export default async function handler(req, res) {
  // Accept x-cron-secret (from classify's fire-and-forget) OR Authorization: Bearer
  // (Vercel's cron runner sends the latter automatically when CRON_SECRET is set)
  if (!cronSecretOk(req.headers['x-cron-secret'], bearerToken(req))) {
    return res.status(401).json({ error: 'Unauthorised' });
  }

  const results = {
    projects_scored: 0,
    candidates_evaluated: 0,
    candidates_promoted: 0,
    errors: [],
    scope_out_hard_penalties: 0,
    scope_out_soft_penalties: 0,
  };

  try {
    // Fetch active projects — now includes focus, scope_in, scope_out for richer scoring.
    const { data: projects, error: projectsError } = await supabase
      .from('projects')
      .select('id, workspace_id, name, domains, custom_domain, question, focus, scope_in, scope_out, key_question_embedding, scanning_enabled')
      .not('question', 'is', null)
      .neq('question', '');

    if (projectsError) throw projectsError;
    if (!projects?.length) return res.status(200).json({ success: true, results });

    // Fetch workspace scanning flags
    const workspaceIds = [...new Set(projects.map(p => p.workspace_id))];
    const { data: wsSettings } = await supabase
      .from('workspace_settings')
      .select('workspace_id, scanning_enabled')
      .in('workspace_id', workspaceIds);

    const disabledWorkspaces = new Set(
      (wsSettings || [])
        .filter(ws => ws.scanning_enabled === false)
        .map(ws => ws.workspace_id)
    );

    // A project is scoring-active if it has at least one domain — predefined or
    // custom. Scoring is semantic (key-question embedding), not domain-filtered,
    // so a custom-only project still scores against user-added-source candidates.
    const activeProjects = projects.filter(p =>
      !disabledWorkspaces.has(p.workspace_id) && p.scanning_enabled !== false &&
      ((p.domains?.length ?? 0) > 0 || p.custom_domain)
    );

    if (!activeProjects.length) return res.status(200).json({ success: true, results });

    // ── Bulk-fetch recent candidates — field-selective, 30-day window ─────────
    // Paginate through all candidates to avoid PostgREST's 1000-row default cap.
    const lookbackDate = new Date(Date.now() - CANDIDATE_LOOKBACK_DAYS * 24 * 60 * 60 * 1000);
    const candidateRows = [];
    let candFrom = 0;
    while (true) {
      const { data: page, error: candidatesError } = await supabase
        .from('candidates')
        .select('id, source_id, title, url, summary_ai, summary_raw, steepled, embedding')
        .in('status', ['scored', 'promoted'])
        .gte('ingested_at', lookbackDate.toISOString())
        .order('ingested_at', { ascending: true })
        .order('id', { ascending: true }) // tiebreak: one scan batch shares ingested_at
        .range(candFrom, candFrom + PAGE_SIZE - 1);
      if (candidatesError) throw candidatesError;
      candidateRows.push(...(page ?? []));
      if (!page || page.length < PAGE_SIZE) break;
      candFrom += PAGE_SIZE;
    }

    // One candidate per article: older copies stored under different raw URLs
    // (before scan.js canonicalized links) would otherwise each be promoted.
    // candidateRows is oldest-first, so the newest copy is the one kept.
    // Embeddings are filtered first, so a newest copy without one can't knock
    // out an older copy that has one.
    const allCandidates = newestPerCanonicalUrl(
      candidateRows
        .map(c => ({
          ...c,
          embedding: typeof c.embedding === 'string' ? JSON.parse(c.embedding) : c.embedding,
        }))
        .filter(c => c.embedding),
    ).map(c => ({ ...c, _norm: norm(c.embedding) }));

    if (!allCandidates.length) return res.status(200).json({ success: true, results });

    // ── Bulk-fetch sources for credibility lookup ─────────────────────────────
    const { data: sources } = await supabase
      .from('sources')
      .select('id, credibility');
    const sourceMap = Object.fromEntries((sources || []).map(s => [s.id, s]));

    // ── Bulk-fetch already-scored pairs for all active projects in one query ───
    // Previously fetched project_candidates per-project inside the scoring loop,
    // causing N round-trips and loading an ever-growing history each run.
    const projectIds = activeProjects.map(p => p.id);
    const allAlreadyScored = await fetchAllAlreadyScored(projectIds);

    const scoredByProject = new Map();
    for (const row of allAlreadyScored) {
      if (!scoredByProject.has(row.project_id)) scoredByProject.set(row.project_id, new Set());
      scoredByProject.get(row.project_id).add(row.candidate_id);
    }

    // ── Per-project scoring ───────────────────────────────────────────────────
    const candidateProjectScores = {};

    for (const project of activeProjects) {
      try {
        // Resolve key question embedding (cached on the project row).
        // This cache is maintained for the question-only string. The richer
        // combined embedding built below is in-memory only and never written back.
        let keyQuestionEmbedding = project.key_question_embedding;
        if (keyQuestionEmbedding) {
          keyQuestionEmbedding = typeof keyQuestionEmbedding === 'string'
            ? JSON.parse(keyQuestionEmbedding)
            : keyQuestionEmbedding;
        }

        if (!keyQuestionEmbedding) {
          const embResp = await openai.embeddings.create({
            model: 'text-embedding-3-small',
            input: project.question,
          });
          keyQuestionEmbedding = embResp.data[0].embedding;
          await supabase
            .from('projects')
            .update({ key_question_embedding: keyQuestionEmbedding })
            .eq('id', project.id);
        }

        // ── Primary embedding: question + focus (in memory, not stored). Falls
        // back to the cached question-only embedding when focus is absent.
        // scope_in is deliberately NOT folded in here — see the comment on
        // buildPrimaryEmbeddingText in server-lib/scoring.js for why (real
        // data showed folding measurably underperforms scoring it separately).
        const hasFocus = Boolean(project.focus?.trim());
        const hasScopeIn = Array.isArray(project.scope_in) && project.scope_in.length > 0;
        const focusUsed = hasFocus;
        let primaryEmbedding;

        if (hasFocus) {
          const combinedText = buildPrimaryEmbeddingText({
            question: project.question,
            focus: project.focus,
          });
          const embResp = await openai.embeddings.create({
            model: 'text-embedding-3-small',
            input: combinedText,
          });
          primaryEmbedding = embResp.data[0].embedding;
        } else {
          primaryEmbedding = keyQuestionEmbedding;
        }
        const primaryNorm = norm(primaryEmbedding);

        // ── Scope In embedding — a genuine, separately-weighted scoring input
        // (see SCOPE_IN_WEIGHT in blendRelevanceScore), not just a diagnostic.
        let scopeInEmbedding = null;
        let scopeInNormVal = null;
        if (hasScopeIn) {
          const embResp = await openai.embeddings.create({
            model: 'text-embedding-3-small',
            input: project.scope_in.join(', '),
          });
          scopeInEmbedding = embResp.data[0].embedding;
          scopeInNormVal = norm(scopeInEmbedding);
        }

        // ── Scope Out embedding (once per project, reused across all candidates) ─
        let scopeOutEmbedding = null;
        let scopeOutNormVal = null;
        if (Array.isArray(project.scope_out) && project.scope_out.length > 0) {
          const embResp = await openai.embeddings.create({
            model: 'text-embedding-3-small',
            input: project.scope_out.join(', '),
          });
          scopeOutEmbedding = embResp.data[0].embedding;
          scopeOutNormVal = norm(scopeOutEmbedding);
        }

        console.log(`[score] project="${project.name}" focus_used=${focusUsed} scope_in=${scopeInEmbedding !== null} scope_out=${scopeOutEmbedding !== null}`);

        // Use cached input embeddings for corpus similarity — no OpenAI calls.
        // pgvector .not('embedding','is',null) is unreliable via PostgREST; filter in JS.
        const { data: inputRows } = await supabase
          .from('inputs')
          .select('embedding')
          .eq('project_id', project.id);

        const corpusEmbeddings = (inputRows || [])
          .map(i => typeof i.embedding === 'string' ? JSON.parse(i.embedding) : i.embedding)
          .filter(Boolean)
          .map(e => ({ embedding: e, _norm: norm(e) }));

        // ── Negative pool (Level 3): dismissed candidates for this project ────
        // No lookback cap — a dismissal can be much older than the 30-day
        // candidate ingestion window and still matter, just decayed. Candidates
        // aren't actually cleaned up after 30 days in the live system (the
        // spec's expiry cron was never implemented), so embeddings for old
        // dismissals are still there to fetch.
        const { data: dismissedRows } = await supabase
          .from('project_candidates')
          .select('created_at, scored_at, dismissed_at, candidates(embedding)')
          .eq('project_id', project.id)
          .eq('user_action', 'dismissed');

        const negativePool = (dismissedRows || [])
          .map(r => {
            const raw = r.candidates?.embedding;
            const embedding = typeof raw === 'string' ? JSON.parse(raw) : raw;
            if (!embedding) return null;
            // dismissed_at is the real event the decay should measure from —
            // scored_at/created_at are when the candidate was scored/ingested,
            // not when the user actually dismissed it (audit finding,
            // 2026-09-05). Falls back for rows dismissed before this column
            // existed, rather than backfilling them.
            const dismissedAt = r.dismissed_at || r.scored_at || r.created_at;
            const ageDays = (Date.now() - new Date(dismissedAt).getTime()) / 86_400_000;
            return { embedding, norm: norm(embedding), weight: negativePoolDecayWeight(ageDays) };
          })
          .filter(Boolean);

        const alreadyScoredIds = scoredByProject.get(project.id) ?? new Set();
        const newCandidates = allCandidates.filter(c => !alreadyScoredIds.has(c.id));

        // Score in memory, then batch-upsert — one row-at-a-time insert per
        // candidate couldn't keep up with nightly volume (~1000 new candidates
        // x N projects) within the function's time limit.
        const rows = [];
        for (const candidate of newCandidates) {
          // Primary similarity (question + focus combined)
          const primarySim = dot(candidate.embedding, primaryEmbedding) / (candidate._norm * primaryNorm);

          // Corpus similarity (positive pool)
          const corpusSim = corpusEmbeddings.length
            ? corpusEmbeddings.reduce((s, c) => s + dot(candidate.embedding, c.embedding) / (candidate._norm * c._norm), 0) / corpusEmbeddings.length
            : 0;

          // Negative pool similarity (Level 3) — decay-weighted average
          // similarity to this project's dismissed candidates. 0 when there's
          // no dismissal history yet, which collapses the delta below to plain
          // corpusSim — no penalty, no error, on a project with zero dismissals.
          const negativePoolSim = weightedPoolSimilarity(candidate.embedding, candidate._norm, negativePool);

          // Source credibility
          const credibility = sourceMap[candidate.source_id]?.credibility || 'general';
          const credibilityScore = CREDIBILITY_SCORES[credibility] || 50;

          // Scope In similarity — a genuine scoring input (SCOPE_IN_WEIGHT),
          // not just diagnostic. null when scope_in is absent — weight is
          // omitted and the rest is renormalized (see blendRelevanceScore).
          const scopeInSim = scopeInEmbedding !== null
            ? dot(candidate.embedding, scopeInEmbedding) / (candidate._norm * scopeInNormVal)
            : null;

          // Scope Out similarity (null when scope_out is absent — no penalty applied)
          const scopeOutSim = scopeOutEmbedding !== null
            ? dot(candidate.embedding, scopeOutEmbedding) / (candidate._norm * scopeOutNormVal)
            : null;

          // ── Weighted sum (normalised 0–1 before scaling) ──────────────────
          // Weights: primary (question+focus) 40% | scope_in 30% | credibility
          // 20% | corpus 10%. Always renormalized to the weight actually used
          // — see blendRelevanceScore in server-lib/scoring.js for the full
          // reasoning (including why corpusSim's weight was cut, not left at
          // its original 20%).
          const rawScore = blendRelevanceScore({ primarySim, corpusSim, credibilityScore, scopeInSim });

          // ── Scope Out penalty, then negative-pool penalty (both post-sum,
          // pre-scale, independent bounded adjustments) ─────────────────────
          const { normalizedScore: afterScopeOut, penalty: scopeOutPenaltyApplied } = applyScopeOutPenalty(rawScore, scopeOutSim);
          if (scopeOutPenaltyApplied === 'hard') results.scope_out_hard_penalties++;
          if (scopeOutPenaltyApplied === 'soft') results.scope_out_soft_penalties++;

          const normalizedScore = applyNegativePoolPenalty(afterScopeOut, corpusSim, negativePoolSim);

          const score = Math.max(0, Math.round(normalizedScore * 100));

          if (scopeInSim !== null || scopeOutPenaltyApplied || negativePool.length > 0) {
            console.debug(
              `[score] candidate="${candidate.title?.slice(0, 60)}" ` +
              `focus_used=${focusUsed} ` +
              `scope_in_sim=${scopeInSim?.toFixed(3) ?? null} ` +
              `scope_out_sim=${scopeOutSim?.toFixed(3) ?? null} ` +
              `scope_out_penalty_applied=${scopeOutPenaltyApplied} ` +
              `negative_pool_sim=${negativePoolSim.toFixed(3)} ` +
              `score=${score}`
            );
          }

          let classification = 'noise';
          if (primarySim > 0.4 && corpusSim < 0.3) {
            classification = 'emerging';
          } else if (primarySim > 0.4 && corpusSim >= 0.3) {
            classification = 'reinforcing';
          }

          const surfaced = score >= SCORE_THRESHOLD && classification !== 'noise';

          rows.push({
            project_id: project.id,
            candidate_id: candidate.id,
            score,
            classification,
            key_question_sim: primarySim,
            corpus_sim: corpusSim,
            negative_pool_sim: negativePoolSim,
            scope_in_sim: scopeInSim,
            scope_out_sim: scopeOutSim,
            scope_out_penalty: scopeOutPenaltyApplied,
            focus_used: focusUsed,
            surfaced,
            scored_at: new Date().toISOString(),
          });

          results.candidates_evaluated++;

          if (surfaced) {
            if (!candidateProjectScores[candidate.id]) {
              candidateProjectScores[candidate.id] = { candidate, projects: [] };
            }
            candidateProjectScores[candidate.id].projects.push({
              project_id: project.id,
              project_name: project.name,
              score,
              classification,
            });
          }
        }

        for (let i = 0; i < rows.length; i += INSERT_CHUNK) {
          const chunk = rows.slice(i, i + INSERT_CHUNK);
          // ignoreDuplicates: a concurrent scoring run may have already inserted
          // one of these (project_id, candidate_id) pairs — skip it, don't error.
          const { error: pcError } = await supabase
            .from('project_candidates')
            .upsert(chunk, { onConflict: 'project_id,candidate_id', ignoreDuplicates: true });
          if (pcError) throw pcError;
        }

        results.projects_scored++;

      } catch (projectError) {
        results.errors.push(`Project ${project.name}: ${projectError.message}`);
      }
    }

    // ── Promote high-scoring candidates to Inbox ──────────────────────────────
    for (const [candidateId, { candidate, projects: scoredProjects }] of Object.entries(candidateProjectScores)) {
      try {
        const topProject = scoredProjects.sort((a, b) => b.score - a.score)[0];
        const { data: project } = await supabase
          .from('projects')
          .select('workspace_id')
          .eq('id', topProject.project_id)
          .single();

        if (!project) continue;

        // Dedup within the DESTINATION workspace only (by source_url or
        // candidate_id). Throws on query error → caught below, promotion
        // skipped rather than risking a duplicate. See server-lib/promotion-dedup.js.
        if (await workspaceHasCandidate(supabase, {
          workspaceId: project.workspace_id,
          sourceUrl: candidate.url,
          candidateId,
        })) continue;

        const { data: source } = await supabase
          .from('sources')
          .select('credibility, source_confidence')
          .eq('id', candidate.source_id)
          .single();

        const { error: insertError } = await supabase.from('inputs').insert({
          workspace_id: project.workspace_id,
          project_id: null,
          name: candidate.title,
          description: candidate.summary_ai || candidate.summary_raw,
          source_url: candidate.url,
          subtype: 'Signal',
          steepled: candidate.steepled || [],
          source_confidence: deriveSourceConfidence(source),
          // Carry the candidate's embedding (already parsed + used for scoring
          // above) onto the promoted input. Without this, scanner-promoted
          // inputs land with a null embedding and are invisible to clustering /
          // corpus similarity — unlike manual inputs (embedded on creation) and
          // the onboarding seed path (seed-onboarding.js), which both set it.
          embedding: candidate.embedding,
          is_seeded: true,
          metadata: {
            source: 'scanner',
            candidate_id: candidateId,
            suggested_projects: scoredProjects.map(p => ({
              id: p.project_id,
              name: p.project_name,
              score: p.score,
              classification: p.classification,
            })),
            top_score: topProject.score,
            classification: topProject.classification,
          },
        });
        // A failed insert must not mark the candidate promoted (caught below).
        if (insertError) throw new Error(`input insert failed: ${insertError.message}`);

        results.candidates_promoted++;

        await supabase
          .from('candidates')
          .update({ status: 'promoted' })
          .eq('id', candidateId);

      } catch (promoteError) {
        results.errors.push(`Promote ${candidateId}: ${promoteError.message}`);
      }
    }

    return res.status(200).json({ success: true, results });

  } catch (error) {
    return res.status(500).json({ success: false, error: error.message, results });
  }
}
