// Sky Labeler's shared core: labels and answers (IndexedDB), the model on the GPU, scoring and training.
// The sidebar (sidebar.js) and the thread map (map.js) both import it. Each page has its own copy of the
// model; labels are shared through IndexedDB, and a BroadcastChannel tells the other pages when one changes.
// A page plugs its UI in through `hooks`.

export const EXP = "https://austegard.com/experiments/";          // model weights and library spikes (data)
export const VENDOR = new URL("vendor/", import.meta.url).href;    // engine, trainer and tokenizer (code ships in the extension)
export const API = "https://public.api.bsky.app/xrpc/";
export const BASE = "base31";
export const MODELS = EXP + "adapter-library/web/models/";
// The shared head: one decision head trained on the starter answers of all five default labels, then frozen
// (oaustegard/experiments sky-labeler-nested-rank, Round 2, and sky-labeler-starters/run/train_shared.py).
// A label trained against it stores only its rank-2 LoRA, 89,600 bytes, and names the head in
// sm.sharedHead; withHead() attaches the head before the engine or the trainer reads the spike. The head
// (133 KB) ships inside the extension, so a stored label can always find it, and it never changes: a new
// head would get a new id. Spikes from Sky Labeler 0.4 carry a head of their own and still work.
export const HEAD_ID = "sky-head-v1";
const HEAD_URL = new URL(`heads/${HEAD_ID}`, import.meta.url).href;
export const RANK = 2;   // rank 2 scores as well as rank 8 when trained from scratch (sky-labeler-nested-rank, Round 1)
const LIBRARY = ["workflows/agent_trace_observability", "workflows/customer_service", "workflows/invoice_processing",
  "workflows/security_incidents", "everyday/transactions", "everyday/emails", "everyday/reviews"];
// Starter labels: the default labels trained on answers a teacher model (Sonnet) gave to about a thousand
// posts, published as data next to the model (oaustegard/experiments sky-labeler-starters). v2 holds the
// rank-2 spikes trained against the shared head; out/ itself keeps 0.4's rank-8 starters.
export const STARTERS = EXP + "sky-labeler-starters/out/v2/";
export const LIMITS = { maxTokens: 4096, maxSeqs: 16, maxPos: 2048 };
const LORA = { seqs: 16, rows: 16 * 512 };   // the WGSL trainer's buffer sizes; its option pool is seqs * 32
export const MIN_TRAIN = 8;
export const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
export const pct = (x) => (x == null ? "–" : Math.round(100 * x) + "%");

// What a page does when the core has news. Pages replace these.
export const hooks = {
  env: (text) => {},                 // a one-line status of the model
  error: (e) => console.error(e),
  labels: () => {},                  // labels were added, removed, reloaded or answered
  train: (L, t) => {},               // training progress: t = { L, phase, step, of, epoch }
  trained: (L) => {},                // a training run ended (L.spike is new, or it failed)
};

// ---------- a log you can copy (the relay that austegard.com pages use needs that origin's token) ----------
export const LOG = [];
const t0 = performance.now();
function log(level, ...a) {
  const msg = a.map((x) => (x instanceof Error ? x.stack || x.message : typeof x === "string" ? x : JSON.stringify(x))).join(" ");
  LOG.push(`${((performance.now() - t0) / 1000).toFixed(1)}s ${level} ${msg}`);
  if (LOG.length > 500) LOG.shift();
}
for (const k of ["log", "warn", "error"]) { const f = console[k].bind(console); console[k] = (...a) => { log(k, ...a); f(...a); }; }
addEventListener("error", (e) => log("uncaught", e.error ?? e.message));
addEventListener("unhandledrejection", (e) => log("unhandled", e.reason));

// ---------- the default labels (definitions only; they train from your answers) ----------
export const TEMPLATES = [
  { id: "sentiment", name: "Sentiment", type: "choice", gatedBy: "sarcasm",
    instructions: "What feeling does the author of this Bluesky post express?",
    criteria: { positive: "Happy, pleased, excited, grateful or approving.", negative: "Angry, sad, worried, annoyed or disapproving.",
      neutral: "No clear feeling: information, a question or a plain statement.", mixed: "Both clearly positive and clearly negative feelings." } },
  { id: "sarcasm", name: "Sarcasm", type: "noul", instructions: "Is this Bluesky post sarcastic or ironic?",
    criteria: { true: "The post is sarcastic or ironic: it means something different from, often the opposite of, what it literally says.", false: "The post means what it says." } },
  { id: "shitpost", name: "Shitpost", type: "noul", instructions: "Is this Bluesky post a shitpost?",
    criteria: { true: "A shitpost: deliberately absurd, silly or low-effort, posted for laughs rather than to inform or argue.", false: "Not a shitpost: the post means to inform, argue, share or connect." } },
  { id: "topic", name: "Topic", type: "choice", multi: true, instructions: "What is this Bluesky post about? Pick every topic that fits.",
    criteria: { politics: "Politics, government, elections, policy or activism.", news: "A current event or a news story, on any subject.",
      ai: "Artificial intelligence: chatbots and language models, AI image or video generators, AI companies, AI research, or arguments about AI.",
      tech: "Software, gadgets, the internet or other technology besides AI.", business: "Business and the economy: companies, markets, money, jobs or trade.",
      science: "Science, medicine, nature, space or research.", culture: "Books, film, TV, music, games, art or fandom.", sports: "Sports, fitness or the outdoors.",
      personal: "The author's own life: family, work, health, pets, food or a day out.", humor: "Jokes, memes or wordplay.",
      bluesky: "Bluesky itself, other social media, or the people on it.", other: "None of the above." } },
  { id: "ragebait", name: "Rage bait", type: "noul", instructions: "Is this Bluesky post rage bait?",
    criteria: { true: "Rage bait: written to provoke outrage or pile-ons, by exaggerating, misrepresenting or picking a fight.", false: "Not rage bait, even if it is angry or critical." } },
];

