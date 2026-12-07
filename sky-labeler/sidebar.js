// Sky Labeler sidebar: an extension page the content script puts beside bsky.app. It fetches the text of
// the posts on screen from the public AppView, scores them with each label's LoRA spike on the GPU, and
// takes answers, which retrain the label in the background (core.js holds the labels, model and trainer).
// Ported from oaustegard.github.io/bsky/sky-labeler.html; labels export and import between the two.
import {
  hooks, LOG, settings, setSetting, store, labels, byId, optNames, optText, optKey, loadLabels,
  stateOf, xrpc, didOf, ML, loadModel, scoreMany, caseOf, answer, trainable, uncertainty, T, queueTrain, isMulti, answerOf, yours, picks, isTeacher,
  labelStatus, exportLabel, exportCases, importLabel, logHead, esc, pct,
} from "./core.js";
import { openLabelDlg as labelDlg, newStarterFor, takeStarter, starterTitle } from "./labeldlg.js";

const $ = (id) => document.getElementById(id);
const showErr = (e) => { console.error(e); $("err").textContent = String(e?.message || e); };
const active = () => byId(settings.active) ?? labels[0];
const openLabelDlg = (L) => labelDlg(L, () => { renderTabs(); refreshAll(); });

hooks.env = (text) => { $("env").textContent = text; };
hooks.error = showErr;
hooks.labels = () => {
  if (!byId(settings.active)) settings.active = labels[0]?.id;
  renderTabs(); refreshAll(); wantScore();
};
hooks.train = (L, t) => {
  if (t.of > 1) $("trainbar").firstElementChild.style.width = (100 * t.step / t.of).toFixed(1) + "%";
  if (active() === L) renderPanel();
};
hooks.trained = () => { $("trainbar").firstElementChild.style.width = "0"; hooks.labels(); };

// ---------- posts on the page ----------
const posts = new Map();    // ref ("handle/rkey") -> { ref, handle, rkey, did, uri, state, text, dom, res: { labelId: { v, probs, top, conf } } }
let order = [], near = new Set(), focusRef = null;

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
        if (x) { p.uri = x.uri; p.state = stateOf(x); p.text = x.record?.text ?? ""; p.author = x.author?.handle ?? p.handle; p.root = x.record?.reply?.root?.uri ?? null; continue; }
        if (!p.looked) { p.did = null; continue; }      // the DID read from the avatar was wrong: look the handle up
        p.uri = p.did ? uriOf(p) : `at://${p.handle}/app.bsky.feed.post/${p.rkey}`;
        p.state = p.dom ?? ""; p.text = p.state; p.author = p.handle; p.fromDom = true;
      }
      wantView(); renderCard(); wantScore();
    }
  } catch (e) { showErr(e); }
  resolving = false;
}

// ---------- scoring the posts on the page, those near the screen first ----------
let scoring = false, scoreAgain = false;
async function wantScore() {
  if (scoring) { scoreAgain = true; return; }
  if (ML.err || !labels.some((L) => L.spike)) return;
  scoring = true;
  try {
    await loadModel();
    do {
      scoreAgain = false;
      for (;;) {
        let worked = false;
        const pri = [...order.filter((r) => near.has(r)), ...order.filter((r) => !near.has(r))].map((r) => posts.get(r));
        // every label's next posts in one call: the engine holds all the spikes and mixes labels in a batch
        const jobs = labels.filter((L) => L.spike).map((L) => ({ L, recs: pri.filter((p) => p?.state && p.res[L.id]?.v !== L.ver).slice(0, 16) })).filter((j) => j.recs.length);
        if (jobs.length) {
          await scoreMany(jobs);
          worked = true;
          wantView(); if (jobs.some((j) => j.recs.some((p) => p.ref === focusRef))) renderCard();
        }
        if (!worked) break;
      }
    } while (scoreAgain);
  } catch (e) { if (!ML.err) showErr(e); }
  scoring = false;
}

// ---------- answers ----------
function setLabel(p, o) { answer(active(), p, o); }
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
// The thread map opens in its own tab, on the whole conversation the post belongs to.
function openMap(p = posts.get(focusRef)) {
  if (!p?.uri || !/^at:\/\/did:/.test(p.uri)) { showErr(new Error("Pick a post first: the map opens on the thread of the post in focus.")); return; }
  chrome.runtime.sendMessage({ t: "map", uri: p.root ?? p.uri }).catch(showErr);
}

