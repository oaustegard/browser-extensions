// Sky Labeler sidebar: an extension page the content script puts beside bsky.app. It keeps the labels
// and answers (IndexedDB), fetches the text of the posts on screen from the public AppView, scores them
// with each label's LoRA spike on the GPU, and retrains a label in the background as answers come in.
// Ported from oaustegard.github.io/bsky/sky-labeler.html; labels export and import between the two.

const $ = (id) => document.getElementById(id);
const EXP = "https://austegard.com/experiments/";          // model weights and library spikes (data)
const VENDOR = new URL("vendor/", location.href).href;      // engine, trainer and tokenizer (code ships in the extension)
const API = "https://public.api.bsky.app/xrpc/";
const BASE = "base31";
const MODELS = EXP + "adapter-library/web/models/";
const LIBRARY = ["workflows/agent_trace_observability", "workflows/customer_service", "workflows/invoice_processing",
  "workflows/security_incidents", "everyday/transactions", "everyday/emails", "everyday/reviews"];
const STARTERS = "https://austegard.com/bsky/sky-labeler/";
const LIMITS = { maxTokens: 4096, maxSeqs: 16, maxPos: 2048 };
const LORA = { seqs: 16, rows: 16 * 512 };   // the WGSL trainer's buffer sizes; its option pool is seqs * 32
const MIN_TRAIN = 8;
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const pct = (x) => (x == null ? "–" : Math.round(100 * x) + "%");

// ---------- a log you can copy (the relay that austegard.com pages use needs that origin's token) ----------
const LOG = [];
const t0 = performance.now();
function log(level, ...a) {
  const msg = a.map((x) => (x instanceof Error ? x.stack || x.message : typeof x === "string" ? x : JSON.stringify(x))).join(" ");
  LOG.push(`${((performance.now() - t0) / 1000).toFixed(1)}s ${level} ${msg}`);
  if (LOG.length > 500) LOG.shift();
}
for (const k of ["log", "warn", "error"]) { const f = console[k].bind(console); console[k] = (...a) => { log(k, ...a); f(...a); }; }
addEventListener("error", (e) => log("uncaught", e.error ?? e.message));
addEventListener("unhandledrejection", (e) => log("unhandled", e.reason));
const showErr = (e) => { console.error(e); $("err").textContent = String(e?.message || e); };

// ---------- the default labels (definitions only; they train from your answers) ----------
const TEMPLATES = [
  { id: "sentiment", name: "Sentiment", type: "choice", gatedBy: "sarcasm",
    instructions: "What feeling does the author of this Bluesky post express?",
    criteria: { positive: "Happy, pleased, excited, grateful or approving.", negative: "Angry, sad, worried, annoyed or disapproving.",
      neutral: "No clear feeling: information, a question or a plain statement.", mixed: "Both clearly positive and clearly negative feelings." } },
  { id: "sarcasm", name: "Sarcasm", type: "noul", instructions: "Is this Bluesky post sarcastic or ironic?",
    criteria: { true: "The post is sarcastic or ironic: it means something different from, often the opposite of, what it literally says.", false: "The post means what it says." } },
  { id: "shitpost", name: "Shitpost", type: "noul", instructions: "Is this Bluesky post a shitpost?",
    criteria: { true: "A shitpost: deliberately absurd, silly or low-effort, posted for laughs rather than to inform or argue.", false: "Not a shitpost: the post means to inform, argue, share or connect." } },
  { id: "topic", name: "Topic", type: "choice", instructions: "What is this Bluesky post mainly about?",
    criteria: { politics: "Politics, government, elections, policy or activism.", news: "Current events, disasters, crime or business that are not mainly political.",
      tech: "Software, AI, gadgets or the internet.", science: "Science, medicine, nature, space or research.",
      culture: "Books, film, TV, music, games, art or fandom.", sports: "Sports, fitness or the outdoors.",
      personal: "The author's own life: family, work, health, pets, food or a day out.", humor: "Jokes, memes or wordplay with no other main subject.",
      bluesky: "Bluesky itself, other social media, or the people on it.", other: "None of the above." } },
  { id: "ragebait", name: "Rage bait", type: "noul", instructions: "Is this Bluesky post rage bait?",
    criteria: { true: "Rage bait: written to provoke outrage or pile-ons, by exaggerating, misrepresenting or picking a fight.", false: "Not rage bait, even if it is angry or critical." } },
];