// Earlier wordings of the templates. A label that still has one of them was never edited, so it is
// moved to the current wording when it loads (see upgrade). Answers keep their option names.
const RETIRED = {
  topic: [{ type: "choice", instructions: "What is this Bluesky post mainly about?",
    criteria: { politics: "Politics, government, elections, policy or activism.", news: "Current events, disasters, crime or business that are not mainly political.",
      tech: "Software, AI, gadgets or the internet.", science: "Science, medicine, nature, space or research.",
      culture: "Books, film, TV, music, games, art or fandom.", sports: "Sports, fitness or the outdoors.",
      personal: "The author's own life: family, work, health, pets, food or a day out.", humor: "Jokes, memes or wordplay with no other main subject.",
      bluesky: "Bluesky itself, other social media, or the people on it.", other: "None of the above." } }],
};

// ---------- storage: IndexedDB for labels (spikes are binary), localStorage for settings ----------
export const store = {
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
  put: (L) => store.req("labels", "readwrite", (s) => s.put(L)).then(() => bc.postMessage({ t: "label", id: L.id })).catch((e) => hooks.error(e)),
  del: (id) => store.req("labels", "readwrite", (s) => s.delete(id)).then(() => bc.postMessage({ t: "del", id })),
  kvGet: (k) => store.req("kv", "readonly", (s) => s.get(k)),
  kvPut: (k, v) => store.req("kv", "readwrite", (s) => s.put(v, k)).catch(() => {}),
};
// Settings are shared by every page of the extension. A page writes only the keys it changes, so two
// open pages do not undo each other's settings.
const SETTINGS_KEY = "sky-labeler/settings";
export const settings = { every: 16, epochs: 10, showOff: false, toUnsure: false, fast: false, active: "sentiment", hideNoAuth: true };
const readSettings = () => { try { return JSON.parse(localStorage.getItem(SETTINGS_KEY) || "{}"); } catch { return {}; } };
Object.assign(settings, readSettings());
export function setSetting(k, v) {
  settings[k] = v;
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...readSettings(), [k]: v })); } catch { /* storage blocked */ }
}

// Every open page has its own copy of the labels. When one saves a label, the others reload it.
const bc = new BroadcastChannel("sky-labeler");
bc.onmessage = async ({ data }) => {
  const i = labels.findIndex((L) => L.id === data.id);
  if (data.t === "del") { if (i >= 0) labels.splice(i, 1); }
  else {
    const L = await store.get(data.id).catch(() => null);
    if (!L || (i >= 0 && T.training?.L === labels[i])) return;   // mid-training here: this page's copy wins
    if (i >= 0) labels.splice(i, 1, L); else labels.push(L);
    if (ML.M) ML.M.current = null;
  }
  hooks.labels();
};