// ---------- what the page shows under each post: every label, your answer to it and its spike's score ----------
// A label's score on post p: null with no spike, "wait" until it is scored, else what the row shows.
function scoreOf(L, p) {
  if (!L.spike) return null;
  const r = p.res[L.id];
  if (!r || r.v !== L.ver) return "wait";
  const g = L.gatedBy && byId(L.gatedBy), gr = g?.spike && p.res[g.id];
  const gated = !!(gr && gr.v === g.ver && gr.probs.true >= 0.5);
  const title = `${L.name}: ` + optNames(L).map((o) => `${optText(L, o)} ${pct(r.probs[o])}`).join(", ") + (gated ? ` · ${g.name} says yes, so this may be inverted` : "");
  const unsure = uncertainty(L, r) > (L.type === "noul" ? 0.6 : 0.45);
  if (L.type === "noul") return { yes: r.probs.true, unsure, title };
  return { picks: picks(L, r), probs: r.probs, unsure, gated, title };
}
let port = null;
const send = (m) => port?.postMessage(m);
function sendView() {
  const idx = new Map(labels.map((L) => [L.id, new Map(L.cases.map((c) => [c.id, c]))]));
  const items = {};
  for (const ref of order) {
    const p = posts.get(ref);
    if (!p || p.state === undefined) { items[ref] = { st: 0 }; continue; }   // still loading
    if (!p.state) { items[ref] = { st: 1 }; continue; }                    // no text, so not labelled
    const l = {};
    for (const L of labels) {
      const c = p.uri && idx.get(L.id).get(p.uri);
      l[L.id] = { g: c ? answerOf(L, c) : [], held: c?.split === "test" && !isTeacher(c), s: scoreOf(L, p) };
    }
    items[ref] = { st: 2, l };
  }
  send({ t: "view", toUnsure: settings.toUnsure, active: active()?.id ?? null, items,
    labels: labels.map((L) => ({ id: L.id, name: L.name, type: L.type, multi: isMulti(L), spike: !!L.spike, q: L.instructions,
      opts: optNames(L).map((o, i) => ({ o, text: optText(L, o), key: optKey(L, o, i), title: L.criteria[o] })) })) });
}
let viewT = 0;
function wantView() { if (!viewT) viewT = setTimeout(() => { viewT = 0; sendView(); }, 50); }

// ---------- the sidebar: tabs, panel, the focused post ----------
function renderTabs() {
  $("tabs").innerHTML = labels.map((L) => {
    const tr = T.training?.L === L, q = T.queue.includes(L);
    const acc = L.stats?.test != null ? `<span class="acc" title="held-out accuracy">${pct(L.stats.test)}</span>` : "";
    return `<button class="tab${L === active() ? " active" : ""}" data-id="${esc(L.id)}">${esc(L.name)} <span class="n">${yours(L).length}</span>${acc}${tr ? ' <span class="spin"></span>' : q ? ' <span class="n">queued</span>' : ""}</button>`;
  }).join("") + `<button class="tab" id="addLabel" title="New label">+ label</button><label class="tab" title="Import labels exported from Sky Labeler: a file for a label you have can be merged into it">import<input type="file" id="importFile" accept=".json,application/json" multiple hidden></label>`;
  renderPanel();
}
function renderPanel() {
  const L = active();
  if (!L) { $("panel").innerHTML = ""; return; }
  const t = trainable(L), tr = T.training?.L === L;
  $("panel").innerHTML = `<div class="stats">${esc(labelStatus(L))}${tr && T.training.step ? ' <button id="stopTrain">Stop</button>' : ""}</div><div class="row">
    <button id="trainNow" ${!t.ok || tr ? "disabled" : ""} title="t">Train now</button>
    <button id="nextUnsure" title="u">Least sure</button>
    <button id="mapThread" title="m: map the whole conversation of the post in focus, in a new tab">Map thread</button>
    <button id="editLabel">Edit</button>
    <button id="starter" hidden>Starter</button>
    <button id="exportLabel" title="The label, its answers and its spike, as one file">Export</button>
    <button id="exportCases" title="A dataset the spike creator page imports">Cases</button>
    <button id="deleteLabel">Delete</button></div>`;
  newStarterFor(L).then((st) => { const b = $("starter"); if (b && st && active() === L) { b.hidden = false; b.title = starterTitle(st); } });
}
function renderCard() {
  const L = active(), p = posts.get(focusRef);
  if (!p) { $("card").innerHTML = `<p class="muted small" style="margin:0">Scroll Bluesky, or press <kbd>j</kbd>, to pick a post to answer.</p>`; return; }
  const c = L && caseOf(L, p), g = c ? answerOf(L, c) : [], r = L && p.res[L.id], scored = r && r.v === L.ver;
  const text = p.state === undefined ? "Loading the post…" : p.state || "This post has no text, so it is not labelled.";
  let opts = "";
  if (L && p.state) opts = `<p class="q">${esc(L.instructions)}</p>` + optNames(L).map((o, i) => {
    const pr = scored ? r.probs[o] : null;
    return `<button class="opt${g.includes(o) ? " on" : ""}" data-o="${esc(o)}" title="${esc(L.criteria[o])}">${pr != null ? `<span class="fill" style="width:${(100 * pr).toFixed(1)}%"></span>` : ""}<span class="name">${esc(optText(L, o))}</span><span class="p">${pr != null ? pct(pr) : ""}</span>${optKey(L, o, i) ? `<kbd>${esc(optKey(L, o, i))}</kbd>` : ""}</button>`;
  }).join("");
  const foot = (g.length ? `<button data-o="" title="Clear (x)">Clear</button>${c.split === "test" ? "<span>held out: this answer measures the spike</span>" : ""}`
    : L?.spike && !scored && p.state ? "<span>scoring…</span>" : "") + (isMulti(L) && p.state ? "<span>Pick every option that fits, then <kbd>j</kbd> for the next post.</span>" : "");
  $("card").innerHTML = `<div class="who"><span>@${esc(p.author ?? p.handle)}</span>${p.fromDom ? '<span title="The AppView had no copy, so the label reads the text on screen">(text from the page)</span>' : ""}<a href="https://bsky.app/profile/${esc(p.handle)}/post/${esc(p.rkey)}" target="_blank" rel="noopener">open</a></div>
    <div class="text">${esc(text)}</div>${opts}<div class="foot">${foot}</div>`;
}
function refreshAll() { wantView(); renderCard(); }