// ---------- storage: IndexedDB for labels (spikes are binary), localStorage for settings ----------
const store = {
  _db: null,
  async open() {
    if (this._db !== null) return this._db;
    this._db = await new Promise((res) => {
      try {
        const r = indexedDB.open("sky-labeler", 1);
        r.onupgradeneeded = () => { r.result.createObjectStore("labels", { keyPath: "id" }); r.result.createObjectStore("kv"); };
        r.onsuccess = () => res(r.result); r.onerror = () => res(false);
      } catch { res(false); }
    });
    return this._db;
  },
  async req(name, mode, fn) {
    const db = await this.open();
    if (!db) return undefined;
    return new Promise((res, rej) => { const t = db.transaction(name, mode), r = fn(t.objectStore(name)); t.oncomplete = () => res(r?.result); t.onerror = () => rej(t.error); });
  },
  all: () => store.req("labels", "readonly", (s) => s.getAll()),
  get: (id) => store.req("labels", "readonly", (s) => s.get(id)),
  put: (L) => store.req("labels", "readwrite", (s) => s.put(L)).then(() => bc.postMessage({ t: "label", id: L.id })).catch(showErr),
  del: (id) => store.req("labels", "readwrite", (s) => s.delete(id)).then(() => bc.postMessage({ t: "del", id })),
  kvGet: (k) => store.req("kv", "readonly", (s) => s.get(k)),
  kvPut: (k, v) => store.req("kv", "readwrite", (s) => s.put(v, k)).catch(() => {}),
};
const SETTINGS_KEY = "sky-labeler/settings";
let settings = { every: 16, epochs: 10, showOff: false, toUnsure: false, fast: false, active: "sentiment" };
try { Object.assign(settings, JSON.parse(localStorage.getItem(SETTINGS_KEY) || "{}")); } catch { /* storage blocked */ }
const saveSettings = () => { try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch { /* storage blocked */ } };

// Every Bluesky tab has its own sidebar. When one saves a label, the others reload it.
const bc = new BroadcastChannel("sky-labeler");
bc.onmessage = async ({ data }) => {
  const i = labels.findIndex((L) => L.id === data.id);
  if (data.t === "del") { if (i >= 0) labels.splice(i, 1); }
  else {
    const L = await store.get(data.id).catch(() => null);
    if (!L || (i >= 0 && training?.L === labels[i])) return;   // mid-training here: this tab's copy wins
    if (i >= 0) labels.splice(i, 1, L); else labels.push(L);
    if (M) M.current = null;
  }
  if (!byId(settings.active)) settings.active = labels[0]?.id;
  renderTabs(); refreshAll(); wantScore();
};

// ---------- labels ----------
let labels = [];            // [{ id, name, type, instructions, criteria, gatedBy, cases: [{ id, state, gold, split? }], spike, ver, stats, newSince }]
const byId = (id) => labels.find((L) => L.id === id);
const active = () => byId(settings.active) ?? labels[0];
const qOf = (L) => ({ type: L.type, instructions: L.instructions, criteria: L.criteria });
const optNames = (L) => (L.type === "noul" ? ["true", "false"] : Object.keys(L.criteria));
const optText = (L, o) => (L.type === "noul" ? (o === "true" ? "yes" : "no") : o);
const optKey = (L, o, i) => (L.type === "noul" ? (o === "true" ? "y" : "n") : String(i + 1));
const nextPos = () => labels.reduce((m, L) => Math.max(m, L.pos ?? 0), -1) + 1;
function newLabel(t) { return { ...structuredClone(t), cases: [], spike: null, ver: 0, stats: null, newSince: 0, nAdded: 0, pos: nextPos() }; }

// ---------- posts on the page ----------
const posts = new Map();    // ref ("handle/rkey") -> { ref, handle, rkey, did, uri, state, text, dom, res: { labelId: { v, probs, top, conf } } }
let order = [], near = new Set(), focusRef = null;

function stateOf(post) {
  const r = post.record ?? {}, e = post.embed;
  let s = (r.text ?? "").trim();
  const media = e?.$type === "app.bsky.embed.recordWithMedia#view" ? e.media : e;
  for (const im of media?.images ?? []) s += `\n[image${im.alt ? ": " + im.alt : ""}]`;
  if (media?.$type === "app.bsky.embed.video#view") s += `\n[video${media.alt ? ": " + media.alt : ""}]`;
  if (media?.external) s += `\n[link: ${media.external.title || media.external.uri}${media.external.description ? " - " + media.external.description : ""}]`;
  const q = e?.$type === "app.bsky.embed.recordWithMedia#view" ? e.record?.record : e?.$type === "app.bsky.embed.record#view" ? e.record : null;
  if (q?.value?.text) s += `\n[quoting @${q.author?.handle ?? "someone"}: ${q.value.text}]`;
  return s.trim().slice(0, 1500);
}

async function xrpc(m, params) {
  const u = new URL(API + m);
  for (const [k, v] of Object.entries(params)) for (const x of [v].flat()) if (x != null) u.searchParams.append(k, x);
  const r = await fetch(u);
  if (!r.ok) { let msg = ""; try { msg = (await r.json()).message ?? ""; } catch { /* not JSON */ } throw new Error(`${m}: HTTP ${r.status} ${msg}`.trim()); }
  return r.json();
}
const dids = new Map();
async function didOf(h) {
  if (h.startsWith("did:")) return h;
  if (!dids.has(h)) dids.set(h, xrpc("com.atproto.identity.resolveHandle", { handle: h }).then((r) => r.did).catch(() => null));
  return dids.get(h);
}

