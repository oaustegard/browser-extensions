// Reads the same endpoint as claude.ai's Code sidebar. It is undocumented and can change.
const API = "/v1/code/sessions";
const POLL_MS = 20_000;
const ARCHIVED_MS = 5 * 60_000; // archived rows rarely change and are the bulk of the data
const PAGE_LIMIT = 10;

const COLUMNS = [
  ["wait", "Waiting on you"],
  ["work", "Working"],
  ["review", "Ready for review"],
  ["done", "Done"],
];
const $ = id => document.getElementById(id);
let active = null, archived = [], archivedAt = 0, archivedMore = false;
let syncedAt = 0, problem = "", busy = false;
let orgs = null, org = "";

// Runs here, and also inside a claude.ai tab via chrome.scripting, so it must stay self-contained.
async function request(url, org) {
  const r = await fetch(url, {
    credentials: "include",
    headers: { "anthropic-version": "2023-06-01", ...(org && { "x-organization-uuid": org }) },
    signal: AbortSignal.timeout(15_000),
  });
  const text = await r.text();
  try { return { status: r.status, body: JSON.parse(text) }; }
  catch { return { status: r.status, body: null }; }
}

// If claude.ai refuses the extension's own request, make it from an open claude.ai tab instead.
async function viaTab(url, org) {
  const tabs = await chrome.tabs.query({ url: "https://claude.ai/*", discarded: false });
  for (const tab of tabs) {
    try {
      const run = chrome.scripting.executeScript({ target: { tabId: tab.id }, func: request, args: [url, org] });
      const late = new Promise((_, no) => setTimeout(no, 16_000, new Error("tab did not answer")));
      const [{ result }] = await Promise.race([run, late]);
      if (result?.body) return result;
    } catch { /* frozen or closing tab: try the next one */ }
  }
  return null;
}

async function get(path, org = "") {
  const url = "https://claude.ai" + path;
  let res = null;
  try { res = await request(url, org); } catch { /* network-level refusal, handled below */ }
  if (res?.status === 401) throw new Error("You are signed out. Sign in at claude.ai, then refresh.");
  if (res?.status !== 200 || !res.body) res = await viaTab(url, org) || res;
  if (!res) throw new Error("Couldn't reach claude.ai. Open it in a tab, then refresh.");
  if (res.status === 401) throw new Error("You are signed out. Sign in at claude.ai, then refresh.");
  if (res.status !== 200) throw new Error(`claude.ai answered ${res.status}: ${res.body?.error?.message || "no details"}`);
  return res.body;
}
const changed = what => new Error(`claude.ai changed its ${what} format; the extension needs an update.`);

// The organizations that have the Claude app; API-only ones have no sessions here.
async function loadOrgs() {
  const list = await get("/api/organizations");
  if (!Array.isArray(list) || !list.length) throw changed("organization list");
  const app = list.filter(o => o.capabilities?.includes("chat"));
  orgs = (app.length ? app : list).map(o => ({ id: o.uuid, name: o.name || o.display_name || o.uuid }));
  const saved = localStorage.getItem("org");
  org = orgs.some(o => o.id === saved) ? saved : orgs[0].id;
  $("org").replaceChildren(...orgs.map(o => new Option(o.name, o.id, false, o.id === org)));
  $("orgs").hidden = orgs.length < 2;
}

async function list(status, pages, org) {
  const rows = new Map();
  let cursor = "";
  for (let i = 0; i < pages; i++) {
    const page = await get(API + "?" + new URLSearchParams({ limit: "100", statuses: status, ...(cursor && { cursor }) }), org);
    if (!Array.isArray(page.data)) throw changed("session list");
    for (const s of page.data) rows.set(s.id, card(s));
    cursor = page.next_cursor || "";
    if (!cursor) break;
  }
  return { rows: [...rows.values()], more: Boolean(cursor) };
}

function card(s) {
  const m = s.external_metadata || {}, turn = m.post_turn_summary || {};
  const bucket = (s.status_bucket || "").replace("SESSION_STATUS_BUCKET_", "").toLowerCase();
  const repos = (s.config?.sources || []).filter(x => x.url).map(x => x.url.replace(/\.git$/, "").split("/").pop());
  const c = {
    id: s.id, bucket,
    title: s.title || "Untitled",
    archived: s.status === "archived",
    updated: s.last_event_at || s.updated_at || "",
    unread: Boolean(s.unread),
    // idle containers disconnect normally; it only matters if the session still claims to be working
    lost: bucket === "working" && s.connection_status === "disconnected",
    needs: bucket === "working" ? "" : turn.needs_action || "",
    note: (bucket === "working" && m.task_summary) || s.status_line || turn.recent_action || "",
    repo: (repos[0] || "") + (repos.length > 1 ? ` +${repos.length - 1}` : ""),
    tags: (s.tags || []).filter(t => !/^(config|machine-id|ui):/.test(t)),
  };
  c.column = c.archived || bucket === "completed" ? "done"
    : bucket === "review_ready" ? "review"
    : bucket === "working" && !c.lost ? "work"
    : "wait"; // blocked, failed, lost, or a state this version doesn't know
  c.text = [c.title, c.note, c.needs, ...repos, ...c.tags].join(" ").toLowerCase();
  return c;
}

