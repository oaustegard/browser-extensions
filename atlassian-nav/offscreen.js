// Offscreen document: owns the WebGPU engine and the embedded nav graph, answers searches.
// Service workers have no WebGPU, so the model lives here; it stays warm while the extension is in use.

import { loadEmbedder } from "./lib/model.js";
import { indexTexts, rank } from "./lib/rank.js";
import { MODEL } from "./lib/config.js";

let state = { state: "idle" };
let ready = null;

function setState(s) { state = s; chrome.runtime.sendMessage({ type: "status", status: s }).catch(() => {}); }

async function sha(text) {
  const h = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(h).slice(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// The nav graph's vectors are computed once per (graph, model) and kept in the Cache API.
async function indexVectors(emb, texts) {
  const key = `https://atlassian-nav.invalid/vectors/${MODEL.id}/${await sha(JSON.stringify(texts))}`;
  const cache = await caches.open("atlassian-nav-index");
  const hit = await cache.match(key);
  if (hit) return new Float32Array(await hit.arrayBuffer());
  const v = await emb.embed(texts, "document");
  await cache.put(key, new Response(v.buffer));
  return v;
}

function load() {
  ready ??= (async () => {
    const t0 = performance.now();
    const graph = await fetch(chrome.runtime.getURL("data/navgraph.json")).then((r) => r.json());
    const items = [...graph.nodes, ...graph.workflows.map((w) => ({ ...w, kind: "workflow" }))];
    const byId = Object.fromEntries(items.map((it) => [it.id, it]));
    setState({ state: "loading", phase: "download", loaded: 0, total: MODEL.bytes });
    const emb = await loadEmbedder((p) => setState({ state: "loading", ...p }));
    setState({ state: "loading", phase: "index" });
    const index = indexTexts(items);
    const vecs = await indexVectors(emb, index.texts);
    setState({ state: "ready", ms: Math.round(performance.now() - t0), texts: index.texts.length });
    return { emb, items, byId, index, vecs };
  })().catch((e) => { ready = null; setState({ state: "error", error: String(e.message ?? e) }); throw e; });
  return ready;
}

async function search(query, k = 8, app = null) {
  const { emb, items, byId, index, vecs } = await load();
  const t0 = performance.now();
  const q = await emb.embed([query], "query");
  const ranked = rank(items, index, q, vecs, emb.dim, app).slice(0, k);
  return { ms: performance.now() - t0, results: ranked.map((r) => ({ id: r.item.id, score: r.score })),
           // workflow steps reference nodes; send those nodes too so the UI can link each step
           nodes: Object.fromEntries(ranked.flatMap((r) => [r.item, ...(r.item.steps ?? []).map((s) => byId[s.node])])
             .filter(Boolean).map((it) => [it.id, it])) };
}

chrome.runtime.onMessage.addListener((msg, _s, reply) => {
  if (msg.target !== "offscreen") return;
  const run = { status: async () => { load().catch(() => {}); return state; }, search: () => search(msg.query, msg.k, msg.app) }[msg.type];
  if (!run) return;
  run().then((r) => reply({ ok: true, r }), (e) => reply({ ok: false, error: String(e.message ?? e) }));
  return true;
});

load().catch(() => {});