// The text the model reads comes from the AppView, built the same way as on the web page, so answers
// given here and there are the same cases. If the AppView has no copy, the text on screen stands in.
let resolving = false, resolveAgain = false;
async function resolvePosts() {
  if (resolving) { resolveAgain = true; return; }
  resolving = true;
  try {
    for (;;) {
      resolveAgain = false;
      const todo = [...order.filter((r) => near.has(r)), ...order].map((r) => posts.get(r)).filter((p) => p && p.state === undefined);
      const batch = [...new Set(todo)].slice(0, 25);
      if (!batch.length) { if (resolveAgain) continue; break; }
      for (const p of batch) if (!p.did) { p.did = await didOf(p.handle); p.looked = true; }
      const uriOf = (p) => `at://${p.did}/app.bsky.feed.post/${p.rkey}`;
      const ask = batch.filter((p) => p.did);
      let got = [];
      if (ask.length) try { got = (await xrpc("app.bsky.feed.getPosts", { uris: ask.map(uriOf) })).posts ?? []; } catch (e) { console.warn("getPosts", e); }
      const by = new Map(got.map((x) => [x.uri, x]));
      for (const p of batch) {
        const x = p.did && by.get(uriOf(p));
        if (x) { p.uri = x.uri; p.state = stateOf(x); p.text = x.record?.text ?? ""; p.author = x.author?.handle ?? p.handle; continue; }
        if (!p.looked) { p.did = null; continue; }      // the DID read from the avatar was wrong: look the handle up
        p.uri = p.did ? uriOf(p) : `at://${p.handle}/app.bsky.feed.post/${p.rkey}`;
        p.state = p.dom ?? ""; p.text = p.state; p.author = p.handle; p.fromDom = true;
      }
      wantView(); renderCard(); wantScore();
    }
  } catch (e) { showErr(e); }
  resolving = false;
}

// ---------- the model: engine for scoring, trainer for training, both on one GPU device ----------
let C = null, Bk = null, M = null;   // creator.js, backends.js, the loaded base { manifest, weights, tok, device, engine }
let modelErr = null, modelP = null;
function loadModel() {
  return modelP ??= (async () => {
    if (!navigator.gpu) throw new Error("This browser has no WebGPU, so posts are not scored and labels cannot train here. You can still answer; the answers are kept.");
    $("env").textContent = "Loading the 11 MB model…";
    [C, Bk] = await Promise.all([import(VENDOR + "decider-lora-creator/web/creator.js"), import(VENDOR + "decider-lora-creator/web/backends.js")]);
    const [{ SpikeEngine }, tokMod] = await Promise.all([import(VENDOR + "adapter-library/web/engine.js"), import(VENDOR + "tokenizers/tokenizers.mjs")]);
    const b = MODELS + BASE + "/";
    const [manifest, weights, tok] = await Promise.all([fetch(b + "manifest.json").then((r) => r.json()),
      fetch(b + "weights.bin").then((r) => r.arrayBuffer()), C.loadTokenizer(b + "tokenizer.json", tokMod)]);
    const adapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
    if (!adapter) throw new Error("No WebGPU adapter is available on this device.");
    const device = await adapter.requestDevice({ requiredLimits: { maxStorageBufferBindingSize: adapter.limits.maxStorageBufferBindingSize, maxBufferSize: adapter.limits.maxBufferSize } });
    device.lost.then((i) => { modelErr = new Error(`The GPU device was lost (${i.message}). Reload the page; your labels are kept.`); showErr(modelErr); });
    const engine = await SpikeEngine.create(device, manifest, weights.slice(0), LIMITS);
    M = { manifest, weights, tok, device, engine, current: null, info: adapter.info };
    $("env").textContent = `Model on ${adapter.info?.vendor || "GPU"} ${adapter.info?.architecture || ""}`.trim();
    console.log("model loaded", adapter.info?.vendor, adapter.info?.architecture, adapter.info?.description);
    return M;
  })().catch((e) => { modelErr = e; $("env").textContent = "No model"; showErr(e); throw e; });
}

function batches(seqs) {
  const out = []; let cur = [], tk = 0, ps = 0;
  for (const s of seqs) {
    if (cur.length && (tk + s.ids.length > LIMITS.maxTokens || cur.length >= LIMITS.maxSeqs || ps + s.pos.length > LIMITS.maxPos)) { out.push(cur); cur = []; tk = 0; ps = 0; }
    cur.push(s); tk += s.ids.length; ps += s.pos.length;
  }
  if (cur.length) out.push(cur);
  return out;
}
async function scoreRecs(L, recs) {
  const q = qOf(L), opts = C.optionsOf(q), names = opts.map(([o]) => o), T = L.spike.sm.temps?.[L.type] ?? 1, ver = L.ver;
  if (M.current !== `${L.id}#${ver}`) { M.engine.setSpike(L.spike.sm, L.spike.bytes); M.current = `${L.id}#${ver}`; }
  const seqs = recs.map((rec) => ({ rec, ...M.tok.build(L.type, L.instructions, opts, rec.state) }));
  for (const b of batches(seqs)) {
    const z = await M.engine.score(b);
    b.forEach((s, i) => {
      const p = C.softmax(z[i], T), top = p.indexOf(Math.max(...p));
      s.rec.res[L.id] = { v: ver, probs: Object.fromEntries(names.map((o, j) => [o, p[j]])), top: names[top], conf: p[top] };
    });
  }
}
let scoring = false, scoreAgain = false;
async function wantScore() {
  if (scoring) { scoreAgain = true; return; }
  if (modelErr || !labels.some((L) => L.spike)) return;
  scoring = true;
  try {
    await loadModel();
    do {
      scoreAgain = false;
      for (;;) {
        let worked = false;
        const pri = [...order.filter((r) => near.has(r)), ...order.filter((r) => !near.has(r))].map((r) => posts.get(r));
        for (const L of labels) {
          if (!L.spike) continue;
          const todo = pri.filter((p) => p?.state && p.res[L.id]?.v !== L.ver).slice(0, 16);
          if (!todo.length) continue;
          await scoreRecs(L, todo);
          worked = true;
          wantView(); if (todo.some((p) => p.ref === focusRef)) renderCard();
        }
        if (!worked) break;
      }
    } while (scoreAgain);
  } catch (e) { if (!modelErr) showErr(e); }
  scoring = false;
}

