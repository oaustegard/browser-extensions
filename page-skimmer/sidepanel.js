// Side panel: runs the skimmer on the GPU, asks the active tab's content script for its sentences, scores them
// against the page type's questions (or the site's saved ones, or a one-off question), highlights the picks on the
// page, and hands the extract to Chrome's built-in Summarizer when the browser has it. Page text stays in the browser.
//
// A page that carries its own summary (a paper's abstract, a news story's headline and standfirst) gets a summary
// check instead: each sentence of the summary, with the sentences elsewhere on the page that match it best. That match
// is BM25, not the skimmer: on arXiv papers a blind judge rated BM25's best sentence as full support for an abstract
// sentence about twice as often as the skimmer's (oaustegard/experiments, abstract-coverage, round 3).
//
// Each tab has its own view (its sentences, questions, extract, search results and summary), so switching tabs and
// back restores it. Work started on one tab finishes into that tab's view. Views are also saved in
// chrome.storage.session (memory only, cleared when the browser quits), so closing and reopening the panel restores
// them too, as long as the tab still shows the same text.

import { loadSkimmer } from "./lib/skimmer.js";
import { TYPES, guessType, questionsFor, saveSite, forgetSite, saveTypeDefaults, resetTypeDefaults } from "./lib/questions.js";
import { roundRobin, topK, wordCount, supportFor } from "./lib/select.js";
import { bm25 } from "./lib/bm25.js";
import { looksLikePdf, isPdf, readPdf } from "./lib/pdf.js";

const $ = (id) => document.getElementById(id);
const COLORS = ["#ffd54f", "#81d4fa", "#a5d6a7", "#f48fb1", "#ce93d8", "#ffab91", "#b0bec5"];
const ASK_N = 6;
const SUPPORT_N = 3;   // sentences shown under each sentence of the page's summary

// ---------- log: steps, timings and errors only, never page text ----------
const T0 = performance.now(), records = [];
function log(msg, attrs = {}) {
  const line = `${((performance.now() - T0) / 1000).toFixed(2)}s ${msg} ${Object.keys(attrs).length ? JSON.stringify(attrs) : ""}`;
  records.push(line);
  $("log").textContent = records.slice(-200).join("\n");
  console.info(msg, attrs);
}
addEventListener("error", (e) => log("error", { message: e.message }));
addEventListener("unhandledrejection", (e) => log("unhandled rejection", { message: String(e.reason?.message || e.reason) }));
$("log-copy").onclick = () => navigator.clipboard.writeText(records.join("\n"));

// ---------- state ----------
let sk = null;
let modelStatus = "Loading the model…";
let gpuBusy = false;            // one GPU job at a time, across tabs
const views = new Map();        // tabId -> view
let cur = null;                 // the view on screen
let autoSkim = true;            // skim each page when it is first read (setting in chrome.storage.local)
let highlightOn = true;         // draw the picks on the page (setting in chrome.storage.local)
chrome.storage.local.get(["autoSkim", "highlight"]).then((r) => {
  autoSkim = r.autoSkim !== false; $("auto").checked = autoSkim;
  highlightOn = r.highlight !== false; $("highlight").checked = highlightOn;
});

// Views are keyed by address without its #fragment, so jumping to an anchor (or to a PDF page) keeps the view.
const urlKey = (u) => (u || "").split("#")[0];

// A view: { tabId, url, page, questions, qsource, type, draft, picks, show: "skim"|"support"|"ask"|null,
//           main: "skim"|"support" (what "Back" returns to), askQ, top, support: { kind, claims, rows },
//           summary: { html, note, open, running }, status }
function newView(tabId, url) {
  return { tabId, url, page: null, questions: [], qsource: "builtin", type: "general", draft: null, picks: [],
    show: null, main: "skim", askQ: "", top: [], support: null, summary: { html: "", note: "", open: false, running: false }, status: "" };
}

// The page's own summary, if the panel should check it: an abstract on any page, a headline only on news pages.
const summaryFor = (v) => { const s = v?.page?.summary; return s && (s.kind === "abstract" || v.type === "news") ? s : null; };

