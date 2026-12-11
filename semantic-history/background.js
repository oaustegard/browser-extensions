// Service worker: decides what gets indexed and keeps the index in step with browser history.
//
// A page is "read" once it has been the active tab of the focused window for dwellSec seconds. Then the
// worker checks the exclusion rules, reads the page text with Readability, checks the page for sensitive
// signals, and hands the text to the offscreen document, which embeds it with SparseUp on the GPU.
//
// Every other URL in history gets a title entry: its title and domain, embedded the same way, so search covers
// pages that were only visited. syncTitles adds them: all of history at install, startup and every 6 hours, and
// recent visits a minute or so after they happen.
//
// History deletions remove pages from the index: onVisitRemoved for deletions while Chrome runs, and a
// sweep at startup (and every 6 hours) for anything removed while the extension was not running.

import * as db from "./lib/db.js";
import { DEFAULT_EXCLUDES, pageSignals, pageVerdict, titleVerdict, urlVerdict } from "./lib/sensitive.js";
import { getSettings, hash, hostOf } from "./lib/util.js";

chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

// ---------- offscreen document ----------

let creating = null;
async function ensureOffscreen() {
  const has = chrome.runtime.getContexts
    ? (await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] })).length > 0
    : await chrome.offscreen.hasDocument();
  if (has) return;
  creating ??= chrome.offscreen.createDocument({
    url: "offscreen.html",
    reasons: ["WORKERS"],
    justification: "Runs the local search model on the GPU to index pages and answer searches.",
  }).finally(() => { creating = null; });
  await creating;
}

async function callOffscreen(type, payload = {}) {
  await ensureOffscreen();
  // A just-created document may not have registered its listener yet: then no one answers
  // (undefined, or a "Receiving end does not exist" error). Ask again for up to 2 s.
  let r;
  for (let i = 0; i < 10 && !r; i++) {
    if (i) await new Promise((res) => setTimeout(res, 200));
    r = await chrome.runtime.sendMessage({ target: "offscreen", type, ...payload }).catch(() => undefined);
  }
  if (!r) throw new Error("offscreen document did not answer");
  if (!r.ok) throw new Error(r.error);
  return r.result;
}

// ---------- skip log (host and reason only) ----------

async function noteSkip(url, reason) {
  let host = "";
  try { host = new URL(url).hostname; } catch {}
  const { skips = [] } = await chrome.storage.local.get("skips");
  skips.unshift({ host, reason, at: Date.now() });
  await chrome.storage.local.set({ skips: skips.slice(0, 100) });
}

// ---------- reading a page ----------

const indexing = new Set();

// Claim the URL before the first await: two dwell triggers for one tab otherwise both pass the check.
async function indexTab(tabId, url) {
  if (indexing.has(url)) return;
  indexing.add(url);
  try {
    const s = await getSettings();
    if (s.paused) return;
    const excludes = s.excludes ?? DEFAULT_EXCLUDES;
    const why = urlVerdict(url, { excludes, auto: s.autoSensitive });
    if (why) { if (why !== "not a web page") await noteSkip(url, why); return; }

    // Only pages that history has: their removal from history is what removes them here.
    const visits = await chrome.history.getVisits({ url });
    if (!visits.length) { await noteSkip(url, "not in browser history"); return; }
    const visitTime = Math.max(...visits.map((v) => v.visitTime));

    const [{ result: sig } = {}] = await chrome.scripting.executeScript({ target: { tabId }, func: pageSignals });
    const tab = await chrome.tabs.get(tabId);
    if (tab.url !== url) return;
    const verdict = sig ? pageVerdict(url, tab.title, sig, { auto: s.autoSensitive }) : null;
    if (verdict) { await noteSkip(url, verdict); return; }

    await chrome.scripting.executeScript({ target: { tabId }, files: ["lib/vendor/Readability.js"] });
    const [{ result: page } = {}] = await chrome.scripting.executeScript({ target: { tabId }, func: extractPage });
    if (!page) return;
    const h = hash(page.title + "\n" + page.text);
    const prev = await db.getPage(url);
    if (prev && prev.hash === h) { await db.addVisit(url, visitTime); return; }
    await callOffscreen("index", { page: { url, title: page.title || tab.title || url, text: page.text, lang: page.lang, visitTime, hash: h } });
  } catch (e) {
    // Pages Chrome does not let extensions script (Web Store, other extensions, PDFs) end here.
    if (!/Cannot access|cannot be scripted|No tab with id|Frame with ID/i.test(String(e?.message))) console.warn("index failed:", e?.message);
  } finally {
    indexing.delete(url);
  }
}