// ---------- answers ----------
function caseOf(L, p) { return p?.uri ? L.cases.find((x) => x.id === p.uri) : undefined; }
function setLabel(p, o) {
  const L = active(); if (!L || !p?.state) return;
  let c = caseOf(L, p);
  if (!o) { if (c) L.cases.splice(L.cases.indexOf(c), 1); }
  else if (c) { if (c.gold[L.id] !== o) { c.gold[L.id] = o; L.newSince++; } }
  else {
    c = { id: p.uri, state: p.state, gold: { [L.id]: o } };
    if (L.nAdded % 5 === 4) c.split = "test";   // every fifth answer is held out to measure the spike
    L.nAdded++; L.newSince++;
    L.cases.push(c);
  }
  store.put(L); renderTabs(); refreshAll();
  if (L.newSince >= settings.every && trainable(L).ok) queueTrain(L);
}
function trainable(L) {
  const tr = L.cases.filter((c) => c.split !== "test");
  const kinds = new Set(tr.map((c) => c.gold[L.id]));
  if (tr.length < MIN_TRAIN) return { ok: false, why: `${MIN_TRAIN - tr.length} more to train` };
  if (kinds.size < 2) return { ok: false, why: "needs at least two different answers" };
  return { ok: true };
}
function uncertainty(L, r) {
  if (!r) return -1;
  if (L.type === "noul") return 1 - Math.abs(2 * r.probs.true - 1);
  return 1 - r.conf;
}
function jumpUnsure() {
  const L = active(); if (!L) return;
  const done = new Set(L.cases.map((c) => c.id)), from = order.indexOf(focusRef);
  let best = null, bestU = -1;
  order.forEach((ref, i) => {
    const p = posts.get(ref);
    if (!p?.state || done.has(p.uri) || ref === focusRef) return;
    const r = p.res[L.id], u = r?.v === L.ver ? uncertainty(L, r) : -1;
    if (u > bestU || (!best && i > from)) { best = ref; bestU = u; }
  });
  if (best) send({ t: "focus", ref: best });
}

// ---------- training ----------
let training = null, stopFlag = false;
const trainQueue = [];
function queueTrain(L) { if (training?.L !== L && !trainQueue.includes(L)) trainQueue.push(L); if (!training) nextTrain(); renderTabs(); }
async function libraryStart() {
  const cached = await store.kvGet("libstart").catch(() => null);
  if (cached?.sm && cached?.bytes) return cached;
  const sp = await Promise.all(LIBRARY.map(async (k) => {
    const [set, id] = k.split("/"), base = `${MODELS}${set}/spikes/${id}`;
    const [sm, b] = await Promise.all([fetch(base + ".json").then((r) => r.json()), fetch(base + ".bin").then((r) => r.arrayBuffer())]);
    return C.unpackSpike(sm, new Uint8Array(b));
  }));
  const merged = Bk.truncateRank(C.mergeSpikes(sp), 8);
  const start = C.packSpike(merged, { id: "library-merge", from: LIBRARY });
  store.kvPut("libstart", start);
  return start;
}
let trainer = null, headTrainer = null;
async function nextTrain() {
  const L = trainQueue.shift();
  if (!L) { training = null; renderTabs(); return; }
  training = { L, step: 0, of: 1, epoch: 0 }; stopFlag = false; renderTabs();
  try {
    const phase = (t) => { training.phase = t; console.log("train:", L.id, t); if (active() === L) renderPanel(); };
    phase("loading the model");
    await loadModel();
    const t0 = performance.now();
    phase("building the start spike");
    const init = await libraryStart();
    phase("loading the trainer");
    const head = settings.fast;
    let backend;
    if (head) {
      if (!headTrainer) headTrainer = await Bk.HeadBackend.create(M.device, M.manifest, M.weights.slice(0), { init });
      else await headTrainer.loadSpike(init.sm, init.bytes);
      backend = headTrainer;
    } else {
      if (!trainer) trainer = await Bk.LoraBackend.create(M.device, M.manifest, M.weights.slice(0), { module: VENDOR + "ettin-wgsl-train/web/train.js", init, pad: M.tok.pad, maxSeqs: LORA.seqs, maxRows: LORA.rows });
      else await trainer.loadSpike(init.sm, init.bytes);
      backend = trainer;
    }
    const decision = { id: L.id, description: L.name, questions: { [L.id]: qOf(L) } };
    const sp = C.splitCases(C.normalizeCases(L.cases), { valFrac: 0.15, seed: 0 });
    const ex = (cs) => C.examples(decision, cs, M.tok.build);
    const data = { train: ex(sp.train), val: ex(sp.val), test: ex(sp.test) };
    const nNew = L.newSince; L.newSince = 0;
    const all = [...data.train, ...data.val, ...data.test];
    if (head) await backend.warm(all, (d, n) => phase(`encoding ${d} of ${n} posts`));   // once per post; later runs reuse it
    // The LoRA trainer takes each minibatch whole, padded to its longest post, so a long question
    // (Topic: 10 options) overflows 16 rows of 512. Size the minibatch to the longest example instead.
    const bs = head ? 16 : Math.max(1, Math.min(LORA.seqs,
      Math.floor(LORA.rows / Math.max(...all.map((x) => x.ids.length))),
      Math.floor(LORA.seqs * 32 / Math.max(...all.map((x) => x.pos.length)))));
    phase("training");
    let res = await C.train(backend, data, { epochs: settings.epochs, lr: head ? 8e-4 : 5e-4, bs, seed: 0 }, (e) => {
      if (e.kind === "step") {
        training.step = e.step; training.of = e.of; training.epoch = e.epoch;
        $("trainbar").firstElementChild.style.width = (100 * e.step / e.of).toFixed(1) + "%";
        if (active() === L) renderPanel();
      }
    }, () => stopFlag);
    if (res.paused) res = await C.finishRun(backend, data, res.checkpoint);
    if (stopFlag && !res.spike) { L.newSince += nNew; throw new Error("Training stopped."); }
    L.spike = { sm: { ...res.spike.sm, id: L.id, description: L.name, questions: decision.questions, base: BASE }, bytes: res.spike.bytes };
    L.ver++;
    L.stats = { test: res.test?.accuracy ?? null, nTest: res.test?.n ?? 0, prior: res.prior?.accuracy ?? null, val: res.val?.accuracy ?? null,
      nTrain: data.train.length, nVal: data.val.length, bestEpoch: res.bestEpoch, mode: head ? "head only" : "LoRA", ms: Math.round(performance.now() - t0), at: Date.now() };
    console.log("trained", L.id, JSON.stringify(L.stats), "bs", bs);
    store.put(L);
  } catch (e) { showErr(e); }
  $("trainbar").firstElementChild.style.width = "0";
  training = null;
  renderTabs(); refreshAll(); wantScore();
  nextTrain();
}