// ---------- session cache ----------
// Saved per tab: everything but the page itself. The page is read again on restore (a few milliseconds), and the
// view is reused only if the address and a fingerprint of the sentence texts match.
const KEY = (tabId) => `view:${tabId}`;
const SAVED = ["url", "type", "questions", "qsource", "draft", "picks", "show", "main", "askQ", "top", "support", "status"];

function fingerprint(page) {
  let h = 0x811c9dc5;
  for (const s of page.sentences) for (let i = 0; i < s.text.length; i++) h = Math.imul(h ^ s.text.charCodeAt(i), 0x01000193);
  return `${page.sentences.length}:${(h >>> 0).toString(16)}`;
}

function persist(v) {
  if (!v?.page) return;
  const rec = { fp: fingerprint(v.page), summary: { html: v.summary.html, note: v.summary.note, open: v.summary.open } };
  for (const k of SAVED) rec[k] = v[k];
  chrome.storage.session.set({ [KEY(v.tabId)]: rec }).catch((e) => log("cache write failed", { message: String(e?.message || e) }));
}

async function restore(v, page) {
  const rec = (await chrome.storage.session.get(KEY(v.tabId)))[KEY(v.tabId)];
  if (!rec || rec.url !== v.url || rec.fp !== fingerprint(page)) return false;
  for (const k of SAVED) if (k in rec) v[k] = rec[k];
  v.summary = { ...rec.summary, running: false };
  log("view restored", { tab: v.tabId, picks: v.picks.length, show: v.show });
  return true;
}

function setStatus(v, text) { v.status = text; if (v === cur) $("status").textContent = text; }

function pageStatus(v) {
  if (!v.page) return v.status;
  const n = v.page.sentences.length;
  if (!n) return v.page.pdf ? "No text found in this PDF (a scan without a text layer?)." : "No readable text found on this page.";
  const base = `${n.toLocaleString()} sentences, ${v.page.words.toLocaleString()} words${v.page.truncated ? " (first 2,000 sentences)" : ""}`;
  return v.page.pdf ? `${base}, ${v.page.pages} PDF pages. Chrome's PDF viewer can't show highlights: click a sentence to open its page.` : `${base}.`;
}

function buttons() {
  const v = cur, ready = !!sk && !!v?.page && !gpuBusy;
  $("skim").disabled = !ready;
  $("ask-go").disabled = !ready;
  $("summarize").disabled = !v?.picks.length || v.summary.running || v.show === "support";
  $("copy").disabled = !(v?.show === "support" ? v.support : v?.picks.length);
  $("copy").textContent = v?.show === "support" ? "Copy the check" : "Copy extract";
  $("check").hidden = !summaryFor(v);
  $("check").disabled = !v?.page;
}

// ---------- model ----------
(async () => {
  try {
    const prog = $("progress");
    sk = await loadSkimmer((p) => {
      prog.hidden = p.cached || p.phase === "build";
      prog.max = p.total; prog.value = p.loaded;
      modelStatus = p.phase === "build" ? "Preparing the model on the GPU…" : p.cached ? "Loading the model…" : `Downloading the model (once): ${(p.loaded / 1e6).toFixed(1)} of ${(p.total / 1e6).toFixed(1)} MB`;
      if (!cur?.page) $("status").textContent = modelStatus;
    });
    $("progress").hidden = true;
    modelStatus = "";
    log("model ready", { fetchMs: Math.round(sk.info.fetchMs), initMs: Math.round(sk.info.initMs), cached: sk.info.cached, adapter: sk.info.adapter });
    if (cur && !cur.show) setStatus(cur, pageStatus(cur));
    buttons();
    maybeAutoSkim(cur);
  } catch (e) {
    log("model failed", { message: String(e?.message || e) });
    modelStatus = `The model could not load: ${e?.message || e}. Page Skimmer needs WebGPU (Chrome 116 or later on a machine with a GPU).`;
    $("status").textContent = modelStatus;
  }
})();

