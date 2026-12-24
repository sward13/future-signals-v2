import { test } from "node:test";
import assert from "node:assert/strict";

import { workspaceHasCandidate } from "./promotion-dedup.js";

// Minimal fake of the supabase query builder used by workspaceHasCandidate:
// from('inputs').select('id').eq(col, val)...limit(n) → { data, error }.
// Filters a static row set; `metadata->>candidate_id` reads row.metadata.candidate_id.
function fakeClient(rows, { error = null } = {}) {
  const calls = [];
  return {
    calls,
    from(table) {
      assert.equal(table, "inputs");
      const filters = [];
      const builder = {
        select() { return builder; },
        eq(col, val) { filters.push([col, val, "eq"]); return builder; },
        // Postgres LIKE with backslash escapes: % → any, _ → one char.
        like(col, pattern) { filters.push([col, pattern, "like"]); return builder; },
        order() { return builder; },
        range(from, to) { return builder.limit(to + 1, from); },
        limit(n, offset = 0) {
          if (offset === 0) calls.push(filters.map(([col, val]) => [col, val]));
          if (error) return Promise.resolve({ data: null, error });
          const read = (row, col) =>
            col === "metadata->>candidate_id" ? row.metadata?.candidate_id : row[col];
          const likeToRegex = (p) => new RegExp("^" + p.replace(/\\(.)|([%_])|([^\\%_]+)/g,
            (_, esc, wild, lit) => esc ? esc.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
              : wild ? (wild === "%" ? ".*" : ".")
              : lit.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")) + "$", "s");
          const match = (r, [col, val, op]) => op === "like"
            ? likeToRegex(val).test(read(r, col) ?? "")
            : read(r, col) === val;
          const data = rows
            .filter((r) => filters.every((f) => match(r, f)))
            .slice(offset, n)
            .map((r) => ({ id: r.id, source_url: r.source_url }));
          return Promise.resolve({ data, error: null });
        },
      };
      return builder;
    },
  };
}

const WS = "ws-mine";
const OTHER = "ws-other";
const URL = "https://example.com/article?a=1,(b)";

test("false when the workspace has no matching input", async () => {
  const db = fakeClient([]);
  assert.equal(await workspaceHasCandidate(db, { workspaceId: WS, sourceUrl: URL, candidateId: "c1" }), false);
});

test("ignores a copy of the article in ANOTHER workspace (old global check skipped it)", async () => {
  const db = fakeClient([{ id: "x", workspace_id: OTHER, source_url: URL, metadata: { candidate_id: "c1" } }]);
  assert.equal(await workspaceHasCandidate(db, { workspaceId: WS, sourceUrl: URL, candidateId: "c1" }), false);
});

test("true when the workspace already has the same source_url", async () => {
  const db = fakeClient([{ id: "m", workspace_id: WS, source_url: URL, metadata: {} }]);
  assert.equal(await workspaceHasCandidate(db, { workspaceId: WS, sourceUrl: URL, candidateId: "c1" }), true);
});

test("true when the workspace has the candidate via metadata.candidate_id (onboarding) even if URL differs", async () => {
  const db = fakeClient([{ id: "m", workspace_id: WS, source_url: "https://other.url", metadata: { candidate_id: "c1" } }]);
  assert.equal(await workspaceHasCandidate(db, { workspaceId: WS, sourceUrl: URL, candidateId: "c1" }), true);
});

test("regression: own onboarding copy + another workspace's copy → still detected (old .single() saw 2 rows and errored)", async () => {
  const db = fakeClient([
    { id: "theirs", workspace_id: OTHER, source_url: URL, metadata: {} },
    { id: "mine", workspace_id: WS, source_url: URL, metadata: { source: "onboarding_scanner", candidate_id: "c1" } },
  ]);
  assert.equal(await workspaceHasCandidate(db, { workspaceId: WS, sourceUrl: URL, candidateId: "c1" }), true);
});

test("true when the workspace already has multiple copies (no .single() error path)", async () => {
  const db = fakeClient([
    { id: "a", workspace_id: WS, source_url: URL, metadata: {} },
    { id: "b", workspace_id: WS, source_url: URL, metadata: {} },
  ]);
  assert.equal(await workspaceHasCandidate(db, { workspaceId: WS, sourceUrl: URL }), true);
});

test("every query is scoped to the destination workspace", async () => {
  const db = fakeClient([]);
  await workspaceHasCandidate(db, { workspaceId: WS, sourceUrl: URL, candidateId: "c1" });
  assert.ok(db.calls.length >= 2);
  for (const filters of db.calls) assert.deepEqual(filters[0], ["workspace_id", WS]);
});

test("fails closed: a query error throws instead of reporting 'not found'", async () => {
  const db = fakeClient([], { error: { message: "boom" } });
  await assert.rejects(
    workspaceHasCandidate(db, { workspaceId: WS, sourceUrl: URL, candidateId: "c1" }),
    /dedup check on source_url failed: boom/,
  );
});

test("requires a workspaceId", async () => {
  await assert.rejects(workspaceHasCandidate(fakeClient([]), { sourceUrl: URL }), /workspaceId is required/);
});

// Scanner candidates now carry canonical URLs (tracking params stripped —
// server-lib/canonical-url.js), but inputs keep whatever link was saved.
const STAT_RAW = "https://www.statnews.com/2026/04/02/x_y/?utm_campaign=rss";
const STAT_CANON = "https://www.statnews.com/2026/04/02/x_y/";

test("canonical candidate URL matches an input saved with tracking params", async () => {
  const db = fakeClient([{ id: "m", workspace_id: WS, source_url: STAT_RAW, metadata: {} }]);
  assert.equal(await workspaceHasCandidate(db, { workspaceId: WS, sourceUrl: STAT_CANON, candidateId: "new" }), true);
});

test("an old raw-URL candidate matches an input saved under the canonical URL", async () => {
  const db = fakeClient([{ id: "m", workspace_id: WS, source_url: STAT_CANON, metadata: {} }]);
  assert.equal(await workspaceHasCandidate(db, { workspaceId: WS, sourceUrl: STAT_RAW, candidateId: "old" }), true);
});

test("a longer URL sharing the prefix is not a match", async () => {
  const db = fakeClient([
    { id: "m", workspace_id: WS, source_url: "https://www.statnews.com/2026/04/02/x_y/more", metadata: {} },
    { id: "n", workspace_id: WS, source_url: "https://www.statnews.com/2026/04/02/xzy/", metadata: {} },
  ]);
  assert.equal(await workspaceHasCandidate(db, { workspaceId: WS, sourceUrl: STAT_CANON, candidateId: "c" }), false);
});

test("a kept content param still distinguishes articles", async () => {
  const db = fakeClient([{ id: "m", workspace_id: WS, source_url: "https://www.youtube.com/watch?v=a&utm_source=x", metadata: {} }]);
  assert.equal(await workspaceHasCandidate(db, { workspaceId: WS, sourceUrl: "https://www.youtube.com/watch?v=b" }), false);
  assert.equal(await workspaceHasCandidate(db, { workspaceId: WS, sourceUrl: "https://www.youtube.com/watch?v=a" }), true);
});

test("finds the match even when many inputs share the URL base (no row cap)", async () => {
  // YouTube's ?v= is kept by canonicalUrl, so every video shares the base.
  const rows = Array.from({ length: 1250 }, (_, i) => ({
    id: `y${String(i).padStart(4, "0")}`, workspace_id: WS,
    source_url: `https://www.youtube.com/watch?v=${i}`, metadata: {},
  }));
  const db = fakeClient(rows);
  assert.equal(await workspaceHasCandidate(db, { workspaceId: WS, sourceUrl: "https://www.youtube.com/watch?v=1240&utm_source=x" }), true);
  assert.equal(await workspaceHasCandidate(db, { workspaceId: WS, sourceUrl: "https://www.youtube.com/watch?v=99999" }), false);
});

test("a backslash in the URL doesn't break the match", async () => {
  const url = "https://ex.com/a\\b?x=1";
  const db = fakeClient([{ id: "m", workspace_id: WS, source_url: url, metadata: {} }]);
  assert.equal(await workspaceHasCandidate(db, { workspaceId: WS, sourceUrl: url }), true);
});

test("a blank sourceUrl skips the URL check instead of matching everything", async () => {
  const db = fakeClient([{ id: "m", workspace_id: WS, source_url: "", metadata: {} }]);
  assert.equal(await workspaceHasCandidate(db, { workspaceId: WS, sourceUrl: "   ", candidateId: "c" }), false);
});

test("an exact URL match returns before the prefix scan", async () => {
  const db = fakeClient([{ id: "m", workspace_id: WS, source_url: STAT_CANON, metadata: {} }]);
  assert.equal(await workspaceHasCandidate(db, { workspaceId: WS, sourceUrl: STAT_CANON }), true);
  assert.equal(db.calls.length, 1);
  assert.deepEqual(db.calls[0], [["workspace_id", WS], ["source_url", STAT_CANON]]);
});