// Runs in the page after Readability.js. Returns title and readable text with paragraph breaks.
function extractPage() {
  const BLOCK = "p, li, h1, h2, h3, h4, h5, h6, pre, blockquote, td, th, dt, dd, figcaption";
  const textOf = (root) => {
    const blocks = [...root.querySelectorAll(BLOCK)].filter((el) => !el.querySelector(BLOCK));
    const t = blocks.length ? blocks.map((el) => el.textContent.trim()).filter(Boolean).join("\n") : root.textContent;
    return t.replace(/[ \t ]+/g, " ").replace(/\n\s*\n+/g, "\n").trim();
  };
  let text = "";
  try {
    // Readability serializes and re-parses its copy (page.innerHTML on a retry pass). Chrome checks inline
    // handlers against the page's CSP whenever markup is parsed, even in a detached document, so a page with
    // a nonce CSP (Google search) logs a violation per handler. Cloning doesn't parse; strip on* attributes first.
    const doc = document.cloneNode(true);
    for (const el of doc.querySelectorAll("*")) {
      for (const a of [...el.attributes]) if (a.name.startsWith("on")) el.removeAttribute(a.name);
    }
    // eslint-disable-next-line no-undef
    const art = new Readability(doc, { charThreshold: 300 }).parse();
    if (art?.content) text = textOf(new DOMParser().parseFromString(art.content, "text/html").body);
  } catch (e) { /* fall through to the body text */ }
  if (text.length < 200) text = (document.body?.innerText || "").replace(/[ \t ]+/g, " ").replace(/\n\s*\n+/g, "\n").trim();
  const desc = document.querySelector('meta[name="description"], meta[property="og:description"]')?.content || "";
  if (desc && !text.includes(desc.slice(0, 40))) text = desc + "\n" + text;
  return { title: document.title, text: text.slice(0, 60000), lang: document.documentElement.lang || "" };
}

// ---------- dwell tracking ----------

const timers = new Map();   // tabId -> timeout

function disarm(tabId) { clearTimeout(timers.get(tabId)); timers.delete(tabId); }

async function arm(tab) {
  if (!tab || tab.incognito || !tab.active || !/^https?:/.test(tab.url || "")) return;
  disarm(tab.id);
  const { dwellSec } = await getSettings();
  const { id, url } = tab;
  timers.set(id, setTimeout(async () => {
    timers.delete(id);
    try {
      const t = await chrome.tabs.get(id);
      const w = await chrome.windows.get(t.windowId);
      if (t.active && t.url === url && w.focused && t.status === "complete") await indexTab(id, url);
    } catch { /* tab closed */ }
  }, dwellSec * 1000));
}

chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  for (const k of [...timers.keys()]) if (k !== tabId) disarm(k);
  arm(await chrome.tabs.get(tabId).catch(() => null));
});
chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
  if (change.url) disarm(tabId);
  if ((change.status === "complete" || change.url) && tab.active) arm(tab);
});
chrome.tabs.onRemoved.addListener(disarm);
chrome.windows.onFocusChanged.addListener(async (windowId) => {
  for (const k of [...timers.keys()]) disarm(k);
  if (windowId === chrome.windows.WINDOW_ID_NONE) return;
  const [tab] = await chrome.tabs.query({ active: true, windowId });
  arm(tab);
});

// ---------- history deletions ----------

async function reconcile(url) {
  const visits = await chrome.history.getVisits({ url });
  return db.reconcile(url, visits.map((v) => v.visitTime));
}

async function notifyChanged() { chrome.runtime.sendMessage({ type: "index-changed" }).catch(() => {}); }

chrome.history.onVisitRemoved.addListener(async ({ allHistory, urls }) => {
  if (allHistory) await db.clearAll();
  else for (const url of urls || []) await reconcile(url);
  notifyChanged();
});

// Read pages are checked visit by visit; title entries are checked by syncTitles against the whole history.
async function sweep() {
  const pages = (await db.allPages()).filter((p) => p.kind !== "title");
  let deleted = 0, trimmed = 0;
  for (const p of pages) {
    const r = await reconcile(p.url);
    if (r === "deleted") deleted++;
    if (r === "trimmed") trimmed++;
  }
  await chrome.storage.local.set({ lastSweep: { at: Date.now(), pages: pages.length, deleted, trimmed } });
  if (deleted || trimmed) notifyChanged();
}

// ---------- title entries ----------

const TITLE_BATCH = 200;      // URLs per call to the offscreen document

