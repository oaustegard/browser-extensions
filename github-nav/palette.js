// The palette: used as the toolbar popup and, on github.com, in an iframe over the page (?embed=1&tab=<url>).

import { fillUrl, decide } from "./lib/rank.js";

const P = new URLSearchParams(location.search);
const embed = P.has("embed");
const tabUrl = P.get("tab") ?? undefined;
document.body.classList.toggle("embed", embed);

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const send = (m) => chrome.runtime.sendMessage(m);

let settings = { autoNavigate: false, openIn: "current" };
let current = { results: [], nodes: {}, ctx: {} };
let sel = 0, seq = 0, autoTimer = null;

chrome.storage.sync.get(settings).then((s) => { settings = s; });

function close() { if (embed) parent.postMessage("github-nav:close", "*"); else window.close(); }

async function go(url, newTab = settings.openIn === "new") {
  await send({ type: "open", url, where: newTab ? "new" : "current" });
  close();
}

function targetOf(it) {
  const t = it.url ?? current.nodes[it.steps?.at(-1)?.node]?.url;
  return t ? fillUrl(t, current.ctx) : null;
}

function link(it, label = it.title) {
  const f = targetOf(it);
  if (!f) return esc(label);
  if (f.missing.length) return `${esc(label)} <span class="need">(open a ${f.missing.includes("repo") ? "repository" : f.missing.join("/")} first)</span>`;
  return `<a href="${esc(f.url)}" data-url="${esc(f.url)}">${esc(label)}</a>`;
}

function renderCtx() {
  const c = current.ctx;
  $("ctx").textContent = c.repo ? `In ${c.owner}/${c.repo}` : c.org ? `In org ${c.org}` : c.owner ? `On ${c.owner}` : "";
}

function render() {
  const ol = $("results");
  const { results, nodes } = current;
  if (!results.length) { ol.innerHTML = $("q").value.trim() ? `<li class="empty">No GitHub page matches that.</li>` : ""; return; }
  ol.innerHTML = results.map((r, i) => {
    const it = nodes[r.id];
    const wf = !!it.steps;
    const path = (it.path ?? []).map((p, j, a) => j === a.length - 1 ? `<b>${esc(p)}</b>` : esc(p)).join(" › ");
    return `<li class="r" role="option" data-i="${i}" aria-selected="${i === sel}">
      <div class="t">${link(it)}${wf ? `<span class="kind">workflow</span>` : ""}<span class="s">${r.score.toFixed(2)}</span></div>
      ${path ? `<div class="path">${path}</div>` : ""}
      <div class="d">${esc(it.desc)}</div>
      ${it.tip ? `<div class="tip">→ ${esc(it.tip)}</div>` : ""}
      ${wf ? `<ol class="steps">${it.steps.map((s) => `<li>${nodes[s.node] ? link(nodes[s.node]) : esc(s.node)}: ${esc(s.do)}</li>`).join("")}</ol>` : ""}
    </li>`;
  }).join("");
}

function cancelAuto() { clearTimeout(autoTimer); autoTimer = null; $("auto").hidden = true; $("auto").classList.remove("run"); }

function maybeAuto() {
  cancelAuto();
  if (!settings.autoNavigate || !current.results.length) return;
  const d = decide(current.results.map((r) => ({ score: r.score })));
  if (d.action !== "navigate") return;
  const it = current.nodes[current.results[0].id];
  const f = targetOf(it);
  if (!f || f.missing.length) return;
  $("autoText").textContent = `Going to ${it.title}${settings.openIn === "new" ? " in a new tab" : ""}… (Esc to stay)`;
  $("auto").hidden = false;
  requestAnimationFrame(() => $("auto").classList.add("run"));
  autoTimer = setTimeout(() => go(f.url), 1800);
}

let debounce = null;
$("q").addEventListener("input", () => {
  cancelAuto();
  clearTimeout(debounce);
  debounce = setTimeout(search, 120);
});

async function search() {
  const query = $("q").value.trim();
  const my = ++seq;
  if (query.length < 2) { current.results = []; render(); return; }
  const r = await send({ type: "search", query, k: 8, tabUrl });
  if (my !== seq) return;
  if (r.error) { $("status").textContent = r.error; return; }
  // Drop results below the "nothing relevant" bar, but keep the best one visible if all are low.
  const d = decide(r.results);
  current = { ...r, results: d.action === "none" ? [] : r.results };
  sel = 0;
  renderCtx(); render();
  $("status").textContent = `${r.ms.toFixed(0)} ms · ${d.action === "navigate" ? "confident match" : d.action === "none" ? "no confident match" : `${current.results.length} candidates`}`;
  if (my === seq) setTimeout(() => { if (my === seq) maybeAuto(); }, 600);
}

$("f").addEventListener("submit", (e) => e.preventDefault());
document.addEventListener("keydown", (e) => {
  const n = current.results.length;
  if (e.key === "Escape") { if (autoTimer) cancelAuto(); else close(); e.preventDefault(); }
  else if (e.key === "ArrowDown" && n) { sel = (sel + 1) % n; render(); e.preventDefault(); }
  else if (e.key === "ArrowUp" && n) { sel = (sel - 1 + n) % n; render(); e.preventDefault(); }
  else if (e.key === "Enter" && n) {
    const f = targetOf(current.nodes[current.results[sel].id]);
    if (f && !f.missing.length) go(f.url, e.metaKey || e.ctrlKey || settings.openIn === "new");
    e.preventDefault();
  }
});
$("results").addEventListener("click", (e) => {
  const a = e.target.closest("a[data-url]");
  if (a) { e.preventDefault(); go(a.dataset.url, e.metaKey || e.ctrlKey || settings.openIn === "new"); return; }
  const li = e.target.closest("li.r");
  if (li) { sel = +li.dataset.i; render(); }
});

// Status line while the model downloads.
function showStatus(s) {
  if (!s) return;
  $("status").textContent = s.state === "ready" ? `Model ready (${s.texts} entries)` :
    s.state === "error" ? `Error: ${s.error}` :
    s.phase === "download" && s.total ? `Downloading model… ${Math.round(100 * s.loaded / s.total)}%` :
    s.phase === "index" ? "Indexing GitHub pages…" : "Loading model…";
}
chrome.runtime.onMessage.addListener((m) => { if (m.type === "status" && m.status) showStatus(m.status); });
send({ type: "status" }).then(showStatus);
send({ type: "context", tabUrl }).then((c) => { current.ctx = c ?? {}; renderCtx(); });
$("q").focus();