// ---------- labels ----------
export const labels = [];   // [{ id, name, type, multi?, instructions, criteria, gatedBy, cases: [{ id, state, gold, split? }], spike, ver, stats, newSince }]
export const byId = (id) => labels.find((L) => L.id === id);
export const qOf = (L) => ({ type: L.type, instructions: L.instructions, criteria: L.criteria });
export const optNames = (L) => (L.type === "noul" ? ["true", "false"] : Object.keys(L.criteria));
export const optText = (L, o) => (L.type === "noul" ? (o === "true" ? "yes" : "no") : o);
// The number row answers a choice: 1-9, 0, - and = are its first twelve options; later options have no key.
export const KEYS = "1234567890-=";
export const optKey = (L, o, i) => (L.type === "noul" ? (o === "true" ? "y" : "n") : KEYS[i] ?? "");
export const optOfKey = (L, k) => (k.length === 1 && KEYS.includes(k) ? optNames(L)[KEYS.indexOf(k)] : undefined);
// A choice label with multi set takes any number of its options per post: a news story about AI is news and ai.
// Its answer is stored as the option's name when there is one, else as { option: 1, ... }, which the
// trainer reads as an even split between them.
export const isMulti = (L) => L?.type === "choice" && !!L.multi;
export function goldOpts(L, g) {
  if (g == null || g === "") return [];
  if (typeof g === "string") return [g];
  return optNames(L).filter((o) => g[o] > 0);
}
export const goldOf = (L, c) => goldOpts(L, c?.gold?.[L.id]);
// A case from a starter holds the teacher's answer, not yours: it trains the label, but it is never held
// out to measure it, never shown as your answer, and your own answer to the post replaces it.
export const isTeacher = (c) => c?.source === "teacher";
export const yours = (L) => L.cases.filter((c) => !isTeacher(c));
export const answerOf = (L, c) => (c && !isTeacher(c) ? goldOf(L, c) : []);
// The options a score picks, most likely first: the top one, and for a multi label every option at least
// half as likely as the top one and over 15%. A post the spike reads as half news, half ai is both.
export function picks(L, r) {
  if (!r) return [];
  if (!isMulti(L)) return [r.top];
  if (r.picks) return r.picks;   // the map asks for every dot on every frame
  const cut = Math.max(0.15, r.conf / 2);
  return (r.picks = optNames(L).filter((o) => o === r.top || r.probs[o] >= cut).sort((a, b) => r.probs[b] - r.probs[a]));
}
// A score as a chip reads: "news 82%", or for a post with several options "ai + news".
export function scoreText(L, r) {
  const os = picks(L, r);
  return os.length > 1 ? os.map((o) => optText(L, o)).join(" + ") : `${optText(L, r.top)} ${pct(r.conf)}`;
}
export const nextPos = () => labels.reduce((m, L) => Math.max(m, L.pos ?? 0), -1) + 1;
export function newLabel(t) { return { ...structuredClone(t), cases: [], spike: null, ver: 0, stats: null, newSince: 0, nAdded: 0, pos: nextPos() }; }

// Loads the labels from IndexedDB; on first use, the templates and any starter spikes.
export async function loadLabels() {
  labels.length = 0;
  labels.push(...((await store.all().catch(() => null)) ?? []));
  if (!labels.length) {
    for (const t of TEMPLATES) labels.push(newLabel(t));
    // the starters for the default labels, when they can be fetched
    for (const s of await starters()) {
      const L = byId(s.id);
      if (L) await fetchStarter(s).then((j) => addStarter(L, j, s, { save: false })).catch((e) => console.warn("starter", s.id, e));
    }
    for (const L of labels) store.put(L);
  }
  for (const L of labels) { L.ver ??= 0; L.newSince ??= 0; L.nAdded ??= yours(L).length; upgrade(L); }
  labels.sort((a, b) => (a.pos ?? 0) - (b.pos ?? 0));   // IndexedDB returns them by id
  return labels;
}

// A label still worded as an earlier template takes the current wording. Its spike learned the old
// wording, so it retrains at the next answer.
function upgrade(L) {
  const t = TEMPLATES.find((x) => x.id === L.id), same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  if (!t || L.type !== t.type || (L.instructions === t.instructions && same(L.criteria, t.criteria))) return;
  if (!(RETIRED[L.id] ?? []).some((w) => w.type === L.type && w.instructions === L.instructions && same(w.criteria, L.criteria))) return;
  L.instructions = t.instructions; L.criteria = structuredClone(t.criteria);
  if (t.multi) L.multi = true;
  if (L.spike) L.newSince = Math.max(L.newSince, settings.every);
  console.log("label", L.id, "moved to the current template wording");
  store.put(L);
}