// ---------- what the page shows under each post ----------
function chipsOf(p) {
  if (p.state === undefined) return [];
  if (!p.state) return [{ text: "no text", cls: "wait" }];
  return labels.filter((L) => L.spike).map((L) => {
    const r = p.res[L.id];
    if (!r || r.v !== L.ver) return { text: `${L.name} …`, cls: "wait" };
    const g = L.gatedBy && byId(L.gatedBy), gr = g?.spike && p.res[g.id];
    const gated = gr && gr.v === g.ver && gr.probs.true >= 0.5;
    const title = `${L.name}: ` + optNames(L).map((o) => `${optText(L, o)} ${pct(r.probs[o])}`).join(", ") + (gated ? ` · ${g.name} says yes, so this may be inverted` : "");
    const unsure = uncertainty(L, r) > (L.type === "noul" ? 0.6 : 0.45) ? " unsure" : "";
    if (L.type === "noul") {
      const yes = r.probs.true >= 0.5;
      if (!yes && !settings.showOff) return null;
      return { text: `${L.name} ${pct(r.probs.true)}`, cls: (yes ? "yes" : "off") + unsure, title };
    }
    return { text: `${r.top} ${pct(r.conf)}`, cls: unsure.trim() + (gated ? " gated" : ""), c: r.top, title };
  }).filter(Boolean);
}
let port = null;
const send = (m) => port?.postMessage(m);
function sendView() {
  const L = active();
  const idx = new Map((L?.cases ?? []).map((c) => [c.id, c]));
  const items = {};
  for (const ref of order) {
    const p = posts.get(ref), c = p?.uri && idx.get(p.uri);
    items[ref] = { chips: chipsOf(p), gold: c?.gold?.[L.id] ?? null, held: c?.split === "test", nostate: p.state !== undefined && !p.state };
  }
  send({ t: "view", toUnsure: settings.toUnsure, items, active: L && { id: L.id, name: L.name, type: L.type, spike: !!L.spike,
    opts: optNames(L).map((o, i) => ({ o, text: optText(L, o), key: optKey(L, o, i), title: L.criteria[o] })) } });
}
let viewT = 0;
function wantView() { if (!viewT) viewT = setTimeout(() => { viewT = 0; sendView(); }, 50); }