// ---------- rendering ----------
function render() {
  const v = cur;
  $("page-title").textContent = v?.page ? (v.page.title || v.page.host) : (v?.title || "No page");
  $("status").textContent = modelStatus && !sk ? modelStatus : (v?.status || "");
  $("type").value = v?.type || "general";
  $("questions").value = v ? (v.draft ?? v.questions.join("\n")) : "";
  $("source").textContent = !v ? "" : v.draft != null ? "(edited, not saved)" : v.qsource === "site" ? `(saved for ${v.page?.host})` : v.qsource === "type" ? "(your defaults for this type)" : v.qsource === "builtin" ? "(built-in)" : "";
  $("legend").hidden = v?.show === "support";
  $("legend").replaceChildren(...(v?.questions || []).map((q, k) => {
    const li = document.createElement("li");
    li.innerHTML = `<span class="chip" style="background:${COLORS[k % COLORS.length]}"></span>`;
    li.append(q);
    return li;
  }));
  $("ask").value = v?.askQ || "";
  const res = $("results");
  if (v?.show === "skim") {
    $("results-title").hidden = false; $("results-title").textContent = "Extract, in page order";
    res.replaceChildren(...v.picks.map((p) => item(v, p.i, COLORS[p.q % COLORS.length], v.questions[p.q])));
  } else if (v?.show === "support" && v.support) {
    $("results-title").hidden = false;
    $("results-title").textContent = v.support.kind === "abstract" ? "The abstract, and where the paper says the same" : "The headline, and where the story backs it";
    res.replaceChildren(...v.support.claims.flatMap((c, k) => {
      const color = COLORS[k % 6], head = document.createElement("li");
      head.className = "claim"; head.style.borderLeftColor = color; head.textContent = c;
      const rows = v.support.rows[k].map((t) => { const li = item(v, t.i, color, c); li.classList.add("support"); return li; });
      if (!rows.length) { const li = document.createElement("li"); li.className = "none"; li.textContent = "No other sentence on the page shares its key words."; rows.push(li); }
      return [head, ...rows];
    }));
  } else if (v?.show === "ask") {
    $("results-title").hidden = false; $("results-title").textContent = "Best matches, best first";
    res.replaceChildren(...v.top.map((t) => item(v, t.i, COLORS[6], v.askQ, t.score)));
  } else {
    $("results-title").hidden = true; res.replaceChildren();
  }
  $("ask-actions").hidden = v?.show !== "ask";
  $("back").hidden = !(v?.main === "support" ? v.support : v?.picks.length);
  $("back").textContent = v?.main === "support" ? "Back to the summary check" : "Back to the extract";
  $("summary-box").hidden = !v?.summary.open;
  $("summary").innerHTML = v?.summary.html || "";
  $("summary-note").textContent = v?.summary.note || "";
  buttons();
}

function item(v, i, color, tip, score) {
  const li = document.createElement("li");
  li.className = v.page.sentences[i].heading ? "heading" : "";
  li.style.borderLeftColor = color;
  li.title = tip || "";
  const sent = v.page.sentences[i];
  li.textContent = sent.text;
  if (score != null) { const s = document.createElement("span"); s.className = "score"; s.textContent = score.toFixed(1); li.prepend(s); }
  if (sent.pageNo) { const s = document.createElement("span"); s.className = "pageno"; s.textContent = `p. ${sent.pageNo}`; li.prepend(s); }
  li.tabIndex = 0;
  const go = v.page.pdf
    ? () => chrome.tabs.update(v.tabId, { url: `${urlKey(v.url)}#page=${sent.pageNo}` }).catch(() => {})
    : () => send(v.tabId, { type: "ps:focus", i }).catch(() => {});
  li.onclick = go;
  li.onkeydown = (e) => { if (e.key === "Enter") go(); };
  return li;
}

// ---------- the page ----------
async function send(tabId, msg) { return chrome.tabs.sendMessage(tabId, msg); }

// Draw a view's highlights on its tab, or clear them when highlighting is off.
async function paint(v) {
  const msg = highlightOn ? { type: "ps:highlight", marks: marks(v) } : { type: "ps:clear" };
  return send(v.tabId, msg).catch(() => {});
}

function marks(v) {
  if (v.show === "support") return (v.support?.rows || []).flatMap((r, k) => r.map((t) => ({ i: t.i, c: k % 6 })));
  return v.show === "ask" ? v.top.map((t) => ({ i: t.i, c: 6 })) : v.show === "skim" ? v.picks.map((p) => ({ i: p.i, c: p.q })) : [];
}