const titleText = (url, title) => {
  const host = hostOf(url);
  if (title) return `${title}\n${host}`;
  try { const u = new URL(url); return host + decodeURIComponent(u.pathname).replace(/[/_-]+/g, " "); } catch { return host; }
};

// Bring title entries in line with history. full: all of history, and delete entries whose URL history no
// longer has or the rules now exclude; otherwise only URLs visited since the last sync. One sync at a time;
// a request during a sync runs after it, as a full sync if any request was full.
let syncing = null, again = null;
function syncTitles(full = false) {
  if (syncing) { again = again === "full" || full ? "full" : "recent"; return syncing; }
  syncing = doSyncTitles(full)
    .catch((e) => console.warn("title sync failed:", e?.message))
    .finally(() => {
      syncing = null;
      if (again) { const f = again === "full"; again = null; syncTitles(f); }
    });
  return syncing;
}

async function doSyncTitles(full) {
  const s = await getSettings();
  if (s.paused || !s.indexTitles) return;
  const { titleSyncAt = 0 } = await chrome.storage.local.get("titleSyncAt");
  const started = Date.now();
  // A minute of overlap: a visit recorded just before the last sync may not have had its title yet.
  const since = full || !titleSyncAt ? 0 : titleSyncAt - 60_000;
  const items = await chrome.history.search({ text: "", startTime: since, endTime: started + 1, maxResults: 1_000_000 });
  const pages = new Map((await db.allPages()).map((p) => [p.url, p]));
  const opts = { excludes: s.excludes ?? DEFAULT_EXCLUDES, auto: s.autoSensitive };

  const todo = [], moved = [], keep = new Set();
  for (const h of items) {
    const p = pages.get(h.url);
    if (p && p.kind !== "title") continue;             // read: its passages are already indexed
    if (titleVerdict(h.url, h.title, opts)) continue;
    keep.add(h.url);
    const text = titleText(h.url, h.title);
    const th = hash(text);
    if (p?.hash === th) { if (p.visits[0] !== h.lastVisitTime) moved.push([h.url, h.lastVisitTime]); continue; }
    todo.push({ url: h.url, title: h.title || "", text, hash: th, visitTime: h.lastVisitTime });
  }
  let removed = 0;
  if (full) {
    const gone = [...pages.values()].filter((p) => p.kind === "title" && !keep.has(p.url)).map((p) => p.url);
    if (gone.length) removed = await db.deleteTitles(gone);
  }
  await db.setTitleVisits(moved);

  let written = 0;
  for (let i = 0; i < todo.length; i += TITLE_BATCH) {
    const now = await getSettings();
    if (now.paused || !now.indexTitles) return;        // stopped mid-sync: the next sync resumes from the old mark
    written += (await callOffscreen("index-titles", { items: todo.slice(i, i + TITLE_BATCH) })).written;
  }
  await chrome.storage.local.set({ titleSyncAt: started, lastTitleSync: { at: Date.now(), full, history: items.length, written, removed } });
  if (removed || moved.length) notifyChanged();
}

// New visits: sync about a minute later, once the page has its title. The alarm is not reset by every visit,
// so steady browsing still syncs once a minute.
chrome.history.onVisited.addListener(async () => {
  if (!(await chrome.alarms.get("titles"))) chrome.alarms.create("titles", { delayInMinutes: 1 });
});

chrome.runtime.onStartup.addListener(async () => { await sweep(); syncTitles(true); });
chrome.runtime.onInstalled.addListener(async () => {
  chrome.alarms.create("sweep", { periodInMinutes: 360 });
  await sweep();
  callOffscreen("warm").catch(() => {});   // start the one-time model download
  syncTitles(true);
});
chrome.alarms.onAlarm.addListener(async (a) => {
  if (a.name === "sweep") { await sweep(); syncTitles(true); }
  if (a.name === "titles") syncTitles(false);
});

// ---------- omnibox: type "sh", a space, then a query ----------
//
// Suggestions come from the same SparseUp search as the side panel when the model is loaded or cached, and
// from Chrome's own history search otherwise (no 151 MB download on a keystroke). Choosing a suggestion opens
// that page; Enter on the typed text opens the side panel with the query, or the search page in a tab.

const OMNI_LIMIT = 6;
const xml = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" }[c]));
let omniSeq = 0, omniWin = null, omniUrls = new Set();

chrome.omnibox.setDefaultSuggestion({ description: "Search SemanticHistory for <match>%s</match>" });