// ---------- Bluesky ----------
// The text the model reads: the post, image and video alt text, a link card, and a quoted post. Built the
// same way on the web page, in the sidebar and in the map, so an answer given in one is the same case in all.
export function stateOf(post) {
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

export async function xrpc(m, params, { signal } = {}) {
  const u = new URL(API + m);
  for (const [k, v] of Object.entries(params)) for (const x of [v].flat()) if (x != null) u.searchParams.append(k, x);
  const r = await fetch(u, { signal });
  if (!r.ok) {
    let msg = ""; try { msg = (await r.json()).message ?? ""; } catch { /* not JSON */ }
    const e = new Error(`${m}: HTTP ${r.status} ${msg}`.trim()); e.status = r.status; throw e;
  }
  return r.json();
}
const dids = new Map();
export async function didOf(h) {
  if (h.startsWith("did:")) return h;
  if (!dids.has(h)) dids.set(h, xrpc("com.atproto.identity.resolveHandle", { handle: h }).then((r) => r.did).catch(() => null));
  return dids.get(h);
}

// ---------- the model: engine for scoring, trainer for training, both on one GPU device ----------
// ML.C is creator.js, ML.Bk backends.js, ML.M the loaded base { manifest, weights, tok, device, engine },
// ML.H the shared head { sm: { id, head }, bytes }
export const ML = { C: null, Bk: null, M: null, H: null, err: null, p: null };
export function loadModel() {
  return ML.p ??= (async () => {
    if (!navigator.gpu) throw new Error("This browser has no WebGPU, so posts are not scored and labels cannot train here. You can still answer; the answers are kept.");
    hooks.env("Loading the 11 MB model…");
    [ML.C, ML.Bk] = await Promise.all([import(VENDOR + "decider-lora-creator/web/creator.js"), import(VENDOR + "decider-lora-creator/web/backends.js")]);
    const [engineMod, tokMod] = await Promise.all([import(VENDOR + "adapter-library/web/engine.js"), import(VENDOR + "tokenizers/tokenizers.mjs")]);
    const { SpikeEngine } = engineMod;
    const b = MODELS + BASE + "/";
    const [manifest, weights, tok, headSm, headBytes] = await Promise.all([fetch(b + "manifest.json").then((r) => r.json()),
      fetch(b + "weights.bin").then((r) => r.arrayBuffer()), ML.C.loadTokenizer(b + "tokenizer.json", tokMod),
      fetch(HEAD_URL + ".json").then((r) => r.json()), fetch(HEAD_URL + ".bin").then((r) => r.arrayBuffer())]);
    if (headSm.id !== HEAD_ID) throw new Error(`The shared head file is ${headSm.id}, not ${HEAD_ID}.`);
    ML.H = { sm: headSm, bytes: new Uint8Array(headBytes) };
    const adapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
    if (!adapter) throw new Error("No WebGPU adapter is available on this device.");
    const device = await adapter.requestDevice({ requiredLimits: { maxStorageBufferBindingSize: adapter.limits.maxStorageBufferBindingSize, maxBufferSize: adapter.limits.maxBufferSize } });
    device.lost.then((i) => { ML.err = new Error(`The GPU device was lost (${i.message}). Reload the page; your labels are kept.`); hooks.error(ML.err); });
    const engine = await SpikeEngine.create(device, manifest, weights.slice(0), LIMITS);
    ML.STACK = engineMod.STACK_RANK ?? 32;
    ML.M = { manifest, weights, tok, device, engine, current: null, info: adapter.info };
    hooks.env(`Model on ${adapter.info?.vendor || "GPU"} ${adapter.info?.architecture || ""}`.trim());
    console.log("model loaded", adapter.info?.vendor, adapter.info?.architecture, adapter.info?.description);
    return ML.M;
  })().catch((e) => { ML.err = e; hooks.env("No model"); hooks.error(e); throw e; });
}

export function batches(seqs) {
  const out = []; let cur = [], tk = 0, ps = 0;
  for (const s of seqs) {
    if (cur.length && (tk + s.ids.length > LIMITS.maxTokens || cur.length >= LIMITS.maxSeqs || ps + s.pos.length > LIMITS.maxPos)) { out.push(cur); cur = []; tk = 0; ps = 0; }
    cur.push(s); tk += s.ids.length; ps += s.pos.length;
  }
  if (cur.length) out.push(cur);
  return out;
}
// One scoring call at a time on the engine: it holds one stack of spikes, and engine.score reads the stack's
// heads after its GPU readback, so a second caller (a page's scoring, training's held-out check) waits its turn.
let engineLock = Promise.resolve();
function withEngine(fn) { const p = engineLock.then(fn); engineLock = p.catch(() => {}); return p; }
// The engine holds every trained label's spike at once, side by side in its rank-32 LoRA buffer (16 labels
// at rank 2; a 0.4 spike at rank 8 takes four times the room), and each sequence names its label's slot.
// So scoring another label swaps nothing, and one batch can hold several labels. Labels that do not fit in
// one stack form the next one.
const slotKey = (L) => `${L.id}#${L.ver}`;
function stacksOf() {
  const out = [];
  let cur = [], used = 0;
  for (const L of labels.filter((x) => x.spike)) {
    const r = L.spike.sm.layers[0].Wqkv.r;
    if (cur.length && used + r > ML.STACK) { out.push(cur); cur = []; used = 0; }
    cur.push(L); used += r;
  }
  if (cur.length) out.push(cur);
  return out;
}
// Scores records for several labels: jobs = [{ L, recs }]; each record gets res[L.id] = { v, probs, top, conf }.
export async function scoreMany(jobs) {
  const { C, M } = ML;
  const stacks = stacksOf();
  for (const st of stacks) {
    const mine = jobs.filter((j) => j.L.spike && st.includes(j.L) && j.recs.length);
    if (!mine.length) continue;
    const key = st.map(slotKey).join(" ");
    const seqs = mine.flatMap(({ L, recs }) => {
      const opts = C.optionsOf(qOf(L)), slot = st.indexOf(L);
      return recs.map((rec) => ({ rec, L, ver: L.ver, slot, names: opts.map(([o]) => o), ...M.tok.build(L.type, L.instructions, opts, rec.state) }));
    });
    for (const b of batches(seqs)) {
      const z = await withEngine(() => {
        if (M.current !== key) { M.engine.setStack(st.map((L) => C.withHead(L.spike, ML.H))); M.current = key; }
        return M.engine.score(b);
      });
      b.forEach((s, i) => {
        const p = C.softmax(z[i], s.L.spike.sm.temps?.[s.L.type] ?? 1), top = p.indexOf(Math.max(...p));
        s.rec.res[s.L.id] = { v: s.ver, probs: Object.fromEntries(s.names.map((o, j) => [o, p[j]])), top: s.names[top], conf: p[top] };
      });
    }
  }
}
export const scoreRecs = (L, recs) => scoreMany([{ L, recs }]);

// ---------- answers ----------
export const caseOf = (L, p) => (p?.uri ? L.cases.find((x) => x.id === p.uri) : undefined);
// Records the answer o to label L for post p ({ uri, state }), and queues training when enough new answers
// have come in. o is an option, "" to clear, or a list of options. On a multi label one option is added to
// the answer, or taken out of it when it is there.
export function answer(L, p, o) {
  if (!L || !p?.state || !p.uri) return;
  let c = caseOf(L, p);
  let os = Array.isArray(o) ? o : o ? [o] : [];
  if (isMulti(L) && !Array.isArray(o) && o) { const had = answerOf(L, c); os = had.includes(o) ? had.filter((x) => x !== o) : [...had, o]; }
  os = optNames(L).filter((x) => os.includes(x));
  if (!isMulti(L)) os = os.slice(0, 1);
  const g = os.length > 1 ? Object.fromEntries(os.map((x) => [x, 1])) : os[0];
  const mine = c && !isTeacher(c);
  if (!g) { if (mine) L.cases.splice(L.cases.indexOf(c), 1); else return; }
  else if (mine) { if (JSON.stringify(c.gold[L.id]) !== JSON.stringify(g)) { c.gold[L.id] = g; L.newSince++; } }
  else {
    if (c) L.cases.splice(L.cases.indexOf(c), 1);   // your answer takes the place of the teacher's
    c = { id: p.uri, state: p.state, gold: { [L.id]: g } };
    if (L.nAdded % 5 === 4) c.split = "test";   // every fifth answer is held out to measure the spike
    L.nAdded++; L.newSince++;
    L.cases.push(c);
  }
  store.put(L);
  hooks.labels();
  if (L.newSince >= settings.every && trainable(L).ok) queueTrain(L);
}
export function trainable(L) {
  const tr = L.cases.filter((c) => c.split !== "test");
  const kinds = new Set(tr.map((c) => goldOf(L, c).join("+")));   // ai and ai + news are different answers
  if (tr.length < MIN_TRAIN) return { ok: false, why: `${MIN_TRAIN - tr.length} more to train` };
  if (kinds.size < 2) return { ok: false, why: "needs at least two different answers" };
  return { ok: true };
}
// 0 when the spike is sure, 1 when it is torn; -1 for no score.
export function uncertainty(L, r) {
  if (!r) return -1;
  if (L.type === "noul") return 1 - Math.abs(2 * r.probs.true - 1);
  if (!isMulti(L)) return 1 - r.conf;
  // a multi label is torn when an option sits near the line between picked and not picked
  const cut = Math.max(0.15, r.conf / 2);
  let d = 1;
  for (const o of optNames(L)) if (o !== r.top) d = Math.min(d, Math.abs(r.probs[o] - cut) / cut);
  return Math.max(0, Math.min(1, 1 - d));
}

// ---------- training ----------
export const T = { training: null, stop: false, queue: [] };
export function queueTrain(L) { if (T.training?.L !== L && !T.queue.includes(L)) T.queue.push(L); if (!T.training) nextTrain(); hooks.labels(); }
// Where a label's training starts, from sky-labeler-nested-rank Rounds 2 and 3 (a new label trained on 32 to 128
// answers, against the start Sky Labeler 0.4 used for every label):
//   the five default labels: the shared head, frozen, and a fresh rank-2 LoRA. The head was trained on them, and
//     frozen it ties a head of their own; the label stores 90 KB.
//   a new yes/no label: the shared head and a fresh rank-2 LoRA, both training (222 KB). On Shitpost and Sarcasm,
//     with a head that had never seen them, it beat the 0.4 start by 0.17 AUC at 32 and at 64 answers and tied or
//     led at 128; training the head beat freezing it.
//   a new choice label: the 0.4 start, the mean of seven library spikes cut to rank 8 (491 KB). On Topic (12
//     options) it led the shared head by 0.12 at 64 answers and by 0.13 at 128, and the same mean cut to rank 2
//     scored lower.
export const sharesHead = (L) => TEMPLATES.some((t) => t.id === L.id);
export const startKind = (L) => (sharesHead(L) ? "shared" : L.type === "noul" ? "head" : "library");
const freshStart = () => (ML.fresh ??= ML.C.freshSpike(ML.M.manifest, ML.H, { rank: RANK, seed: 0 }));
async function libraryStart() {
  const { C, Bk } = ML;
  const cached = await store.kvGet("libstart").catch(() => null);
  if (cached?.sm && cached?.bytes) return cached;
  const sp = await Promise.all(LIBRARY.map(async (k) => {
    const [set, id] = k.split("/"), base = `${MODELS}${set}/spikes/${id}`;
    const [sm, b] = await Promise.all([fetch(base + ".json").then((r) => r.json()), fetch(base + ".bin").then((r) => r.arrayBuffer())]);
    return C.unpackSpike(sm, new Uint8Array(b));
  }));
  const start = C.packSpike(Bk.truncateRank(C.mergeSpikes(sp), 8), { id: "library-merge", from: LIBRARY });
  store.kvPut("libstart", start);
  return start;
}
let trainer = null, headTrainer = null;
async function nextTrain() {
  const L = T.queue.shift();
  if (!L) { T.training = null; hooks.labels(); return; }
  const t = T.training = { L, step: 0, of: 1, epoch: 0 }; T.stop = false; hooks.labels();
  try {
    const phase = (x) => { t.phase = x; console.log("train:", L.id, x); hooks.train(L, t); };
    phase("loading the model");
    const M = await loadModel(), { C, Bk } = ML;
    const t0 = performance.now();
    const kind = startKind(L);
    if (kind === "library") phase("building the start spike");
    const init = kind === "library" ? await libraryStart() : freshStart(), rank = kind === "library" ? 8 : RANK;
    phase("loading the trainer");
    // fast: the head alone trains on the start's frozen encoder, and the label keeps that head
    const head = settings.fast, frozen = !head && kind === "shared";
    let backend;
    if (head) {
      if (!headTrainer) headTrainer = await Bk.HeadBackend.create(M.device, M.manifest, M.weights.slice(0), { init });
      else await headTrainer.loadSpike(init.sm, init.bytes);
      backend = headTrainer;
    } else {
      if (trainer && trainer.rank !== rank) { trainer.t?.destroy?.(); trainer = null; }   // one trainer on the GPU at a time
      if (!trainer) trainer = await Bk.LoraBackend.create(M.device, M.manifest, M.weights.slice(0), { module: VENDOR + "ettin-wgsl-train/web/train.js", init, pad: M.tok.pad, maxSeqs: LORA.seqs, maxRows: LORA.rows, rank, freezeHead: frozen });
      else { trainer.freezeHead = frozen; await trainer.loadSpike(init.sm, init.bytes); }
      backend = trainer;
    }
    const decision = { id: L.id, description: L.name, questions: { [L.id]: qOf(L) } };
    // teacher cases are the trainer's "synthetic" ones: they only train, so your answers pick the epoch and measure it
    const sp = C.splitCases(C.normalizeCases(L.cases.map((c) => (isTeacher(c) ? { ...c, source: "synthetic" } : c))), { valFrac: 0.15, seed: 0 });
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
      if (e.kind === "step") { t.step = e.step; t.of = e.of; t.epoch = e.epoch; hooks.train(L, t); }
    }, () => T.stop);
    if (res.paused) res = await C.finishRun(backend, data, res.checkpoint);
    if (T.stop && !res.spike) { L.newSince += nNew; throw new Error("Training stopped."); }
    const sp1 = frozen ? C.stripHead(res.spike, HEAD_ID) : res.spike;   // the frozen head is not stored with the label
    L.spike = { sm: { ...sp1.sm, id: L.id, description: L.name, questions: decision.questions, base: BASE }, bytes: sp1.bytes };
    L.ver++;
    L.stats = { test: res.test?.accuracy ?? null, nTest: res.test?.n ?? 0, prior: res.prior?.accuracy ?? null, val: res.val?.accuracy ?? null,
      nTrain: data.train.length, nVal: data.val.length, bestEpoch: res.bestEpoch, mode: head ? "head only" : frozen ? "LoRA, shared head" : `LoRA r${rank}, own head`, ms: Math.round(performance.now() - t0), at: Date.now() };
    if (isMulti(L) && sp.test.length) Object.assign(L.stats, await multiScore(L, sp).catch((e) => { console.warn("held-out check", e); return {}; }));
    console.log("trained", L.id, JSON.stringify(L.stats), "bs", bs);
    store.put(L);
  } catch (e) { hooks.error(e); }
  T.training = null;
  hooks.trained(L);
  nextTrain();
}

