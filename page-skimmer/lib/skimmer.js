// The skimmer: Ettin-17m with a per-token head, trained to score the lines of a text against a question.
// This copy was retrained on tool output plus SQuAD and HotpotQA (mix_squad_hotpot in oaustegard/experiments
// skimmer-vs-provence) and packed to int8 for the WGSL engine. Adapted from tool-output-skimmer/web/skimmer.js:
//   - the tokenizer is vendored (Manifest V3 loads no remote code);
//   - the model files go through the Cache API, so the 13 MB download happens once.
//
//   const sk = await loadSkimmer(onProgress);
//   const { scores } = await sk.score(question, [title, ...sentences]);   // one logit per line; higher = answers it
//
// Layout, as in training: [CLS] question [SEP] line\n line\n ... [SEP]; the question cut to its last 128 tokens,
// each line to 48 tokens plus its newline, whole lines packed into windows of at most 512 tokens (the question
// repeated in each). A line's score is the mean of its tokens' logits. Change these together with the training code.

import { SkimmerEngine } from "./engine.js";
import { Tokenizer } from "./vendor/tokenizers.mjs";

export const PACK = "https://pub-38421218e82c4d4ba2bc53974c28b55d.r2.dev/models/skimmer-vs-provence/web/mix-squad-hotpot-v1/";
export const CACHE = "page-skimmer-mix-squad-hotpot-v1";
export const Q_MAX = 128, LINE_MAX = 48, WINDOW = 512;

async function cachedBytes(cache, url, onBytes) {
  const hit = await cache.match(url);
  if (hit) { const b = await hit.arrayBuffer(); onBytes(b.byteLength, true); return b; }
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url.split("/").pop()}: HTTP ${res.status}`);
  const reader = res.body.getReader();
  const parts = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value); n += value.byteLength; onBytes(value.byteLength, false);
  }
  const out = new Uint8Array(n);
  parts.reduce((o, p) => { out.set(p, o); return o + p.byteLength; }, 0);
  await cache.put(url, new Response(out, { headers: { "Content-Type": "application/octet-stream" } }));
  return out.buffer;
}

export async function deleteModel() { return caches.delete(CACHE); }

// onProgress({ phase: "download" | "build", loaded, total, cached })
export async function loadSkimmer(onProgress = () => {}) {
  if (!navigator.gpu) throw new Error("WebGPU is not available in this browser");
  const cache = await caches.open(CACHE);
  const t0 = performance.now();
  const TOTAL = 11226112 + 2132967;   // weights.bin + tokenizer.json, for the progress bar
  let loaded = 0, cached = true;
  const tick = (n, hit) => { loaded += n; cached &&= hit; onProgress({ phase: "download", loaded, total: TOTAL, cached }); };
  const [mb, tb, data] = await Promise.all([
    cachedBytes(cache, PACK + "manifest.json", () => {}),
    cachedBytes(cache, PACK + "tokenizer.json", tick),
    cachedBytes(cache, PACK + "weights.bin", tick)]);
  const fetchMs = performance.now() - t0;
  onProgress({ phase: "build", loaded, total: TOTAL, cached });
  const dec = new TextDecoder();
  const manifest = JSON.parse(dec.decode(mb)), tj = JSON.parse(dec.decode(tb));
  const tok = new Tokenizer(tj, {});
  const enc = (t) => tok.encode(t, { add_special_tokens: false }).ids;
  const [CLS, SEP] = ["[CLS]", "[SEP]"].map((t) => enc(t)[0]);
  const NL = enc("\n");
  const adapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
  if (!adapter) throw new Error("no WebGPU adapter");
  const device = await adapter.requestDevice({
    requiredLimits: { maxStorageBufferBindingSize: adapter.limits.maxStorageBufferBindingSize, maxBufferSize: adapter.limits.maxBufferSize } });
  const t1 = performance.now();
  const engine = await SkimmerEngine.create(device, manifest, data, { maxTokens: 2048, maxSeqs: 4 });
  const initMs = performance.now() - t1;

  // Line token ids depend only on the page, so they are encoded once and reused for every question.
  const lineIds = (lines) => lines.map((l) => [...enc(l).slice(0, LINE_MAX), ...NL]);

  function windows(question, ids) {
    const head = [CLS, ...enc(question).slice(-Q_MAX), SEP];
    const budget = WINDOW - head.length - 1;
    const out = [];
    let cur = [], spans = [], idx = [];
    ids.forEach((li, i) => {
      if (cur.length && cur.length + li.length > budget) { out.push({ ids: [...head, ...cur, SEP], spans, idx }); cur = []; spans = []; idx = []; }
      const st = head.length + cur.length;
      cur.push(...li); spans.push([st, st + li.length]); idx.push(i);
    });
    if (cur.length) out.push({ ids: [...head, ...cur, SEP], spans, idx });
    return out;
  }

  // ids: from lineIds(lines). Returns { scores: Float64Array (one logit per line), windows, ms }.
  async function score(question, ids) {
    const t = performance.now();
    const wins = windows(question, ids);
    const scores = new Float64Array(ids.length);
    let i = 0;
    while (i < wins.length) {
      const g = [];
      let tokens = 0;
      while (i < wins.length && g.length < engine.maxSeqs && tokens + wins[i].ids.length <= engine.maxTokens) { g.push(wins[i]); tokens += wins[i].ids.length; i++; }
      const z = await engine.score(g);
      g.forEach((w, k) => w.spans.forEach(([st, en], j) => {
        let s = 0;
        for (let p = st; p < en; p++) s += z[k][p];
        scores[w.idx[j]] = s / (en - st);
      }));
    }
    return { scores, windows: wins.length, ms: performance.now() - t };
  }

  return { score, lineIds, device, info: { fetchMs, initMs, cached, adapter: adapter.info?.description || adapter.info?.vendor || "" } };
}