$("tabs").addEventListener("click", (e) => {
  const b = e.target.closest(".tab"); if (!b) return;
  if (b.id === "addLabel") return openLabelDlg(null);
  if (b.dataset.id) setActive(b.dataset.id);
});
// Import takes several files at once. A file for a label you have asks whether to merge the two or replace yours.
const counted = (n, one, many = one + "s") => `${n} ${n === 1 ? one : many}`;
function answersIn(cases) { const t = cases.filter(isTeacher).length; return counted(cases.length - t, "answer") + (t ? ` and ${counted(t, "starter answer")}` : ""); }
$("tabs").addEventListener("change", async (e) => {
  if (e.target.id !== "importFile") return;
  const files = [...e.target.files], notes = [];
  e.target.value = "";
  let last = null;
  for (const f of files) {
    try {
      const j = JSON.parse(await f.text());
      const r = await importLabel(j, (old, mergeable) => choose(
        `You have a label ${old.name}, with ${answersIn(old.cases)}. ${f.name} holds ${answersIn(j.label.cases ?? [])}. ` + (mergeable
          ? "Merge adds the file's answers to yours: where you both answered a post, yours stays. Replace swaps your label for the file's."
          : "They are different kinds of label, so the file can only replace yours."),
        mergeable ? [["merge", "Merge", true], ["replace", "Replace"]] : [["replace", "Replace", true]]));
      if (!r) continue;
      last = r.L;
      const m = r.merged;
      notes.push(m ? `${r.L.name}: merged ${counted(m.own, "answer")} and ${counted(m.teacher, "starter answer")} from ${f.name}` +
        (m.kept ? `; kept yours on ${counted(m.kept, "post")} you both answered` : "") + (m.skipped ? `; left out ${m.skipped} with options this label does not have` : "") + "."
        : `${r.L.name}: imported ${answersIn(r.L.cases)} from ${f.name}.`);
    } catch (err) { showErr(err); }
  }
  if (last) { setSetting("active", last.id); renderTabs(); refreshAll(); wantScore(); }
  const st = $("panel").querySelector(".stats");
  if (st && notes.length) st.textContent = notes.join(" ");
});
function setActive(id) { setSetting("active", id); renderTabs(); refreshAll(); }
$("panel").addEventListener("click", async (e) => {
  const L = active(), id = e.target.id;
  if (id === "trainNow") queueTrain(L);
  if (id === "stopTrain") T.stop = true;
  if (id === "nextUnsure") jumpUnsure();
  if (id === "mapThread") openMap();
  if (id === "editLabel") openLabelDlg(L);
  if (id === "starter") { try { const done = await takeStarter(L, ask); if (done) { $("panel").querySelector(".stats").textContent = done; wantScore(); } } catch (err) { showErr(err); } }
  if (id === "exportLabel") exportLabel(L);
  if (id === "exportCases") exportCases(L);
  if (id === "deleteLabel" && await ask(`Delete the label ${L.name}, its ${yours(L).length} answers and its spike?`)) {
    labels.splice(labels.indexOf(L), 1); store.del(L.id); setSetting("active", labels[0]?.id); renderTabs(); refreshAll();
  }
});
$("card").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-o]"), p = posts.get(focusRef);
  if (!b || !p) return;
  setLabel(p, b.dataset.o);
  if (b.dataset.o && !isMulti(active())) { if (settings.toUnsure && active()?.spike) jumpUnsure(); else send({ t: "advance" }); }
});
$("hide").onclick = () => send({ t: "collapse" });
function onKey(k) {
  const L = active();
  if (k === "u") jumpUnsure();
  else if (k === "t" && L && trainable(L).ok) queueTrain(L);
  else if (k === "m") openMap();
  else if ((k === "[" || k === "]") && labels.length) { const i = labels.indexOf(L); setActive(labels[(i + (k === "]" ? 1 : -1) + labels.length) % labels.length].id); }
  else if (k === "?") { $("settings").open = true; $("settings").scrollIntoView({ behavior: "smooth" }); }
}
// Keys typed while the sidebar has focus go to the page, which owns the post order and the focus.
document.addEventListener("keydown", (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey || e.target.closest("input, textarea, select, dialog")) return;
  if (/^([jkynxutm?[\]]|[0-9=-])$/.test(e.key)) { e.preventDefault(); send({ t: "key", k: e.key }); }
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
  else if (m.t === "answer") { answer(byId(m.label) ?? active(), posts.get(m.ref), m.o); if (focusRef === m.ref) renderCard(); }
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

// confirm() is unreliable in a cross-origin frame, so questions use a dialog. choose(text, [[value, text, primary]])
// resolves to the value of the button pressed, or null for Cancel; ask(text) to whether OK was pressed.
function choose(text, opts = [["yes", "OK", true]]) {
  return new Promise((res) => {
    $("askText").textContent = text;
    $("askBtns").innerHTML = `<button value="no">Cancel</button>` + opts.map(([v, t, primary]) => `<button value="${esc(v)}"${primary ? ' class="primary"' : ""}>${esc(t)}</button>`).join("");
    $("askDlg").onclose = () => { const v = $("askDlg").returnValue; res(v && v !== "no" ? v : null); };
    $("askDlg").returnValue = ""; $("askDlg").showModal();
  });
}
const ask = async (text) => (await choose(text)) === "yes";

// ---------- settings ----------
$("setEvery").value = settings.every; $("setEpochs").value = settings.epochs;
$("setUnsure").checked = settings.toUnsure; $("setFast").checked = !!settings.fast;
$("setEvery").onchange = () => setSetting("every", Math.max(4, +$("setEvery").value || 16));
$("setEpochs").onchange = () => setSetting("epochs", Math.max(1, +$("setEpochs").value || 10));
$("setUnsure").onchange = () => { setSetting("toUnsure", $("setUnsure").checked); wantView(); };
$("setFast").onchange = () => setSetting("fast", $("setFast").checked);
$("copyLog").onclick = async () => {
  const text = [...logHead(), ...LOG].join("\n");
  try { await navigator.clipboard.writeText(text); $("logNote").textContent = "Copied."; }
  catch { const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([text])); a.download = "sky-labeler-log.txt"; a.click(); $("logNote").textContent = "Saved as a file."; }
};

// ---------- start ----------
let ready = false;
(async () => {
  await loadLabels();
  if (!byId(settings.active)) settings.active = labels[0]?.id;
  renderTabs(); renderCard();
  $("env").textContent = navigator.gpu ? (labels.some((L) => L.spike) ? "Loading the model…" : "Answer posts to train a label") : "No WebGPU here: you can answer, not train";
  ready = true;
  if (port) { send({ t: "hello" }); sendView(); }
  wantScore();
  console.log("sidebar ready", labels.length, "labels");
})();

// test hook
globalThis.__sky = { labels: () => labels, posts, get order() { return order; }, get focus() { return focusRef; }, get training() { return T.training; }, settings, loadModel, queueTrain, setLabel, active, jumpUnsure, openMap, goto: (ref) => send({ t: "focus", ref }) };
