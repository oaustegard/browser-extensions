// Side panel: runs the skimmer on the GPU, asks the active tab's content script for its sentences, scores them
// against the page type's questions (or the site's saved ones, or a one-off question), highlights the picks on the
// page, and hands the extract to Chrome's built-in Summarizer when the browser has it. Page text stays in the browser.

import { loadSkimmer } from "./lib/skimmer.js";
import { TYPES, guessType, questionsFor, saveSite, forgetSite, saveTypeDefaults, resetTypeDefaults } from "./lib/questions.js";
import { roundRobin, topK, wordCount } from "./lib/select.js";

const $ = (id) => document.getElementById(id);
const COLORS = ["#ffd54f", "#81d4fa", "#a5d6a7", "#f48fb1", "#ce93d8", "#ffab91", "#b0bec5"];
const ASK_N = 6;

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
let page = null;      // { tabId, url, host, title, sentences: [{text, heading}], ids }
let questions = [];   // current question list
let picks = [];       // [{ i, q, r }] from the last skim
let busy = false;

function status(text) { $("status").textContent = text; }
function setBusy(b) {
  busy = b;
  const ready = !!sk && !!page && !b;
  $("skim").disabled = !ready;
  $("ask-go").disabled = !ready;
  $("summarize").disabled = !ready || !picks.length;
  $("copy").disabled = !picks.length;
}

// ---------- model ----------
(async () => {
  try {
    const prog = $("progress");
    sk = await loadSkimmer((p) => {
      prog.hidden = p.cached || p.phase === "build";
      prog.max = p.total; prog.value = p.loaded;
      status(p.phase === "build" ? "Preparing the model on the GPU…" : p.cached ? "Loading the model…" : `Downloading the model (once): ${(p.loaded / 1e6).toFixed(1)} of ${(p.total / 1e6).toFixed(1)} MB`);
    });
    $("progress").hidden = true;
    log("model ready", { fetchMs: Math.round(sk.info.fetchMs), initMs: Math.round(sk.info.initMs), cached: sk.info.cached, adapter: sk.info.adapter });
    status(page ? pageStatus() : "Ready.");
    setBusy(false);
  } catch (e) {
    log("model failed", { message: String(e?.message || e) });
    status(`The model could not load: ${e?.message || e}. Page Skimmer needs WebGPU (Chrome 116 or later on a machine with a GPU).`);
  }
})();

// ---------- the page ----------
async function send(tabId, msg) { return chrome.tabs.sendMessage(tabId, msg); }

function pageStatus() {
  const n = page.sentences.length;
  return n ? `${n.toLocaleString()} sentences, ${page.words.toLocaleString()} words${page.truncated ? " (first 2,000 sentences)" : ""}.` : "No readable text found on this page.";
}

// test/e2e.mjs opens the panel as a tab, with ?tab=<id> naming the page to read.
const TEST_TAB = +new URLSearchParams(location.search).get("tab") || 0;
globalThis.__pageSkimmer = { get sk() { return sk; }, get page() { return page; }, get picks() { return picks; } };

async function readActiveTab() {
  const [tab] = TEST_TAB ? [await chrome.tabs.get(TEST_TAB)] : await chrome.tabs.query({ active: true, currentWindow: true });
  page = null; picks = [];
  $("results").replaceChildren(); $("results-title").hidden = true;
  $("summary-box").hidden = true; $("ask-actions").hidden = true;
  if (!tab?.id || !/^https?:|^file:/.test(tab.url || "")) {
    $("page-title").textContent = tab?.title || "No page";
    status("Page Skimmer can't read this kind of page (browser pages, the Web Store, PDFs).");
    setBusy(false);
    return;
  }
  try {
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["content.js"] });
    const t = performance.now();
    const r = await send(tab.id, { type: "ps:extract" });
    if (r?.error) throw new Error(r.error);
    const lines = r.sentences.map((s) => s.text);
    page = { tabId: tab.id, ...r, words: lines.reduce((n, s) => n + wordCount(s), 0) };
    page.ids = sk ? sk.lineIds([r.title, ...lines]) : null;
    log("page read", { sentences: lines.length, words: page.words, ms: Math.round(performance.now() - t) });
    $("page-title").textContent = r.title || r.host;
    const guessed = guessType(r.host, r.signals);
    const q = await questionsFor(r.host, guessed);
    $("type").value = q.type;
    showQuestions(q);
    status(sk ? pageStatus() : $("status").textContent);
  } catch (e) {
    log("read failed", { message: String(e?.message || e) });
    $("page-title").textContent = tab.title || "";
    status(`Couldn't read this page: ${e?.message || e}`);
  }
  setBusy(false);
}

