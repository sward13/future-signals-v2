/**
 * ai-eval-report — builds the blind side-by-side review page for
 * scripts/ai-eval.js. Pure: takes jobs + results, returns an HTML string.
 *
 * Each item shows its context, then each model's reply under a shuffled
 * letter (A, B, C…). The stored baseline output ("saved" — what users
 * actually saw) is included as one more anonymous candidate where it exists.
 * The reviewer picks the best reply per item; choices stay in the browser and
 * export as JSON with the letter→model key. "Reveal" shows the key and the
 * metrics table, so look only after scoring. Model labels are never in the
 * card markup (Reveal writes them in from the key). The key itself is in the
 * page script and the metrics are in the page, so blinding is honour-system
 * against view-source — but casual copying/reader view won't unblind.
 */
import { blindOrder } from './ai-eval.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const pct = (x) => (x == null ? '—' : `${Math.round(x * 100)}%`);
const num = (x, d = 0) => (x == null ? '—' : Number(x).toFixed(d));

/** Pick the reply to show for one variant: first schema-valid repeat, else first. */
export function pickReply(results, task, itemId, variant) {
  const rs = results.filter((r) => r.task === task && r.itemId === itemId && r.variant === variant).sort((a, b) => a.repeat - b.repeat);
  return rs.find((r) => r.ok && r.check.schemaOk) ?? rs[0] ?? null;
}

function renderValue(task, value) {
  if (!value) return '';
  if (task === 'naming') {
    if (value.action === 'assign_to_existing') return `<p class="muted">Suggested adding to existing cluster: <b>${esc(value.cluster_name)}</b></p>`;
    return `<p class="name">${esc(value.name)}</p>
      <p class="meta">${esc(value.subtype)} · relevance ${esc(value.relevance)}</p>
      <p>${esc(value.description)}</p>
      <p class="why"><span class="lbl">Why</span> ${esc(value.rationale)}</p>`;
  }
  if (task === 'classify') {
    if (value.relevant === false) return '<p class="muted">Marked not relevant (no summary).</p>';
    return `<p class="meta">${esc((value.steepled ?? []).join(' · '))}</p><p>${esc(value.summary)}</p>`;
  }
  if (task === 'rationale') return `<p>${esc(value.text)}</p>`;
  return `<p>${esc(JSON.stringify(value))}</p>`;
}

function renderReply(task, r) {
  if (!r) return '<p class="muted">Not run.</p>';
  if (!r.ok) return `<p class="bad">Request failed: ${esc(r.error)}</p>`;
  if (!r.check.schemaOk) {
    const why = r.check.empty ? 'empty reply' : (r.check.problems?.join(', ') || 'unparseable');
    return `<p class="bad">Invalid reply (${esc(why)})</p>${r.check.raw ? `<pre>${esc(r.check.raw)}</pre>` : ''}${r.check.value ? renderValue(task, r.check.value) : ''}`;
  }
  return renderValue(task, r.check.value);
}

function renderContext(job) {
  const c = job.context;
  if (job.task === 'naming') {
    return `<p class="meta">${esc(c.project)} — ${esc(c.question)}</p>
      <ul>${c.inputs.map((i) => `<li><b>${esc(i.name)}</b>${i.description ? ` — ${esc(i.description)}` : ''}</li>`).join('')}</ul>`;
  }
  if (job.task === 'rationale') {
    const i = c.inputs[0];
    return `<p class="meta">${esc(c.project)} — ${esc(c.question)}</p>
      <p><span class="lbl">Input</span> <b>${esc(i.name)}</b>${i.description ? ` — ${esc(i.description)}` : ''}</p>
      <p><span class="lbl">Cluster</span> <b>${esc(c.cluster.name)}</b>${c.cluster.description ? ` — ${esc(c.cluster.description)}` : ''}</p>`;
  }
  return `<p><b>${esc(c.title)}</b></p><p class="muted">${esc(c.summary_raw)}</p>`;
}

const SECTIONS = [
  { task: 'naming', title: 'Cluster suggestions', ask: 'Which suggestion would most help a practitioner make sense of these inputs?' },
  { task: 'classify', title: 'Article summaries', ask: 'Which summary and tags are most useful to a foresight analyst?' },
  { task: 'rationale', title: '"Why this belongs" sentences', ask: 'Which explanation is most insightful and accurate?' },
];

/**
 * @param {object}   args
 * @param {object[]} args.jobs
 * @param {object[]} args.results
 * @param {object[]} args.variants  [{ label, model, effort }]
 * @param {object[]} args.summary   rows from summarize()
 * @param {object}   args.meta      { runId, seed, repeats, createdAt }
 */