// The trainer scores a held-out post right when its top option is the answer's top option, which for an
// answer of news and ai is whichever comes first. For a multi label, right is the top option being any
// of the answer's options, and the baseline always gives the option most answers have.
async function multiScore(L, sp) {
  const recs = sp.test.map((c) => ({ state: c.state, res: {}, c }));
  await scoreRecs(L, recs);
  const n = new Map();
  for (const c of [...sp.train, ...sp.val]) for (const o of goldOf(L, c)) n.set(o, (n.get(o) ?? 0) + 1);
  const common = [...n].sort((a, b) => b[1] - a[1])[0]?.[0];
  const hit = (o, c) => goldOf(L, c).includes(o);
  return { test: recs.filter((r) => hit(r.res[L.id].top, r.c)).length / recs.length, prior: recs.filter((r) => hit(common, r.c)).length / recs.length, nTest: recs.length };
}

// A one-line account of a label's state, for the panel under the tabs.
export function labelStatus(L) {
  const t = trainable(L), s = L.stats, tr = T.training?.L === L ? T.training : null;
  const nTest = L.cases.filter((c) => c.split === "test").length;
  if (tr) return tr.step ? `Training: step ${tr.step} of ${tr.of}, epoch ${tr.epoch}.` : `Preparing to train: ${tr.phase ?? "waiting"}…`;
  const nT = L.cases.length - yours(L).length, mine = yours(L).length;
  if (s?.starter) return `Starter spike: it agrees with ${s.teacher ?? "the teacher"} on ${pct(s.test)} of ${s.nTest} posts it did not train on, against ${pct(s.prior)} for always giving the most common ${isMulti(L) ? "option" : "answer"}. Trained on ${s.nTrain} of its answers. ${mine} answers of yours${mine ? `, ${L.newSince} since` : ""}.`;
  if (s) return `Held out: ${s.nTest ? `${pct(s.test)} right on ${s.nTest} posts${isMulti(L) ? " (the top option is one of yours)" : ""}, against ${pct(s.prior)} for always giving the most common ${isMulti(L) ? "option" : "answer"}` : "no held-out posts yet"}. Trained (${s.mode ?? "LoRA"}) on ${s.nTrain} in ${(s.ms / 1000).toFixed(0)} s. ${L.newSince} new since.`;
  const n = `${mine} answered${nT ? `, plus ${nT} from the starter` : ""}`;
  return t.ok ? `${n}, ready to train.` : `${n} (${nTest} held out), ${t.why}.`;
}