// test/e2e.mjs opens the panel as a tab, with ?tab=<id> naming the page to read; showTab(id) switches it.
let testTab = +new URLSearchParams(location.search).get("tab") || 0;
globalThis.__pageSkimmer = { get sk() { return sk; }, get page() { return cur?.page; }, get picks() { return cur?.picks; }, views,
  async showTab(id) { testTab = id; await syncActiveTab(); } };

async function extract(tab) {
  await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["content.js"] });
  const t = performance.now();
  const r = await send(tab.id, { type: "ps:extract" });
  if (r?.error) throw new Error(r.error);
  const lines = r.sentences.map((s) => s.text);
  const page = { ...r, words: lines.reduce((n, s) => n + wordCount(s), 0), ids: null };
  log("page read", { sentences: lines.length, words: page.words, ms: Math.round(performance.now() - t) });
  return page;
}

const sameText = (a, b) => a && b && a.sentences.length === b.sentences.length && a.sentences.every((s, i) => s.text === b.sentences[i].text);

// Show the active tab: reuse its view if the page is still the one we read; re-read it if the tab navigated or
// reloaded, keeping the extract and summary when a reload left the text unchanged.
async function syncActiveTab() {
  const [tab] = testTab ? [await chrome.tabs.get(testTab)] : await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) return;
  const key = urlKey(tab.url);
  const v = views.get(tab.id);
  if (!/^https?:|^file:/.test(tab.url || "")) {
    const u = newView(tab.id, key);
    u.title = tab.title || "This page";
    u.status = "Page Skimmer can't read this kind of page (browser pages, the Chrome Web Store).";
    views.set(tab.id, u); cur = u; render();
    return;
  }
  if (v?.page?.pdf && v.url === key) { cur = v; render(); return; }   // a PDF does not change under us
  const pdfUrl = looksLikePdf(tab.url);
  if (!pdfUrl) {
    const alive = await send(tab.id, { type: "ps:ping" }).catch(() => false);
    if (v?.page && v.url === key && alive) { cur = v; render(); return; }
  }
  const target = v && v.url === key ? v : newView(tab.id, key);
  if (target !== v) { target.title = tab.title; target.status = pdfUrl ? "Reading the PDF…" : "Reading the page…"; }
  views.set(tab.id, target); cur = target; render();
  let fresh = false;
  try {
    let page;
    if (pdfUrl) page = await readPdfLogged(tab.url);
    else {
      try { page = await extract(tab); } catch (e) {
        if (!(await isPdf(tab.url))) throw e;
        page = await readPdfLogged(tab.url);
      }
    }
    if (views.get(tab.id) !== target) return;   // a newer read of this tab replaced this one
    if (target.page && sameText(target.page, page)) {
      page.ids = target.page.ids;
      target.page = page;
      await paint(target);
    } else {
      Object.assign(target, newView(tab.id, key), { page });
      if (await restore(target, page)) {
        await paint(target);
      } else {
        const q = await questionsFor(page.host, guessType(page.host, page.signals));
        Object.assign(target, { type: q.type, questions: q.questions.slice(), qsource: q.source });
        fresh = true;
      }
    }
    setStatus(target, target.show && target.status && !/^Reading/.test(target.status) ? target.status : pageStatus(target));
  } catch (e) {
    log("read failed", { message: String(e?.message || e) });
    setStatus(target, `Couldn't read this page: ${e?.message || e}`);
  }
  if (target === cur) render();
  if (fresh) maybeAutoSkim(target);
}

async function readPdfLogged(url) {
  const t = performance.now();
  const page = await readPdf(url);
  page.words = page.sentences.reduce((n, s) => n + wordCount(s.text), 0);
  page.ids = null;
  log("pdf read", { pages: page.pages, sentences: page.sentences.length, words: page.words, ms: Math.round(performance.now() - t) });
  return page;
}

// Skim a page as soon as it has been read, if the setting is on, the model is ready and the page has some text.
// A page with its own summary gets the summary check instead, which needs no model.
// The GPU runs one job at a time: a page read while it is busy is skimmed when the job ends, if still on screen.
function maybeAutoSkim(v) {
  if (!autoSkim || !v?.page || v.show || v.page.sentences.length < 5 || v !== cur) return;
  if (summaryFor(v)) { checkSummary(v); return; }
  if (!sk) return;
  if (gpuBusy) { v.autoPending = true; return; }
  skim(v, v.questions);
}