// ---------- the sidebar: tabs, panel, the focused post ----------
function renderTabs() {
  $("tabs").innerHTML = labels.map((L) => {
    const tr = training?.L === L, q = trainQueue.includes(L);
    const acc = L.stats?.test != null ? `<span class="acc" title="held-out accuracy">${pct(L.stats.test)}</span>` : "";
    return `<button class="tab${L === active() ? " active" : ""}" data-id="${esc(L.id)}">${esc(L.name)} <span class="n">${L.cases.length}</span>${acc}${tr ? ' <span class="spin"></span>' : q ? ' <span class="n">queued</span>' : ""}</button>`;
  }).join("") + `<button class="tab" id="addLabel" title="New label">+ label</button><label class="tab" title="Import a label exported from Sky Labeler">import<input type="file" id="importFile" accept=".json,application/json" hidden></label>`;
  renderPanel();
}
function renderPanel() {
  const L = active();
  if (!L) { $("panel").innerHTML = ""; return; }
  const t = trainable(L), s = L.stats, tr = training?.L === L;
  const nTest = L.cases.filter((c) => c.split === "test").length;
  let stat;
  if (tr) stat = training.step ? `Training: step ${training.step} of ${training.of}, epoch ${training.epoch}. <button id="stopTrain">Stop</button>`
    : `Preparing to train: ${training.phase ?? "waiting"}…`;
  else if (s) stat = `Held out: ${s.nTest ? `${pct(s.test)} right on ${s.nTest} posts, against ${pct(s.prior)} for always giving the most common answer` : "no held-out posts yet"}. Trained (${s.mode ?? "LoRA"}) on ${s.nTrain} in ${(s.ms / 1000).toFixed(0)} s. ${L.newSince} new since.`;
  else stat = t.ok ? `${L.cases.length} answered, ready to train.` : `${L.cases.length} answered (${nTest} held out), ${t.why}.`;
  $("panel").innerHTML = `<div class="stats">${stat}</div><div class="row">
    <button id="trainNow" ${!t.ok || tr ? "disabled" : ""} title="t">Train now</button>
    <button id="nextUnsure" title="u">Least sure</button>
    <button id="editLabel">Edit</button>
    <button id="exportLabel" title="The label, its answers and its spike, as one file">Export</button>
    <button id="exportCases" title="A dataset the spike creator page imports">Cases</button>
    <button id="deleteLabel">Delete</button></div>`;
}
function renderCard() {
  const L = active(), p = posts.get(focusRef);
  if (!p) { $("card").innerHTML = `<p class="muted small" style="margin:0">Scroll Bluesky, or press <kbd>j</kbd>, to pick a post to answer.</p>`; return; }
  const c = L && caseOf(L, p), g = c?.gold?.[L.id], r = L && p.res[L.id], scored = r && r.v === L.ver;
  const text = p.state === undefined ? "Loading the post…" : p.state || "This post has no text, so it is not labelled.";
  let opts = "";
  if (L && p.state) opts = `<p class="q">${esc(L.instructions)}</p>` + optNames(L).map((o, i) => {
    const pr = scored ? r.probs[o] : null;
    return `<button class="opt${g === o ? " on" : ""}" data-o="${esc(o)}" title="${esc(L.criteria[o])}">${pr != null ? `<span class="fill" style="width:${(100 * pr).toFixed(1)}%"></span>` : ""}<span class="name">${esc(optText(L, o))}</span><span class="p">${pr != null ? pct(pr) : ""}</span><kbd>${esc(optKey(L, o, i))}</kbd></button>`;
  }).join("");
  const foot = g ? `<button data-o="" title="Clear (x)">Clear</button>${c.split === "test" ? "<span>held out: this answer measures the spike</span>" : ""}`
    : L?.spike && !scored && p.state ? "<span>scoring…</span>" : "";
  $("card").innerHTML = `<div class="who"><span>@${esc(p.author ?? p.handle)}</span>${p.fromDom ? '<span title="The AppView had no copy, so the label reads the text on screen">(text from the page)</span>' : ""}<a href="https://bsky.app/profile/${esc(p.handle)}/post/${esc(p.rkey)}" target="_blank" rel="noopener">open</a></div>
    <div class="text">${esc(text)}</div>${opts}<div class="foot">${foot}</div>`;
}
function refreshAll() { wantView(); renderCard(); }

$("tabs").addEventListener("click", (e) => {
  const b = e.target.closest(".tab"); if (!b) return;
  if (b.id === "addLabel") return openLabelDlg(null);
  if (b.dataset.id) setActive(b.dataset.id);
});
$("tabs").addEventListener("change", async (e) => {
  if (e.target.id !== "importFile") return;
  try { await importLabel(JSON.parse(await e.target.files[0].text())); } catch (err) { showErr(err); }
  e.target.value = "";
});
function setActive(id) { settings.active = id; saveSettings(); renderTabs(); refreshAll(); }
$("panel").addEventListener("click", async (e) => {
  const L = active(), id = e.target.id;
  if (id === "trainNow") queueTrain(L);
  if (id === "stopTrain") stopFlag = true;
  if (id === "nextUnsure") jumpUnsure();
  if (id === "editLabel") openLabelDlg(L);
  if (id === "exportLabel") exportLabel(L);
  if (id === "exportCases") download(`${L.id}.dataset.json`, JSON.stringify({ decision: { id: L.id, description: L.name, questions: { [L.id]: qOf(L) } }, cases: L.cases }, null, 1));
  if (id === "deleteLabel" && await ask(`Delete the label ${L.name}, its ${L.cases.length} answers and its spike?`)) {
    labels.splice(labels.indexOf(L), 1); store.del(L.id); settings.active = labels[0]?.id; saveSettings(); renderTabs(); refreshAll();
  }
});
$("card").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-o]"), p = posts.get(focusRef);
  if (!b || !p) return;
  setLabel(p, b.dataset.o);
  if (b.dataset.o) { if (settings.toUnsure && active()?.spike) jumpUnsure(); else send({ t: "advance" }); }
});
$("hide").onclick = () => send({ t: "collapse" });
function onKey(k) {
  const L = active();
  if (k === "u") jumpUnsure();
  else if (k === "t" && L && trainable(L).ok) queueTrain(L);
  else if ((k === "[" || k === "]") && labels.length) { const i = labels.indexOf(L); setActive(labels[(i + (k === "]" ? 1 : -1) + labels.length) % labels.length].id); }
  else if (k === "?") { $("settings").open = true; $("settings").scrollIntoView({ behavior: "smooth" }); }
}
// Keys typed while the sidebar has focus go to the page, which owns the post order and the focus.
document.addEventListener("keydown", (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey || e.target.closest("input, textarea, select, dialog")) return;
  if (/^([jkynxut?[\]]|[1-9])$/.test(e.key)) { e.preventDefault(); send({ t: "key", k: e.key }); }
});