// ---------- export / import ----------
function b64(u8) { let s = ""; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); }
export function download(name, text) { const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([text], { type: "application/json" })); a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000); }
// v 2: the spike may leave its head out and name it in sm.sharedHead (Sky Labeler 0.5 and later read it).
export function exportLabel(L) {
  const { spike, ...rest } = L;
  download(`${L.id}.label.json`, JSON.stringify({ format: "sky-labeler-label", v: 2, label: rest, spike: spike ? { sm: spike.sm, bin: b64(spike.bytes) } : null }));
}
// A spike from a file, or null when it needs a shared head this version does not have (the label then retrains).
function spikeFrom(j) {
  if (!j?.sm || !j.bin) return null;
  if (!j.sm.head && j.sm.sharedHead !== HEAD_ID) { console.warn("spike needs head", j.sm.sharedHead, "; have", HEAD_ID); return null; }
  return { sm: j.sm, bytes: Uint8Array.from(atob(j.bin), (ch) => ch.charCodeAt(0)) };
}
export function exportCases(L) {
  const cases = L.cases.map((c) => (isTeacher(c) ? { ...c, source: "synthetic" } : c));   // the creator page's name for them
  download(`${L.id}.dataset.json`, JSON.stringify({ decision: { id: L.id, description: L.name, questions: { [L.id]: qOf(L) } }, cases }, null, 1));
}