function afterGpuJob() {
  if (cur?.autoPending) { cur.autoPending = false; maybeAutoSkim(cur); }
}

function questionsFromBox() { return $("questions").value.split("\n").map((s) => s.trim()).filter(Boolean); }

// ---------- skim ----------
async function scoreAll(v, qs) {
  if (!v.page.ids) v.page.ids = sk.lineIds([v.page.title, ...v.page.sentences.map((s) => s.text)]);
  const out = [];
  let ms = 0, wins = 0;
  for (const q of qs) {
    const r = await sk.score(q, v.page.ids);
    out.push(Array.from(r.scores.slice(1)));   // line 0 is the page title, as in training
    ms += r.ms; wins += r.windows;
  }
  log("scored", { questions: qs.length, windows: wins, ms: Math.round(ms) });
  return out;
}

async function skim(v = cur, qs = questionsFromBox()) {
  if (gpuBusy || !v?.page || !sk) return;
  if (!qs.length) { setStatus(v, "Add at least one question."); return; }
  if (v.draft != null && v === cur) { v.qsource = "edited"; v.draft = null; }
  v.questions = qs;
  gpuBusy = true; setStatus(v, "Skimming…"); render();
  try {
    const scores = await scoreAll(v, v.questions);
    const lines = v.page.sentences.map((s) => s.text);
    v.picks = roundRobin(scores, lines, +$("budget").value);
    v.show = v.main = "skim";
    v.summary = { html: "", note: "", open: false, running: false };
    await paint(v);
    const w = v.picks.reduce((n, p) => n + wordCount(lines[p.i]), 0);
    setStatus(v, `${v.picks.length} sentences, ${w} words of ${v.page.words.toLocaleString()}. ${v.page.pdf ? "Click one to open its page." : "Click one to find it on the page."}`);
  } catch (e) {
    log("skim failed", { message: String(e?.message || e) });
    setStatus(v, `Skim failed: ${e?.message || e}`);
  }
  gpuBusy = false;
  persist(v);
  if (v === cur) render(); else buttons();
  afterGpuJob();
}

// ---------- summary check ----------
// Each sentence of the page's summary, with the SUPPORT_N sentences elsewhere on the page that BM25 ranks highest
// for it. Headings and the summary's own sentences are left out. BM25 matches words, not meaning: a sentence that
// shares a claim's words can still disagree with it, so the status says to read them.
async function checkSummary(v = cur) {
  const sm = summaryFor(v);
  if (!sm) return;
  const t = performance.now();
  const lines = v.page.sentences.map((s) => s.text);
  const index = bm25(lines);
  const skip = new Set(sm.skip);
  v.page.sentences.forEach((s, i) => { if (s.heading) skip.add(i); });
  const rows = supportFor(sm.claims.map((c) => index.score(c)), skip, SUPPORT_N).map((r) => r.filter((x) => x.score > 0));
  v.support = { kind: sm.kind, claims: sm.claims, rows };
  v.show = v.main = "support";
  log("summary checked", { kind: sm.kind, claims: sm.claims.length, unmatched: rows.filter((r) => !r.length).length, ms: Math.round(performance.now() - t) });
  const what = sm.kind === "abstract" ? "abstract" : "headline and standfirst";
  setStatus(v, `This page has its own summary, so here is each sentence of its ${what} with the sentences elsewhere that share the most words with it. Shared words are not agreement: read them. Skim runs your questions instead.`);
  await paint(v);
  persist(v);
  if (v === cur) render();
}

// ---------- ask ----------
async function ask(q) {
  const v = cur;
  if (gpuBusy || !v?.page || !sk || !q.trim()) return;
  v.askQ = q.trim();
  gpuBusy = true; setStatus(v, "Searching…"); buttons();
  try {
    const [scores] = await scoreAll(v, [v.askQ]);
    v.top = topK(scores, ASK_N);
    v.show = "ask";
    await paint(v);
    if (v.top.length && v === cur) await send(v.tabId, { type: "ps:focus", i: v.top[0].i }).catch(() => {});
    setStatus(v, "Scores are the model's logits: above 0 means it judged the sentence relevant.");
  } catch (e) {
    log("ask failed", { message: String(e?.message || e) });
    setStatus(v, `Search failed: ${e?.message || e}`);
  }
  gpuBusy = false;
  persist(v);
  if (v === cur) render(); else buttons();
  afterGpuJob();
}