// ---------- messages from the page ----------
function onMessage(m) {
  if (m.t === "posts") {
    order = [];
    near = new Set();
    for (const x of m.list) {
      let p = posts.get(x.ref);
      if (!p) { p = { ref: x.ref, handle: x.handle, rkey: x.rkey, did: x.did, res: {} }; posts.set(x.ref, p); }
      if (x.dom) p.dom = x.dom;
      order.push(x.ref);
      if (x.near) near.add(x.ref);
    }
    resolvePosts(); wantView(); wantScore();
  } else if (m.t === "focus") { focusRef = m.ref; renderCard(); }
  else if (m.t === "answer") { setLabel(posts.get(m.ref), m.o); if (focusRef === m.ref) renderCard(); }
  else if (m.t === "key") onKey(m.k);
  else if (m.t === "theme") document.documentElement.dataset.theme = m.dark ? "dark" : "light";
}
const nonce = location.hash.slice(1);
addEventListener("message", (e) => {
  if (e.source !== parent || e.origin !== "https://bsky.app" || e.data?.t !== "skl-port" || e.data.nonce !== nonce || !e.ports[0]) return;
  port?.close();
  port = e.ports[0];
  port.onmessage = (ev) => onMessage(ev.data);
  if (ready) { send({ t: "hello" }); sendView(); }
});

// ---------- label editor ----------
let editing = null;
function openLabelDlg(L) {
  editing = L;
  $("labelDlgTitle").textContent = L ? `Edit ${L.name}` : "New label";
  $("lName").value = L?.name ?? ""; $("lType").value = L?.type ?? "noul"; $("lInstr").value = L?.instructions ?? "";
  $("lYes").value = L?.type === "noul" ? L.criteria.true : ""; $("lNo").value = L?.type === "noul" ? L.criteria.false : "";
  $("lOpts").value = L?.type === "choice" ? Object.entries(L.criteria).map(([k, v]) => `${k}: ${v}`).join("\n") : "";
  $("lGate").innerHTML = `<option value="">nothing</option>` + labels.filter((x) => x.type === "noul" && x !== L).map((x) => `<option value="${esc(x.id)}" ${L?.gatedBy === x.id ? "selected" : ""}>${esc(x.name)}</option>`).join("");
  $("lType").disabled = !!L?.cases.length;   // the answers already given name these options
  $("lErr").textContent = ""; syncType(); $("labelDlg").showModal();
}
function syncType() { const ch = $("lType").value === "choice"; $("lOptsL").hidden = !ch; $("lYesL").hidden = ch; $("lNoL").hidden = ch; }
$("lType").onchange = syncType;
$("labelForm").addEventListener("submit", (e) => {
  if (e.submitter?.value !== "ok") return;
  try {
    const name = $("lName").value.trim(), type = $("lType").value, instructions = $("lInstr").value.trim() || `Does this Bluesky post count as ${name}?`;
    if (!name) throw new Error("Give the label a name.");
    let criteria;
    if (type === "noul") criteria = { true: $("lYes").value.trim() || `The post is ${name}.`, false: $("lNo").value.trim() || `The post is not ${name}.` };
    else {
      criteria = {};
      for (const line of $("lOpts").value.split("\n")) { const i = line.indexOf(":"); const k = (i > 0 ? line.slice(0, i) : line).trim().toLowerCase().replace(/[^\w-]/g, "_"); if (k) criteria[k] = (i > 0 ? line.slice(i + 1) : line).trim() || k; }
      if (Object.keys(criteria).length < 2) throw new Error("A choice needs at least two options.");
      if (editing?.cases.length) { const used = new Set(editing.cases.map((c) => c.gold[editing.id])); const gone = [...used].filter((o) => !(o in criteria)); if (gone.length) throw new Error(`Posts are answered ${gone.join(", ")}; keep those options.`); }
    }
    const gatedBy = $("lGate").value || undefined;
    if (editing) {
      const changed = editing.instructions !== instructions || JSON.stringify(editing.criteria) !== JSON.stringify(criteria);
      Object.assign(editing, { name, instructions, criteria, gatedBy });
      if (changed && editing.spike) editing.newSince = Math.max(editing.newSince, settings.every);   // the wording is part of the input: retrain
      store.put(editing);
      if (changed && trainable(editing).ok) queueTrain(editing);
    } else {
      let id = name.toLowerCase().replace(/[^\w]+/g, "_").replace(/^_|_$/g, "") || "label";
      while (byId(id)) id += "_";
      const L = newLabel({ id, name, type, instructions, criteria, gatedBy });
      labels.push(L); store.put(L); settings.active = id; saveSettings();
    }
    renderTabs(); refreshAll();
  } catch (err) { e.preventDefault(); $("lErr").textContent = err.message; }
});
// confirm() is unreliable in a cross-origin frame, so questions use a dialog
function ask(text) {
  return new Promise((res) => {
    $("askText").textContent = text;
    $("askDlg").onclose = () => res($("askDlg").returnValue === "yes");
    $("askDlg").returnValue = ""; $("askDlg").showModal();
  });
}