function omniTitle(title, terms) {
  const lits = (terms || []).filter((t) => t.literal && t.term.length > 1).map((t) => t.term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const x = xml(title);
  return lits.length ? x.replace(new RegExp(`\\b(${lits.map(xml).join("|")})`, "gi"), "<match>$1</match>") : x;
}

async function omniSuggest(text) {
  const st = await callOffscreen("status").catch(() => null);
  const semantic = st && (st.model.state === "ready" || (st.cached && st.model.state !== "error"));
  if (semantic) {
    try {
      const r = await callOffscreen("search", { query: text, limit: OMNI_LIMIT });
      return r.results.map((x) => ({
        content: x.url,
        description: `${omniTitle(x.title || x.url, x.terms)} <dim>· ${xml(x.host || hostOf(x.url))} · ${x.titleOnly ? "visited" : "read"}</dim> <url>${xml(x.url)}</url>`,
      }));
    } catch (e) { console.warn("omnibox search failed:", e?.message); }
  } else if (st?.model.state === "idle") callOffscreen("warm").catch(() => {});
  const hits = await chrome.history.search({ text, startTime: 0, maxResults: OMNI_LIMIT });
  return hits.map((h) => ({ content: h.url, description: `${xml(h.title || h.url)} <dim>· keyword match</dim> <url>${xml(h.url)}</url>` }));
}

chrome.omnibox.onInputStarted.addListener(() => {
  chrome.windows.getLastFocused().then((w) => { omniWin = w.id; }).catch(() => {});
});

chrome.omnibox.onInputChanged.addListener(async (text, suggest) => {
  const seq = ++omniSeq;
  const q = text.trim();
  if (!q) return;
  await new Promise((r) => setTimeout(r, 150));      // let a burst of keystrokes settle
  if (seq !== omniSeq) return;
  const list = await omniSuggest(q).catch(() => []);
  if (seq !== omniSeq) return;
  // A suggestion's content must differ from the typed text, or Chrome drops it.
  const out = list.filter((s) => s.content !== text);
  omniUrls = new Set(out.map((s) => s.content));
  suggest(out);
});

async function openUrl(url, disposition) {
  if (disposition === "newForegroundTab") return chrome.tabs.create({ url, active: true });
  if (disposition === "newBackgroundTab") return chrome.tabs.create({ url, active: false });
  const [open] = await chrome.tabs.query({ url: url.split("#")[0] }).catch(() => []);
  if (open) {
    await chrome.tabs.update(open.id, { active: true });
    return chrome.windows.update(open.windowId, { focused: true });
  }
  return chrome.tabs.update({ url });
}

chrome.omnibox.onInputEntered.addListener(async (text, disposition) => {
  if (omniUrls.has(text) || /^https?:\/\//i.test(text)) return openUrl(text, disposition);
  const q = text.trim();
  if (!q) return;
  const page = chrome.runtime.getURL(`sidepanel.html?q=${encodeURIComponent(q)}`);
  if (disposition === "currentTab" && omniWin != null) {
    // sidePanel.open needs the user gesture, so it goes first, before any other await.
    try {
      await chrome.sidePanel.open({ windowId: omniWin });
      await chrome.storage.session.set({ omniboxQuery: { q, at: Date.now() } });
      return;
    } catch (e) { console.info("side panel did not open from the omnibox:", e?.message); }
  }
  return openUrl(page, disposition === "currentTab" ? "newForegroundTab" : disposition);
});

// ---------- messages from the side panel and the offscreen document ----------

const handlers = {
  call: (msg) => callOffscreen(msg.call, msg.payload),
  "offscreen-idle": async () => { if (chrome.offscreen) await chrome.offscreen.closeDocument().catch(() => {}); return true; },
  "clear-index": async () => { await db.clearAll(); await chrome.storage.local.remove("titleSyncAt"); notifyChanged(); return true; },
  "sync-titles": async () => { await syncTitles(true); return (await chrome.storage.local.get("lastTitleSync")).lastTitleSync; },
  "clear-titles": async () => { const n = await db.deleteTitles(); await chrome.storage.local.remove("titleSyncAt"); notifyChanged(); return n; },
  "delete-page": async (msg) => { await db.deletePage(msg.url); notifyChanged(); return true; },
  sweep: async () => { await sweep(); syncTitles(true); return (await chrome.storage.local.get("lastSweep")).lastSweep; },
  "index-now": async (msg) => { await indexTab(msg.tabId, msg.url); return true; },
};

chrome.runtime.onMessage.addListener((msg, _sender, respond) => {
  if (msg?.target !== "background") return false;
  const h = handlers[msg.type];
  if (!h) return false;
  Promise.resolve().then(() => h(msg))
    .then((result) => respond({ ok: true, result }))
    .catch((e) => respond({ ok: false, error: String(e?.message || e) }));
  return true;
});
