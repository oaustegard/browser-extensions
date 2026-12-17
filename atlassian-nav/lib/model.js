// Query/document embedder: the ettin-native WGSL engine (lib/wgsl/engine.js) on WebGPU, fed by the vendored
// tokenizer (Manifest V3 loads no remote code). The model package is downloaded once and kept in the Cache API.
//
//   const emb = await loadEmbedder(onProgress);
//   const vecs = await emb.embed(["project permissions"], "query");   // Float32Array[n * emb.dim], unit rows

import { SmallEngine } from "./wgsl/engine.js";
import { Tokenizer } from "./vendor/tokenizers.mjs";
import { MODEL } from "./config.js";

const MAX_TOKENS = 128;
const CACHE = "atlassian-nav-model-" + MODEL.id;

async function cachedBytes(cache, url, onBytes = () => {}) {
  const hit = await cache.match(url);
  if (hit) { const b = await hit.arrayBuffer(); onBytes(b.byteLength); return b; }
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url.split("/").pop()}: HTTP ${res.status}`);
  const reader = res.body.getReader();
  const parts = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value); n += value.byteLength; onBytes(value.byteLength);
  }
  const out = new Uint8Array(n);
  parts.reduce((o, p) => { out.set(p, o); return o + p.byteLength; }, 0);
  await cache.put(url, new Response(out, { headers: { "Content-Type": "application/octet-stream" } }));
  return out.buffer;
}

export async function loadEmbedder(onProgress = () => {}) {
  if (!navigator.gpu) throw new Error("This browser has no WebGPU");
  const adapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
  if (!adapter) throw new Error("No WebGPU adapter");
  const device = await adapter.requestDevice();
  const cache = await caches.open(CACHE);
  const u = (f) => MODEL.base + f;
  let loaded = 0;
  const tick = (n) => { loaded += n; onProgress({ phase: "download", loaded, total: MODEL.bytes }); };
  const t0 = performance.now();
  const [man, meta, tj, data] = await Promise.all([
    cachedBytes(cache, u("manifest.json")), cachedBytes(cache, u("meta.json")),
    cachedBytes(cache, u("tokenizer.json")), cachedBytes(cache, u("model.onnx"), tick)]);
  const dec = (b) => JSON.parse(new TextDecoder().decode(b));
  const manifest = dec(man), m = dec(meta);
  const tok = new Tokenizer(dec(tj), {});
  onProgress({ phase: "build" });
  const engine = await SmallEngine.create(device, manifest, data, { maxTokens: 2048, maxSeqs: 64 });
  const prompts = m.prompts ?? {};
  const encode = (text, kind) => {
    const ids = Array.from(tok.encode((prompts[kind] ?? "") + text).ids);
    return ids.length > MAX_TOKENS ? ids.slice(0, MAX_TOKENS - 1).concat(ids[ids.length - 1]) : ids;
  };
  const embed = async (texts, kind = "document") => {
    const out = new Float32Array(texts.length * engine.dim);
    // Batches bounded by sequence count and total tokens (the engine packs sequences back to back).
    let i = 0;
    while (i < texts.length) {
      const batch = [];
      let toks = 0;
      while (i < texts.length && batch.length < 64) {
        const ids = encode(texts[i], kind);
        if (batch.length && toks + ids.length > 2048) break;
        batch.push(ids); toks += ids.length; i++;
      }
      out.set(await engine.embed(batch), (i - batch.length) * engine.dim);
    }
    return out;
  };
  return { dim: engine.dim, embed, loadMs: performance.now() - t0, adapter: adapter.info?.vendor ?? "" };
}

export async function deleteModel() { return caches.delete(CACHE); }