// ---------- export / import ----------
function b64(u8) { let s = ""; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); }
function download(name, text) { const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([text], { type: "application/json" })); a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000); }
function exportLabel(L) {
  const { spike, ...rest } = L;
  download(`${L.id}.label.json`, JSON.stringify({ format: "sky-labeler-label", v: 1, label: rest, spike: spike ? { sm: spike.sm, bin: b64(spike.bytes) } : null }));
}
async function importLabel(j, quiet = false) {
  if (j.format !== "sky-labeler-label" || !j.label?.id) throw new Error("That file is not a label exported from Sky Labeler.");
  const L = { ...newLabel({}), ...j.label, spike: j.spike ? { sm: j.spike.sm, bytes: Uint8Array.from(atob(j.spike.bin), (c) => c.charCodeAt(0)) } : null };
  const old = byId(L.id);
  if (old && !quiet && !await ask(`Replace your label ${old.name} (${old.cases.length} answers) with the imported one?`)) return;
  L.pos = old?.pos ?? nextPos();
  if (old) labels.splice(labels.indexOf(old), 1, L); else labels.push(L);
  L.ver = (old?.ver ?? 0) + (L.ver ?? 0) + 1;
  store.put(L); settings.active = L.id; saveSettings(); renderTabs(); refreshAll(); wantScore();
}

// ---------- settings ----------
$("setEvery").value = settings.every; $("setEpochs").value = settings.epochs; $("setOff").checked = settings.showOff;
$("setUnsure").checked = settings.toUnsure; $("setFast").checked = !!settings.fast;
$("setEvery").onchange = () => { settings.every = Math.max(4, +$("setEvery").value || 16); saveSettings(); };
$("setEpochs").onchange = () => { settings.epochs = Math.max(1, +$("setEpochs").value || 10); saveSettings(); };
$("setOff").onchange = () => { settings.showOff = $("setOff").checked; saveSettings(); wantView(); };
$("setUnsure").onchange = () => { settings.toUnsure = $("setUnsure").checked; saveSettings(); wantView(); };
$("setFast").onchange = () => { settings.fast = $("setFast").checked; saveSettings(); };
$("copyLog").onclick = async () => {
  const head = [`Sky Labeler ${chrome.runtime.getManifest().version}`, navigator.userAgent, `WebGPU: ${!!navigator.gpu}`,
    M ? `GPU: ${M.info?.vendor} ${M.info?.architecture} ${M.info?.description ?? ""}` : "model not loaded",
    `labels: ${labels.map((L) => `${L.id} ${L.cases.length} answers${L.spike ? ` spike v${L.ver}` : ""}`).join("; ")}`];
  try { await navigator.clipboard.writeText([...head, ...LOG].join("\n")); $("logNote").textContent = "Copied."; }
  catch { download("sky-labeler-log.txt", [...head, ...LOG].join("\n")); $("logNote").textContent = "Saved as a file."; }
};

// ---------- start ----------
let ready = false;
(async () => {
  labels = (await store.all().catch(() => null)) ?? [];
  if (!labels.length) {
    for (const t of TEMPLATES) labels.push(newLabel(t));
    // starter spikes published next to the web page, when there are any
    const starters = await fetch(STARTERS + "starters.json").then((r) => (r.ok ? r.json() : [])).catch(() => []);
    for (const f of starters) { try { await importLabel(await fetch(STARTERS + f).then((r) => r.json()), true); } catch (e) { console.warn("starter", f, e); } }
    for (const L of labels) store.put(L);
  }
  for (const L of labels) { L.ver ??= 0; L.newSince ??= 0; L.nAdded ??= L.cases.length; }
  labels.sort((a, b) => (a.pos ?? 0) - (b.pos ?? 0));   // IndexedDB returns them by id
  if (!byId(settings.active)) settings.active = labels[0]?.id;
  renderTabs(); renderCard();
  $("env").textContent = navigator.gpu ? (labels.some((L) => L.spike) ? "Loading the model…" : "Answer posts to train a label") : "No WebGPU here: you can answer, not train";
  ready = true;
  if (port) { send({ t: "hello" }); sendView(); }
  wantScore();
  console.log("sidebar ready", labels.length, "labels");
})();

// test hook
globalThis.__sky = { labels: () => labels, posts, get order() { return order; }, get focus() { return focusRef; }, get training() { return training; }, settings, loadModel, queueTrain, setLabel, active, jumpUnsure, goto: (ref) => send({ t: "focus", ref }) };