// ---------- summarize (Chrome's built-in Summarizer, Gemini Nano, on the device) ----------
const textOf = (v, ps) => ps.slice().sort((a, b) => a.i - b.i).map((p) => v.page.sentences[p.i].text).join(" ");

function renderMarkdown(md) {
  const esc = (s) => s.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]).replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
  const lines = md.split("\n").filter((l) => l.trim());
  const bullets = lines.every((l) => /^\s*[-*•]\s/.test(l));
  return bullets ? `<ul>${lines.map((l) => `<li>${esc(l.replace(/^\s*[-*•]\s/, ""))}</li>`).join("")}</ul>` : lines.map((l) => `<p>${esc(l)}</p>`).join("");
}

async function summarize() {
  const v = cur;
  if (!v?.picks.length || v.summary.running) return;
  const S = v.summary = { html: "", note: "", open: true, running: true };
  const show = () => { if (v === cur) { $("summary-box").hidden = false; $("summary").innerHTML = S.html; $("summary-note").textContent = S.note; } };
  render();
  try {
    if (!("Summarizer" in self)) {
      S.note = "This browser has no built-in Summarizer (Chrome 138 or later on supported hardware). Copy the extract into any model instead.";
      log("summarizer missing");
      return;
    }
    // Chrome's Summarizer takes a few languages; it wants the output language named. Write in the browser's
    // language when it is one of them, else English, and name the page's language as input when it is one of them.
    const SUPPORTED = ["de", "en", "es", "fr", "ja"], code = (l) => (l || "").slice(0, 2).toLowerCase();
    const outputLanguage = SUPPORTED.includes(code(navigator.language)) ? code(navigator.language) : "en";
    const opts = { type: "key-points", format: "markdown", length: "medium", outputLanguage,
      ...(SUPPORTED.includes(code(v.page.lang)) ? { expectedInputLanguages: [code(v.page.lang)] } : {}) };
    const avail = await Summarizer.availability(opts);
    log("summarizer", { availability: avail, outputLanguage, input: opts.expectedInputLanguages?.[0] || "unspecified" });
    if (avail === "unavailable") { S.note = "Chrome's Summarizer is unavailable on this device."; return; }
    setStatus(v, avail === "available" ? "Summarizing…" : "Chrome is downloading its on-device model (once)…");
    const s = await Summarizer.create({
      ...opts,
      sharedContext: `Sentences extracted from the web page "${v.page.title}" that answer: ${v.questions.join(" ")}`,
      monitor(m) { m.addEventListener("downloadprogress", (e) => setStatus(v, `Chrome is downloading its on-device model: ${Math.round(e.loaded * 100)}%`)); },
    });
    // Drop the latest-picked sentences until the extract fits the model's input quota.
    let kept = v.picks.slice().sort((a, b) => a.r - b.r), text = textOf(v, kept);
    if (s.inputQuota && s.measureInputUsage) {
      while (kept.length > 1 && await s.measureInputUsage(text) > s.inputQuota) {
        kept = kept.slice(0, Math.floor(kept.length * 0.85));
        text = textOf(v, kept);
      }
    }
    const t = performance.now();
    let md = "";
    for await (const chunk of s.summarizeStreaming(text)) { md += chunk; S.html = renderMarkdown(md); show(); }
    log("summarized", { ms: Math.round(performance.now() - t), sentences: kept.length, of: v.picks.length });
    S.note = `Written by Chrome's on-device model from ${kept.length} extracted sentences${kept.length < v.picks.length ? ` (cut from ${v.picks.length} to fit its input limit)` : ""}, not from the whole page.`;
    s.destroy?.();
    setStatus(v, pageStatus(v));
  } catch (e) {
    log("summarize failed", { message: String(e?.message || e) });
    S.note = `Summarizing failed: ${e?.message || e}`;
  } finally {
    S.running = false;
    persist(v);
    if (v === cur) render();
  }
}