export function buildReviewHtml({ jobs, results, variants, summary, meta }) {
  const key = {};
  const sections = SECTIONS.map(({ task, title, ask }) => {
    let items = jobs.filter((j) => j.task === task);
    // Articles: review only those the baseline kept (they have a saved summary).
    if (task === 'classify') items = items.filter((j) => j.saved);
    if (!items.length) return '';
    const body = items.map((job) => {
      const labels = [...variants.map((v) => v.label), ...(job.saved ? ['saved'] : [])];
      const order = blindOrder(labels, `${task}:${job.itemId}`, meta.seed);
      key[`${task}:${job.itemId}`] = Object.fromEntries(order.map((o) => [o.letter, o.label]));
      const cards = order.map(({ letter, label }) => {
        const inner = label === 'saved'
          ? renderValue(task, job.saved)
          : renderReply(task, pickReply(results, task, job.itemId, label));
        // No model label in the markup: Reveal fills it in from KEY, so
        // copying text or reader view can't unblind the reviewer.
        return `<div class="cand"><div class="letter" data-letter="${letter}">${letter}</div>${inner}</div>`;
      }).join('');
      const name = `${task}:${job.itemId}`;
      const radios = [...order.map((o) => o.letter), 'Tie', 'None good']
        .map((v) => `<label><input type="radio" name="${esc(name)}" value="${esc(v)}"> ${esc(v)}</label>`).join('');
      return `<article class="item" data-item="${esc(name)}">
        <div class="ctx">${renderContext(job)}</div>
        <div class="cands">${cards}</div>
        <div class="pick"><span class="lbl">Best</span>${radios}
          <input class="note" type="text" data-note="${esc(name)}" placeholder="Note (optional)"></div>
      </article>`;
    }).join('');
    return `<section><h2>${esc(title)} <span class="count">${items.length}</span></h2><p class="ask">${esc(ask)}</p>${body}</section>`;
  }).join('');

  const table = `<table><thead><tr><th>Task</th><th>Model</th><th>Calls</th><th>HTTP errors</th><th>Empty</th><th>Valid format</th><th>Same answer ×repeats</th><th>Agrees with expected</th><th>STEEPLED overlap vs 4o-mini</th><th>Stock phrases / reply</th><th>Latency p50 / p95 (ms)</th><th>Reasoning tokens</th></tr></thead><tbody>${
    summary.map((r) => `<tr><td>${esc(r.task)}</td><td>${esc(r.variant)}</td><td>${r.calls}</td><td>${r.httpErrors}</td><td>${r.empty}</td><td>${pct(r.schemaOkPct)}</td><td>${pct(r.consistencyPct)}</td><td>${pct(r.expectedAgreePct)}</td><td>${pct(r.steepledJaccard)}</td><td>${num(r.stockPhrasesPerReply, 2)}</td><td>${num(r.latencyP50)} / ${num(r.latencyP95)}</td><td>${r.reasoningTokens}</td></tr>`).join('')
  }</tbody></table>`;
  const variantList = variants.map((v) => `<li><b>${esc(v.label)}</b> = ${esc(v.model)}${v.effort ? ` (reasoning: ${esc(v.effort)})` : ''}</li>`).join('')
    + '<li><b>saved</b> = output stored in production (gpt-4o-mini, possibly an older prompt)</li>';

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Model Review ${esc(meta.runId)}</title>
<style>
:root{--bg:#F7F7F5;--card:#fff;--ink:#1A1A1A;--muted:#6B6B6B;--border:#E4E4E0;--brand:#3B82F6;--bad:#B42318;--hl:#EEF4FF}
@media (prefers-color-scheme: dark){:root:not([data-theme="light"]){--bg:#161616;--card:#1F1F1F;--ink:#EDEDED;--muted:#A0A0A0;--border:#333;--brand:#7AA7FF;--bad:#FF8A80;--hl:#1E2A40}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.5 -apple-system,BlinkMacSystemFont,"Helvetica Neue",system-ui,sans-serif}
main{max-width:1200px;margin:0 auto;padding:24px 16px 80px}h1{font-size:22px;font-weight:500;margin:0 0 4px}h2{font-size:16px;font-weight:500;margin:32px 0 4px}
.count{color:var(--muted);font-weight:400}.ask,.muted,.meta{color:var(--muted)}.meta{font-size:12px;margin:0 0 6px}
.bar{position:sticky;top:0;z-index:2;background:var(--bg);border-bottom:1px solid var(--border);padding:10px 0;display:flex;gap:12px;align-items:center;flex-wrap:wrap}
button{font:inherit;border:1px solid var(--border);background:var(--card);color:var(--ink);border-radius:7px;padding:6px 12px;cursor:pointer}button.primary{background:var(--brand);border-color:var(--brand);color:#fff}
.item{background:var(--card);border:1px solid var(--border);border-radius:8px;padding:16px;margin:12px 0}.item.done{border-color:var(--brand)}
.ctx ul{margin:4px 0 0;padding-left:18px}.cands{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:10px;margin-top:12px}
.cand{border:1px solid var(--border);border-radius:8px;padding:10px}.cand p{margin:4px 0}.letter{font-weight:600}.name{font-weight:600}
.why{font-size:13px}.lbl{display:inline-block;font-size:10px;text-transform:uppercase;letter-spacing:.08em;color:var(--muted);margin-right:6px}
.bad{color:var(--bad)}pre{white-space:pre-wrap;font-size:12px;margin:4px 0}.pick{margin-top:10px;display:flex;flex-wrap:wrap;gap:12px;align-items:center}
.note{flex:1 1 200px;font:inherit;padding:5px 8px;border:1px solid var(--border);border-radius:7px;background:var(--card);color:var(--ink)}
#key{display:none}body.revealed #key{display:block}
table{border-collapse:collapse;width:100%;font-size:12px;display:block;overflow-x:auto}th,td{border-bottom:1px solid var(--border);padding:6px 8px;text-align:left;white-space:nowrap}
</style></head>
<body><main>
<h1>Blind model review</h1>
<p class="muted">Run ${esc(meta.runId)} · ${esc(meta.createdAt)} · ${meta.repeats} repeat(s) per prompt. Letters are shuffled per item. Score everything before pressing Reveal.</p>
<div class="bar"><span id="progress"></span><button id="export" class="primary">Download scores</button><button id="reveal">Reveal models + metrics</button></div>
${sections}
<section id="key"><h2>Key</h2><ul>${variantList}</ul><h2>Metrics</h2>${table}</section>
</main>
<script>
const KEY = ${JSON.stringify(key).replace(/</g, '\\u003c')};
const RUN = ${JSON.stringify(meta.runId)};
const STORE = 'ai-eval-scores:' + RUN;
let state = {};
try { state = JSON.parse(localStorage.getItem(STORE) || '{}'); } catch (e) { state = {}; }
function save(){ try { localStorage.setItem(STORE, JSON.stringify(state)); } catch (e) {} }
function progress(){
  const items = document.querySelectorAll('.item');
  let done = 0;
  items.forEach((el) => { const s = state[el.dataset.item]; const d = !!(s && s.best); el.classList.toggle('done', d); if (d) done++; });
  document.getElementById('progress').textContent = done + ' of ' + items.length + ' scored';
}
document.querySelectorAll('.item').forEach((el) => {
  const id = el.dataset.item, s = state[id] || {};
  el.querySelectorAll('input[type=radio]').forEach((r) => {
    if (r.value === s.best) r.checked = true;
    r.addEventListener('change', () => { state[id] = Object.assign({}, state[id], { best: r.value }); save(); progress(); });
  });
  const note = el.querySelector('.note');
  note.value = s.note || '';
  note.addEventListener('input', () => { state[id] = Object.assign({}, state[id], { note: note.value }); save(); });
});
document.getElementById('reveal').addEventListener('click', () => {
  if (!document.body.classList.contains('revealed') && !confirm('Reveal which model wrote each reply? Do this only after scoring.')) return;
  const on = document.body.classList.toggle('revealed');
  document.querySelectorAll('.item').forEach((el) => {
    const map = KEY[el.dataset.item] || {};
    el.querySelectorAll('.letter').forEach((l) => {
      l.textContent = on ? l.dataset.letter + ' · ' + (map[l.dataset.letter] || '?') : l.dataset.letter;
    });
  });
});
document.getElementById('export').addEventListener('click', () => {
  const out = { runId: RUN, exportedAt: new Date().toISOString(), scores: Object.entries(state).map(([item, s]) => ({
    item, best_letter: s.best || null, best_model: s.best && KEY[item] ? (KEY[item][s.best] || s.best) : null, note: s.note || '' })), key: KEY };
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([JSON.stringify(out, null, 2)], { type: 'application/json' }));
  a.download = 'ai-eval-scores-' + RUN + '.json'; a.click();
});
progress();
</script>
</body></html>
`;
}