async function refresh(force) {
  if (busy) return;
  busy = true;
  $("refresh").disabled = true;
  let asked = org;
  try {
    if (!orgs) { await loadOrgs(); asked = org; }
    const open = await list("active", PAGE_LIMIT, asked);
    let old = null;
    if ($("archived").checked && (force || Date.now() - archivedAt > ARCHIVED_MS)) {
      old = await list("archived", 1, asked);
    }
    if (asked === org) { // otherwise the organization was switched meanwhile: drop these rows
      active = open.rows;
      if (old) { archived = old.rows; archivedMore = old.more; archivedAt = Date.now(); }
      syncedAt = Date.now();
      problem = "";
    }
  } catch (e) {
    if (asked === org) problem = e.message;
  }
  busy = false;
  if (asked !== org) return refresh();
  $("refresh").disabled = false;
  render();
}

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
}
function ago(t) {
  const s = Math.max(0, Math.round((Date.now() - new Date(t)) / 1000));
  if (Number.isNaN(s)) return "";
  if (s < 60) return "just now";
  if (s < 3600) return Math.round(s / 60) + " min ago";
  if (s < 172800) return Math.round(s / 3600) + " h ago";
  return Math.round(s / 86400) + " d ago";
}
function row(c) {
  const li = el("li"), a = el("a", c.unread ? "unread" : "", c.title), meta = el("div", "meta");
  // the list says cse_<id>; the page address says session_<id>
  a.href = "https://claude.ai/code/" + encodeURIComponent(c.id.replace(/^cse_/, "session_"));
  a.target = "_blank";
  a.rel = "noopener";
  li.append(a);
  if (c.needs) li.append(el("p", "ask", c.needs));
  else if (c.note) li.append(el("p", "note", c.note));
  meta.append(el("span", "", ago(c.updated)));
  if (c.repo) meta.append(el("span", "", c.repo));
  if (c.lost) meta.append(el("span", "chip", "lost its worker"));
  else if (c.column === "wait" && c.bucket !== "blocked") meta.append(el("span", "chip", c.bucket || "unknown state"));
  if (c.archived) meta.append(el("span", "chip", "archived"));
  for (const t of c.tags) meta.append(el("span", "chip", t));
  li.append(meta);
  return li;
}
function render() {
  const status = $("status");
  status.className = problem ? "problem" : "dim";
  if (problem) status.textContent = problem + (syncedAt ? ` Showing data from ${ago(syncedAt)}.` : "");
  if (!active) return;
  const q = $("filter").value.trim().toLowerCase(), live = new Set(active.map(c => c.id));
  const all = $("archived").checked ? [...active, ...archived.filter(c => !live.has(c.id))] : active;
  const shown = all.filter(c => c.text.includes(q)).sort((a, b) => b.updated.localeCompare(a.updated));
  if (!problem) {
    status.textContent = `${active.length} open sessions, updated ${ago(syncedAt)}.` +
      ($("archived").checked && archivedMore ? ` Showing the newest ${archived.length} archived.` : "");
  }
  $("board").replaceChildren(...COLUMNS.map(([key, name]) => {
    const rows = shown.filter(c => c.column === key);
    const sec = el("section"), h = el("h2", "", name), ul = el("ul");
    sec.id = key;
    h.style.setProperty("--c", `var(--${key})`);
    h.append(el("span", "", String(rows.length)));
    ul.append(...rows.map(row));
    if (!rows.length) ul.append(el("li", "empty", q ? "No match" : "Nothing here"));
    sec.append(h, ul);
    return sec;
  }));
  const waiting = active.filter(c => c.column === "wait").length;
  document.title = (waiting ? `(${waiting}) ` : "") + "Session board";
}

$("org").addEventListener("change", () => {
  org = $("org").value;
  localStorage.setItem("org", org);
  active = null; archived = []; archivedAt = 0; archivedMore = false; syncedAt = 0; problem = "";
  $("board").replaceChildren();
  $("status").className = "dim";
  $("status").textContent = "Loading sessions…";
  document.title = "Session board";
  refresh();
});
$("filter").addEventListener("input", render);
$("archived").addEventListener("change", () => { render(); refresh(); });
$("refresh").addEventListener("click", () => refresh(true));
document.addEventListener("visibilitychange", () => { if (!document.hidden) refresh(); });
setInterval(() => { if (!document.hidden) refresh(); }, POLL_MS);
refresh();