// ---------- wiring ----------
$("type").replaceChildren(...Object.entries(TYPES).map(([k, v]) => new Option(v.label, k)));
$("type").onchange = async () => {
  if (!cur) return;
  cur.type = $("type").value;
  const q = await questionsFor("\0", cur.type);   // the type's defaults, ignoring the site
  Object.assign(cur, { questions: q.questions.slice(), qsource: q.source, draft: null });
  persist(cur);
  render();
};
$("questions").oninput = () => { if (cur) { cur.draft = $("questions").value; $("source").textContent = "(edited, not saved)"; } };
$("questions").onchange = () => persist(cur);
$("ask").oninput = () => { if (cur) cur.askQ = $("ask").value; };
$("skim").onclick = () => skim(cur, questionsFromBox());
$("highlight").onchange = async () => {
  highlightOn = $("highlight").checked;
  chrome.storage.local.set({ highlight: highlightOn });
  if (cur?.page) await paint(cur);
};
// Esc in the panel shows or hides the active tab's highlights, as Esc on the page does.
addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || e.repeat || !cur?.page) return;
  if (e.target.matches?.("input, textarea, select") && e.target.value) return;   // let Esc clear a field first
  send(cur.tabId, { type: "ps:toggle" }).catch(() => {});
});
$("auto").onchange = () => { autoSkim = $("auto").checked; chrome.storage.local.set({ autoSkim }); if (autoSkim) maybeAutoSkim(cur); };
$("summarize").onclick = summarize;
$("check").onclick = () => checkSummary(cur);
const checkText = (v) => v.support.claims.map((c, k) => [c, ...v.support.rows[k].map((t) => `  - ${v.page.sentences[t.i].text}`)].join("\n")).join("\n\n");
$("copy").onclick = () => cur && navigator.clipboard.writeText(cur.show === "support" ? checkText(cur) : textOf(cur, cur.picks))
  .then(() => setStatus(cur, cur.show === "support" ? "Summary check copied." : "Extract copied."));
$("ask-form").onsubmit = (e) => { e.preventDefault(); ask($("ask").value); };
$("back").onclick = async () => {
  if (!cur) return;
  cur.show = cur.main;
  await paint(cur);
  persist(cur);
  render();
};
async function setQuestions(qs, source, save) {
  if (!cur?.page) return;
  if (save) await save(qs);
  Object.assign(cur, { questions: qs, qsource: source, draft: null });
  persist(cur);
  render();
}
$("ask-keep").onclick = async () => {
  const q = $("ask").value.trim();
  if (!q || !cur?.page) return;
  const qs = [...questionsFromBox().filter((x) => x !== q), q];
  await setQuestions(qs, "site", (x) => saveSite(cur.page.host, cur.type, x));
  setStatus(cur, `Saved. ${cur.page.host} now uses ${qs.length} questions.`);
};
$("save-site").onclick = () => setQuestions(questionsFromBox(), "site", (x) => saveSite(cur.page.host, cur.type, x));
$("forget-site").onclick = async () => {
  if (!cur?.page) return;
  await forgetSite(cur.page.host);
  const q = await questionsFor(cur.page.host, guessType(cur.page.host, cur.page.signals));
  cur.type = q.type;
  await setQuestions(q.questions.slice(), q.source);
};
$("save-type").onclick = () => setQuestions(questionsFromBox(), "type", (x) => saveTypeDefaults(cur.type, x));
$("reset-type").onclick = () => setQuestions(TYPES[cur.type].questions.slice(), "builtin", () => resetTypeDefaults(cur.type));

// The panel belongs to one window: follow tab changes in that window only. The open port tells the service worker
// the panel is open; when it closes, the worker clears the highlights in that window's tabs.
chrome.windows.getCurrent().then(({ id: win }) => {
  chrome.runtime.connect({ name: `panel:${win}` });
  chrome.tabs.onActivated.addListener((info) => { if (info.windowId === win) syncActiveTab(); });
  chrome.tabs.onUpdated.addListener((_id, info, tab) => { if (tab.active && tab.windowId === win && info.status === "complete") syncActiveTab(); });
});
chrome.tabs.onRemoved.addListener((tabId) => { views.delete(tabId); chrome.storage.session.remove(KEY(tabId)).catch(() => {}); });
syncActiveTab();