// ---------- starters ----------
// starters.json: { head: { id, json, bin, sha256 }, labels: [{ id, file, version, posts, test, prior, nTest }] }
let starterList = null;
export function starters() {
  return starterList ??= fetch(STARTERS + "starters.json").then((r) => (r.ok ? r.json() : {})).then((j) => j.labels ?? []).catch(() => []);
}
export const fetchStarter = (s) => fetch(STARTERS + s.file).then((r) => { if (!r.ok) throw new Error(`${s.file}: HTTP ${r.status}`); return r.json(); });
// Adds a starter to label L and keeps your answers. The teacher's answers replace any from an earlier
// starter, except on posts you answered. When L still has the wording the starter was trained on, its
// spike comes too and L is ready to use; your answers retrain it at the usual count. When you have
// changed the wording, the spike would read a question you no longer ask, so L retrains instead.
// Returns { n, spike }.
// Whether label S, from a file, asks the same question as L, so a spike trained on S reads L's question.
const sameWording = (L, S) => L.type === S.type && L.instructions === S.instructions && JSON.stringify(L.criteria) === JSON.stringify(S.criteria) && isMulti(L) === !!S.multi;
// A test of whether an answer from a file is one L can take: options L has, and several only on a multi label.
function fitsOf(L) {
  const names = optNames(L);
  return (g) => { const os = typeof g === "string" ? [g] : Object.keys(g ?? {}); return os.length > 0 && os.every((o) => names.includes(o)) && (os.length === 1 || isMulti(L)); };
}
export function addStarter(L, j, s = {}, { save = true } = {}) {
  const S = j.label;
  if (j.format !== "sky-labeler-label" || S?.id !== L.id) throw new Error("That is not a starter for this label.");
  const wording = sameWording(L, S), fits = fitsOf(L);
  const mine = yours(L), answered = new Set(mine.map((c) => c.id));
  const teach = S.cases.filter((c) => !answered.has(c.id) && fits(c.gold?.[S.id]))
    .map((c) => ({ id: c.id, state: c.state, gold: { [L.id]: c.gold[S.id] }, source: "teacher" }));
  L.cases = [...mine, ...teach];
  L.starter = { version: s.version ?? S.stats?.at ?? null, n: teach.length };
  const ownTrain = mine.filter((c) => c.split !== "test").length;
  const spike = wording ? spikeFrom(j.spike) : null;
  if (spike) {
    L.spike = spike;
    L.ver++;
    L.stats = { ...S.stats, starter: true, teacher: "Sonnet", nTrain: S.stats?.nTrain ?? teach.length };
    L.newSince = ownTrain;   // your answers are not in the starter's spike yet
  } else L.newSince = Math.max(L.newSince, settings.every);
  if (ML.M) ML.M.current = null;
  console.log("starter", L.id, teach.length, "teacher answers", spike ? "with its spike" : wording ? "without its spike (it needs another head)" : "without its spike (the wording differs)");
  if (save) {
    store.put(L);
    hooks.labels();
    if (L.newSince >= settings.every && trainable(L).ok) queueTrain(L);
  }
  return { n: teach.length, spike: !!spike };
}
// Adds a label from an exported file. When a label with its id is here already, choose(old, mergeable)
// decides: "merge" blends the file into it (see mergeLabel), "replace" (or true) swaps it for the file's,
// anything else keeps it as it is. Returns { L, merged } (merged: mergeLabel's counts), or null.
export async function importLabel(j, choose = async () => "replace") {
  if (j.format !== "sky-labeler-label" || !j.label?.id) throw new Error("That file is not a label exported from Sky Labeler.");
  const old = byId(j.label.id);
  const how = old ? await choose(old, old.type === j.label.type) : "replace";
  if (how === "merge" && old.type === j.label.type) return { L: old, merged: mergeLabel(old, j) };
  if (how !== "replace" && how !== true) return null;
  const L = { ...newLabel({}), ...j.label, spike: spikeFrom(j.spike) };
  if (j.spike && !L.spike) L.newSince = Math.max(L.newSince ?? 0, settings.every);
  L.pos = old?.pos ?? nextPos();
  if (old) labels.splice(labels.indexOf(old), 1, L); else labels.push(L);
  L.ver = (old?.ver ?? 0) + (L.ver ?? 0) + 1;
  store.put(L);
  return { L, merged: null };
}
// Blends label file j into label L, which keeps its wording. Your answers in L stay. The file's own answers
// come in on posts L has no answer of yours for, taking the place of a starter's answer there, and keep their
// held-out split; the file's starter (teacher) answers come in only on posts L has no answer for at all.
// Answers with options L does not have are left out. L keeps its spike, or takes the file's when it has none
// and the wording is the same; when anything came in, it retrains. Returns the counts
// { own, teacher, kept: posts both answered (yours stays), skipped }.
export function mergeLabel(L, j) {
  const S = j.label, fits = fitsOf(L), at = new Map(L.cases.map((c) => [c.id, c]));
  if (S.type !== L.type) throw new Error(`${L.name} and the file's ${S.name} are different kinds of label, so they cannot be merged.`);
  const n = { own: 0, teacher: 0, kept: 0, skipped: 0 };
  for (const c of S.cases ?? []) {
    const g = c.gold?.[S.id], teacher = isTeacher(c), have = at.get(c.id);
    if (!c.id || !c.state || !fits(g)) { n.skipped++; continue; }
    if (have && (!isTeacher(have) || teacher)) { if (!teacher && !isTeacher(have)) n.kept++; continue; }
    const x = { id: c.id, state: c.state, gold: { [L.id]: structuredClone(g) } };
    if (teacher) x.source = "teacher";
    else { if (c.split === "test") x.split = "test"; L.nAdded = (L.nAdded ?? 0) + 1; }
    if (have) L.cases[L.cases.indexOf(have)] = x; else L.cases.push(x);
    at.set(c.id, x);
    n[teacher ? "teacher" : "own"]++;
  }
  if (!L.spike && sameWording(L, S)) {
    const sp = spikeFrom(j.spike);
    if (sp) { L.spike = sp; L.ver++; L.stats = S.stats ? { ...S.stats } : null; if (ML.M) ML.M.current = null; }
  }
  if (n.own + n.teacher) L.newSince = Math.max((L.newSince ?? 0) + n.own, settings.every);
  console.log("merge", L.id, JSON.stringify(n));
  store.put(L);
  hooks.labels();
  if (n.own + n.teacher && trainable(L).ok) queueTrain(L);
  return n;
}

// The header of a copied log: what a bug report needs to know about this browser and these labels.
export function logHead() {
  const M = ML.M;
  return [`Sky Labeler ${chrome.runtime.getManifest().version}`, navigator.userAgent, `WebGPU: ${!!navigator.gpu}`,
    M ? `GPU: ${M.info?.vendor} ${M.info?.architecture} ${M.info?.description ?? ""}` : "model not loaded",
    `labels: ${labels.map((L) => `${L.id} ${yours(L).length} answers${L.cases.length > yours(L).length ? ` + ${L.cases.length - yours(L).length} starter` : ""}${L.spike ? ` spike v${L.ver}` : ""}`).join("; ")}`];
}