function showQuestions({ questions: qs, source }) {
  questions = qs.slice();
  $("questions").value = questions.join("\n");
  $("source").textContent = source === "site" ? `(saved for ${page?.host})` : source === "type" ? "(your defaults for this type)" : "(built-in)";
  $("legend").replaceChildren(...questions.map((q, k) => {
    const li = document.createElement("li");
    li.innerHTML = `<span class="chip" style="background:${COLORS[k % COLORS.length]}"></span>`;
    li.append(q);
    return li;
  }));
}

function questionsFromBox() { return $("questions").value.split("\n").map((s) => s.trim()).filter(Boolean); }

// ---------- skim ----------
async function scoreAll(qs) {
  if (!page.ids) page.ids = sk.lineIds([page.title, ...page.sentences.map((s) => s.text)]);
  const out = [];
  let ms = 0, wins = 0;
  for (const q of qs) {
    const r = await sk.score(q, page.ids);
    out.push(Array.from(r.scores.slice(1)));   // line 0 is the page title, as in training
    ms += r.ms; wins += r.windows;
  }
  log("scored", { questions: qs.length, windows: wins, ms: Math.round(ms) });
  return out;
}

async function skim() {
  if (busy || !page) return;
  questions = questionsFromBox();
  if (!questions.length) { status("Add at least one question."); return; }
  showQuestions({ questions, source: "edited" });
  $("source").textContent = "";
  setBusy(true); status("Skimming…");
  try {
    const scores = await scoreAll(questions);
    const lines = page.sentences.map((s) => s.text);
    picks = roundRobin(scores, lines, +$("budget").value);
    await send(page.tabId, { type: "ps:highlight", marks: picks.map((p) => ({ i: p.i, c: p.q })) });
    renderPicks();
    const w = picks.reduce((n, p) => n + wordCount(lines[p.i]), 0);
    status(`${picks.length} sentences, ${w} words of ${page.words.toLocaleString()}. Click one to find it on the page.`);
  } catch (e) {
    log("skim failed", { message: String(e?.message || e) });
    status(`Skim failed: ${e?.message || e}`);
  }
  $("summary-box").hidden = true;
  setBusy(false);
}

function renderPicks() {
  $("results-title").hidden = false;
  $("results-title").textContent = "Extract, in page order";
  $("ask-actions").hidden = true;
  $("results").replaceChildren(...picks.map((p) => item(p.i, COLORS[p.q % COLORS.length], questions[p.q])));
}

function item(i, color, tip, score) {
  const li = document.createElement("li");
  li.className = page.sentences[i].heading ? "heading" : "";
  li.style.borderLeftColor = color;
  li.title = tip || "";
  li.textContent = page.sentences[i].text;
  if (score != null) { const s = document.createElement("span"); s.className = "score"; s.textContent = score.toFixed(1); li.prepend(s); }
  li.tabIndex = 0;
  const go = () => send(page.tabId, { type: "ps:focus", i }).catch(() => {});
  li.onclick = go;
  li.onkeydown = (e) => { if (e.key === "Enter") go(); };
  return li;
}

// ---------- ask ----------
async function ask(q) {
  if (busy || !page || !q.trim()) return;
  setBusy(true); status("Searching…");
  try {
    const [scores] = await scoreAll([q.trim()]);
    const top = topK(scores, ASK_N);
    await send(page.tabId, { type: "ps:highlight", marks: top.map((t) => ({ i: t.i, c: 6 })) });
    if (top.length) await send(page.tabId, { type: "ps:focus", i: top[0].i });
    $("results-title").hidden = false;
    $("results-title").textContent = "Best matches, best first";
    $("results").replaceChildren(...top.map((t) => item(t.i, COLORS[6], q, t.score)));
    $("ask-actions").hidden = false;
    $("back").hidden = !picks.length;
    status("Scores are the model's logits: above 0 means it judged the sentence relevant.");
  } catch (e) {
    log("ask failed", { message: String(e?.message || e) });
    status(`Search failed: ${e?.message || e}`);
  }
  setBusy(false);
}

// ---------- summarize (Chrome's built-in Summarizer, Gemini Nano, on the device) ----------
function extractText() {
  return picks.map((p) => page.sentences[p.i].text).join(" ");
}

function renderMarkdown(md) {
  const esc = (s) => s.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]).replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
  const lines = md.split("\n").filter((l) => l.trim());
  const bullets = lines.every((l) => /^\s*[-*•]\s/.test(l));
  return bullets ? `<ul>${lines.map((l) => `<li>${esc(l.replace(/^\s*[-*•]\s/, ""))}</li>`).join("")}</ul>` : lines.map((l) => `<p>${esc(l)}</p>`).join("");
}

async function summarize() {
  if (busy || !picks.length) return;
  $("summary-box").hidden = false;
  const out = $("summary"), note = $("summary-note");
  out.textContent = ""; note.textContent = "";
  if (!("Summarizer" in self)) {
    note.textContent = "This browser has no built-in Summarizer (Chrome 138 or later on supported hardware). Copy the extract into any model instead.";
    log("summarizer missing");
    return;
  }
  setBusy(true);
  try {
    const opts = { type: "key-points", format: "markdown", length: "medium" };
    const avail = await Summarizer.availability(opts);
    log("summarizer", { availability: avail });
    if (avail === "unavailable") { note.textContent = "Chrome's Summarizer is unavailable on this device."; return; }
    status(avail === "available" ? "Summarizing…" : "Chrome is downloading its on-device model (once)…");
    const s = await Summarizer.create({
      ...opts,
      sharedContext: `Sentences extracted from the web page "${page.title}" that answer: ${questions.join(" ")}`,
      monitor(m) { m.addEventListener("downloadprogress", (e) => status(`Chrome is downloading its on-device model: ${Math.round(e.loaded * 100)}%`)); },
    });
    // Drop the latest-picked sentences until the extract fits the model's input quota.
    let kept = picks.slice().sort((a, b) => a.r - b.r), text = extractText();
    if (s.inputQuota && s.measureInputUsage) {
      while (kept.length > 1 && await s.measureInputUsage(text) > s.inputQuota) {
        kept = kept.slice(0, Math.floor(kept.length * 0.85));
        text = kept.slice().sort((a, b) => a.i - b.i).map((p) => page.sentences[p.i].text).join(" ");
      }
    }
    const t = performance.now();
    let md = "";
    for await (const chunk of s.summarizeStreaming(text)) { md += chunk; out.innerHTML = renderMarkdown(md); }
    log("summarized", { ms: Math.round(performance.now() - t), sentences: kept.length, of: picks.length });
    note.textContent = `Written by Chrome's on-device model from ${kept.length} extracted sentences${kept.length < picks.length ? ` (cut from ${picks.length} to fit its input limit)` : ""}, not from the whole page.`;
    s.destroy?.();
    status(pageStatus());
  } catch (e) {
    log("summarize failed", { message: String(e?.message || e) });
    note.textContent = `Summarizing failed: ${e?.message || e}`;
  } finally {
    setBusy(false);
  }
}

// ---------- wiring ----------
$("type").replaceChildren(...Object.entries(TYPES).map(([k, v]) => new Option(v.label, k)));
$("type").onchange = async () => {
  const t = $("type").value;
  const { questions: qs, source } = await questionsFor("\0", t);   // the type's defaults, ignoring the site
  showQuestions({ questions: qs, source });
};
$("questions").oninput = () => { $("source").textContent = "(edited, not saved)"; };
$("skim").onclick = skim;
$("summarize").onclick = summarize;
$("copy").onclick = () => navigator.clipboard.writeText(extractText()).then(() => status("Extract copied."));
$("ask-form").onsubmit = (e) => { e.preventDefault(); ask($("ask").value); };
$("back").onclick = async () => {
  await send(page.tabId, { type: "ps:highlight", marks: picks.map((p) => ({ i: p.i, c: p.q })) });
  renderPicks();
};
$("ask-keep").onclick = async () => {
  const q = $("ask").value.trim();
  if (!q || !page) return;
  const qs = [...questionsFromBox().filter((x) => x !== q), q];
  await saveSite(page.host, $("type").value, qs);
  showQuestions({ questions: qs, source: "site" });
  status(`Saved. ${page.host} now uses ${qs.length} questions.`);
};
$("save-site").onclick = async () => {
  if (!page) return;
  const qs = questionsFromBox();
  await saveSite(page.host, $("type").value, qs);
  showQuestions({ questions: qs, source: "site" });
};
$("forget-site").onclick = async () => {
  if (!page) return;
  await forgetSite(page.host);
  showQuestions(await questionsFor(page.host, guessType(page.host, page.signals)));
};
$("save-type").onclick = async () => {
  const qs = questionsFromBox();
  await saveTypeDefaults($("type").value, qs);
  showQuestions({ questions: qs, source: "type" });
};
$("reset-type").onclick = async () => {
  await resetTypeDefaults($("type").value);
  showQuestions({ questions: TYPES[$("type").value].questions, source: "builtin" });
};

// The panel belongs to one window: follow tab changes in that window only.
chrome.windows.getCurrent().then(({ id: win }) => {
  chrome.tabs.onActivated.addListener((info) => { if (info.windowId === win) readActiveTab(); });
  chrome.tabs.onUpdated.addListener((_id, info, tab) => { if (tab.active && tab.windowId === win && info.status === "complete") readActiveTab(); });
});
readActiveTab();
