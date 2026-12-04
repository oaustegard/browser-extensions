// Sky Labeler thread map: one Bluesky conversation (a thread, every quote post of it, and everything under
// those) drawn as discs of dots, colored by a label. You answer posts here as in the sidebar, the label
// retrains in the background, and the map recolors. Labels are the same ones the sidebar uses (core.js).
import {
  hooks, LOG, settings, setSetting, store, labels, byId, optNames, optText, optKey, optOfKey, isMulti, isTeacher, goldOf, picks, scoreText, loadLabels,
  stateOf, xrpc, didOf, ML, loadModel, scoreRecs, answer, trainable, uncertainty, T, queueTrain,
  labelStatus, logHead, esc, pct,
} from "./core.js";
import { crawl, layout, parsePostRef } from "./thread.js";
import { openLabelDlg, newStarterFor, takeStarter, starterTitle } from "./labeldlg.js";

const $ = (id) => document.getElementById(id);
const showErr = (e) => { console.error(e); $("err").textContent = String(e?.message || e); };
const fmtN = (n) => n.toLocaleString("en-US");
const plural = (n, one, many = one + "s") => `${fmtN(n)} ${n === 1 ? one : many}`;
const HOUR = 3600e3;
const MAX_SHOWN = 3;   // options colored at once: three hues stay tellable apart for every kind of color vision
const CONSTELLATION = "https://constellation.microcosm.blue/links";

hooks.env = (t) => { $("env").textContent = t; };
hooks.error = showErr;
hooks.labels = () => { rebuildGold(); renderLabelUI(); renderCard(); wantPanels(); dirty(); wantScore(); };
hooks.train = (L, t) => {
  if (L === colorL()) { if (t.of > 1) $("trainbar").firstElementChild.style.width = (100 * t.step / t.of).toFixed(1) + "%"; renderLabelState(); }
};
hooks.trained = () => { $("trainbar").firstElementChild.style.width = "0"; hooks.labels(); };

// ---------- state ----------
let G = null;              // { root, nodes, convs, byHub, t0, hEnd, at, stats }
let colorId = settings.mapColor, breakId = settings.mapBreak ?? "";
let gold = new Map();      // uri -> the options of your answer to the color label
let goldB = new Map();     // uri -> the options of your answer to the breakdown label
let sel = -1, hover = -1, selConv = null;
let filter = null;         // { a: option of the color label, b?: option of the breakdown label }
let matches = null;        // Set of node indices that match the search, or null
let cut = Infinity;        // hours after the first post: later posts are not drawn
let view = { x: 0, y: 0, s: 1 };
const colorL = () => byId(colorId);
const breakL = () => (breakId ? byId(breakId) : null);
const hidden = (n) => n.noAuth && settings.hideNoAuth;
const answerable = (n) => !!n.state && !hidden(n);

function shownOf(L) {
  if (!L || L.type === "noul") return ["true"];
  const s = (settings.mapShown ?? {})[L.id];
  return (s ?? optNames(L).slice(0, MAX_SHOWN)).filter((o) => o in L.criteria).slice(0, MAX_SHOWN);
}
function rebuildGold() {
  const L = colorL(), B = breakL();
  // your answers only: a starter's answers train the label but are not shown as yours
  gold = new Map((L?.cases ?? []).filter((c) => !isTeacher(c)).map((c) => [c.id, goldOf(L, c)]));
  goldB = new Map((B?.cases ?? []).filter((c) => !isTeacher(c)).map((c) => [c.id, goldOf(B, c)]));
}
// The options a post has for a label: your answer first, else what the spike picks. On a multi label
// (Topic) there can be several; none when the post is not scored, has no text or is hidden.
function optsOf(n, L, g = gold) {
  if (!L || !n.state || hidden(n)) return [];
  const a = g.get(n.uri);
  if (a?.length) return a;
  const r = n.res[L.id];
  return r && r.v === L.ver ? picks(L, r) : [];
}
// The class a post falls in for a label: an option (the first of its options that is colored, else its
// first), "pending" (not scored yet), "none" (no text) or "hidden" (an account that hides from logged-out visitors).
function classOf(n, L, g = gold) {
  if (!n.state) return "none";
  if (hidden(n)) return "hidden";
  const os = optsOf(n, L, g);
  if (os.length < 2) return os[0] ?? "pending";
  const shown = shownOf(L);
  return os.find((o) => shown.includes(o)) ?? os[0];
}

// ---------- colors ----------
let PAL = {};
function readPalette() {
  const cs = getComputedStyle(document.documentElement), v = (k) => cs.getPropertyValue(k).trim();
  PAL = { s: [v("--s1"), v("--s2"), v("--s3")], other: v("--other"), pending: v("--pending"), hollow: v("--hollow"), disc: v("--disc"), ink: v("--ink"), edge: v("--edge"), bg: v("--bg"), muted: v("--muted") };
}
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => { readPalette(); dirty(); wantPanels(); });
readPalette();
function colorOf(L, cls) {
  if (cls === "pending" || cls === "none") return PAL.pending;
  if (cls === "hidden") return null;
  const i = shownOf(L).indexOf(cls);
  return i >= 0 ? PAL.s[i] : PAL.other;
}

// ---------- loading a thread ----------
let abort = null;
async function backlinks(_m, { target, cursor }, { signal } = {}) {
  const u = new URL(CONSTELLATION);
  u.searchParams.set("target", target); u.searchParams.set("collection", "app.bsky.feed.post");
  u.searchParams.set("path", ".reply.root.uri"); u.searchParams.set("limit", "100");
  if (cursor) u.searchParams.set("cursor", cursor);
  const r = await fetch(u, { signal });
  if (!r.ok) { const e = new Error(`backlinks: HTTP ${r.status}`); e.status = r.status; throw e; }
  const j = await r.json();
  return { uris: (j.linking_records ?? []).map((x) => `at://${x.did}/${x.collection}/${x.rkey}`), cursor: j.cursor };
}
async function resolveUri(s) {
  const ref = parsePostRef(s);
  if (!ref) throw new Error("That is not a link to a Bluesky post.");
  const did = await didOf(ref.actor);
  if (!did) throw new Error(`Could not find the account ${ref.actor}.`);
  return `at://${did}/app.bsky.feed.post/${ref.rkey}`;
}
async function open(uri, { fresh = false } = {}) {
  $("err").textContent = "";
  abort?.abort();
  let data = fresh ? null : await store.kvGet("map:" + uri).catch(() => null);
  if (!data) {
    // the uri may be a reply; the cache is keyed by the thread's root
    const idx = (await store.kvGet("maps").catch(() => null)) ?? [];
    const hit = !fresh && idx.find((m) => m.uris?.includes(uri));
    if (hit) data = await store.kvGet("map:" + hit.root).catch(() => null);
  }
  if (!data) {
    $("start").hidden = true;
    abort = new AbortController();
    $("stopCrawl").hidden = false; $("refresh").hidden = true;
    $("status").textContent = "Fetching the thread…";
    const t0 = performance.now();
    try {
      const res = await crawl(uri, { xrpc, stateOf, backlinks: settings.mapBacklinks === false ? null : backlinks, signal: abort.signal,
        onProgress: (p) => {
          $("status").textContent = `Fetching: ${fmtN(p.posts)} posts, ${fmtN(p.requests)} requests${p.queued ? `, ${p.queued} to go` : ""}…`;
          $("crawlbar").firstElementChild.style.width = (100 * p.requests / (p.requests + p.queued * 1.5 + 1)).toFixed(1) + "%";
        } });
      console.log("crawled", res.nodes.length, "posts in", Math.round(performance.now() - t0), "ms", JSON.stringify(res.stats));
      data = { root: res.root, at: Date.now(), stats: res.stats, nodes: res.nodes.map(({ res: _r, x, y, r, ...k }) => k) };
      store.kvPut("map:" + res.root, data);
      const idx = ((await store.kvGet("maps").catch(() => null)) ?? []).filter((m) => m.root !== res.root);
      const rootN = res.nodes[0];
      idx.unshift({ root: res.root, at: data.at, n: res.nodes.length, title: `@${rootN.handle}: ${rootN.text.slice(0, 90)}`, uris: [uri] });
      for (const m of idx.splice(8)) store.req("kv", "readwrite", (s) => s.delete("map:" + m.root)).catch(() => {});
      store.kvPut("maps", idx);
    } catch (e) { $("status").textContent = ""; showErr(e); showStart(); return; }
    finally { $("stopCrawl").hidden = true; $("crawlbar").firstElementChild.style.width = "0"; abort = null; }
  }
  show(data);
}

function show(data) {
  const nodes = data.nodes.map((n) => ({ ...n, res: {} }));
  const convs = layout(nodes);
  const byHub = new Map(convs.map((c) => [c.hub, c]));
  const t0 = nodes[0].t;
  G = { root: data.root, nodes, convs, byHub, t0, hEnd: Math.max(1, ...nodes.map((n) => (n.t - t0) / HOUR)), at: data.at, stats: data.stats };
  buildGrid();
  history.replaceState(null, "", "?uri=" + encodeURIComponent(data.root));
  const r = nodes[0];
  document.title = `Map: @${r.handle}: ${r.text.slice(0, 50)}`;
  const age = Date.now() - data.at;
  $("status").textContent = `${fmtN(nodes.length)} posts, fetched ${age < 60e3 ? "just now" : age < HOUR ? Math.round(age / 60e3) + " min ago" : age < 48 * HOUR ? Math.round(age / HOUR) + " h ago" : new Date(data.at).toLocaleDateString()}${data.stats?.stopped ? ` (${data.stats.stopped})` : ""}${data.stats?.linksFailed ? "; the backlink index did not answer, so some replies may be missing" : ""}`;
  $("refresh").hidden = false;
  $("start").hidden = true; $("app").hidden = false;
  sel = -1; selConv = null; filter = null; cut = Infinity; matches = null; $("search").value = "";
  resize(); fit(); setupTimeline();
  renderRoot(); renderConvs(); hooks.labels();
}

async function showStart() {
  if (G) return;
  $("start").hidden = false; $("app").hidden = true;
  const idx = (await store.kvGet("maps").catch(() => null)) ?? [];
  $("recent").innerHTML = idx.length ? idx.map((m) => `<div class="recent" data-root="${esc(m.root)}"><div>${esc(m.title)}</div><div class="small muted">${fmtN(m.n)} posts, fetched ${new Date(m.at).toLocaleString()}</div></div>`).join("")
    : `<p class="muted small">None yet.</p>`;
}
$("recent").addEventListener("click", (e) => { const d = e.target.closest(".recent"); if (d) open(d.dataset.root); });
$("go").addEventListener("submit", async (e) => {
  e.preventDefault();
  try { await open(await resolveUri($("link").value)); } catch (err) { showErr(err); }
});
$("stopCrawl").onclick = () => abort?.abort();
$("refresh").onclick = () => G && open(G.root, { fresh: true });

// ---------- the map canvas ----------
const cv = $("map"), ctx = cv.getContext("2d");
let W = 0, H = 0, DPR = 1;
function resize() {
  const r = cv.getBoundingClientRect();
  DPR = devicePixelRatio || 1; W = r.width; H = r.height;
  cv.width = Math.round(W * DPR); cv.height = Math.round(H * DPR);
  dirty();
}
new ResizeObserver(() => { resize(); drawTimeline(); }).observe($("mapwrap"));
const toScreen = (x, y) => [(x - view.x) * view.s + W / 2, (y - view.y) * view.s + H / 2];
const toWorld = (sx, sy) => [(sx - W / 2) / view.s + view.x, (sy - H / 2) / view.s + view.y];
function fitTo(x0, y0, x1, y1, pad = 0.92) {
  view.x = (x0 + x1) / 2; view.y = (y0 + y1) / 2;
  view.s = Math.min(W / Math.max(1, x1 - x0), (H - 40) / Math.max(1, y1 - y0)) * pad;
  dirty();
}
function fit() {
  if (!G) return;
  let a = Infinity, b = Infinity, c = -Infinity, d = -Infinity;
  for (const k of G.convs) { a = Math.min(a, k.x - k.R); b = Math.min(b, k.y - k.R); c = Math.max(c, k.x + k.R); d = Math.max(d, k.y + k.R); }
  fitTo(a, b, c, d);
}
function zoomConv(c) { fitTo(c.x - c.R, c.y - c.R, c.x + c.R, c.y + c.R, c.n > 30 ? 0.8 : 0.35); }
function ensureVisible(n) {
  if (view.s < 2.5) { const [sx, sy] = toScreen(n.x, n.y); view.x += (sx - W / 2) / view.s; view.y += (sy - H / 2) / view.s; view.s = 2.5; }
  const [sx, sy] = toScreen(n.x, n.y);
  if (sx < 40 || sx > W - 40 || sy < 50 || sy > H - 40) { view.x = n.x; view.y = n.y; }
  dirty();
}

// grid for hit tests
let grid = new Map();
const GC = 8;
function buildGrid() {
  grid = new Map();
  for (const n of G.nodes) { const k = Math.floor(n.x / GC) + "," + Math.floor(n.y / GC); if (!grid.has(k)) grid.set(k, []); grid.get(k).push(n.i); }
}
function nodeAt(sx, sy) {
  if (!G) return -1;
  const [x, y] = toWorld(sx, sy), tol = 3 / view.s;
  let best = -1, bd = Infinity;
  const gx = Math.floor(x / GC), gy = Math.floor(y / GC), reach = Math.ceil((7 + tol) / GC);
  for (let i = gx - reach; i <= gx + reach; i++) for (let j = gy - reach; j <= gy + reach; j++) for (const k of grid.get(i + "," + j) ?? []) {
    const n = G.nodes[k];
    if (!drawn(n)) continue;
    const d = Math.hypot(n.x - x, n.y - y);
    if (d < Math.max(n.r, 2.2 / view.s) + tol && d < bd) { bd = d; best = k; }
  }
  return best;
}
function convAt(sx, sy) {
  const [x, y] = toWorld(sx, sy);
  return G?.convs.find((c) => Math.hypot(c.x - x, c.y - y) < c.R) ?? null;
}
const drawn = (n) => (n.t - G.t0) / HOUR <= cut;
const lit = (n) => (!matches || matches.has(n.i)) && (!filter || passes(n));
function passes(n) {
  if (!optsOf(n, colorL()).includes(filter.a)) return false;
  return filter.b === undefined || optsOf(n, breakL(), goldB).includes(filter.b);
}

let raf = 0;
function dirty() { if (!raf) raf = requestAnimationFrame(draw); }
function draw() {
  raf = 0;
  ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
  ctx.clearRect(0, 0, W, H);
  if (!G) return;
  const L = colorL(), s = view.s;
  // discs
  ctx.fillStyle = PAL.disc;
  ctx.beginPath();
  for (const c of G.convs) {
    if (!drawn(G.nodes[c.hub])) continue;
    const [x, y] = toScreen(c.x, c.y), r = c.R * s;
    if (x + r < 0 || x - r > W || y + r < 0 || y - r > H) continue;
    ctx.moveTo(x + r, y); ctx.arc(x, y, r, 0, 2 * Math.PI);
  }
  ctx.fill();
  // dots, batched by style
  const fills = new Map(), hollows = [], rings = [], splits = [], shown = shownOf(L), multi = isMulti(L);
  for (const n of G.nodes) {
    if (!drawn(n)) continue;
    const [x, y] = toScreen(n.x, n.y), r = Math.max(0.9, n.r * s * 0.85);
    if (x + r < 0 || x - r > W || y + r < 0 || y - r > H) continue;
    const cls = classOf(n, L), col = colorOf(L, cls), on = lit(n);
    if (!col) { hollows.push([x, y, r, on]); continue; }
    if (gold.has(n.uri) && on) rings.push([x, y, r]);
    // a post with two or three colored options: a dot split between their colors
    const sh = multi ? shown.filter((o) => optsOf(n, L).includes(o)) : [];
    if (sh.length > 1) { splits.push([x, y, r, on, sh.map((o) => PAL.s[shown.indexOf(o)])]); continue; }
    const key = col + (on ? "" : "|dim");
    if (!fills.has(key)) fills.set(key, []);
    fills.get(key).push(x, y, r);
  }
  for (const [key, a] of fills) {
    const [col, dim] = key.split("|");
    ctx.globalAlpha = dim ? 0.13 : 1;
    ctx.fillStyle = col;
    ctx.beginPath();
    for (let i = 0; i < a.length; i += 3) { ctx.moveTo(a[i] + a[i + 2], a[i + 1]); ctx.arc(a[i], a[i + 1], a[i + 2], 0, 2 * Math.PI); }
    ctx.fill();
  }
  for (const [x, y, r, on, cols] of splits) {
    ctx.globalAlpha = on ? 1 : 0.13;
    cols.forEach((col, j) => {
      const a0 = -Math.PI / 2 + (2 * Math.PI * j) / cols.length, a1 = a0 + (2 * Math.PI) / cols.length;
      ctx.fillStyle = col; ctx.beginPath(); ctx.moveTo(x, y); ctx.arc(x, y, r, a0, a1); ctx.closePath(); ctx.fill();
    });
  }
  ctx.globalAlpha = 1;
  ctx.lineWidth = 1;
  for (const dim of [false, true]) {
    ctx.globalAlpha = dim ? 0.15 : 0.9;
    ctx.strokeStyle = PAL.hollow;
    ctx.beginPath();
    for (const [x, y, r, on] of hollows) if (on !== dim) { const rr = Math.max(0.8, r - 0.5); ctx.moveTo(x + rr, y); ctx.arc(x, y, rr, 0, 2 * Math.PI); }
    ctx.stroke();
  }
  ctx.globalAlpha = 1;
  // your answers: a ring
  ctx.strokeStyle = PAL.ink; ctx.lineWidth = s > 2 ? 1.5 : 1;
  ctx.beginPath();
  for (const [x, y, r] of rings) { ctx.moveTo(x + r + 1, y); ctx.arc(x, y, r + 1, 0, 2 * Math.PI); }
  ctx.stroke();
  // the selected post: its path back to the first post, and a ring
  if (sel >= 0) {
    const n = G.nodes[sel];
    ctx.strokeStyle = PAL.edge; ctx.lineWidth = 1.5;
    ctx.beginPath();
    let a = n;
    ctx.moveTo(...toScreen(a.x, a.y));
    for (let guard = 0; a.parent >= 0 && guard < 2000; guard++) { a = G.nodes[a.parent]; ctx.lineTo(...toScreen(a.x, a.y)); }
    ctx.stroke();
    if (n.quotedI >= 0 && n.via !== "quote") { const q = G.nodes[n.quotedI]; ctx.setLineDash([3, 3]); ctx.beginPath(); ctx.moveTo(...toScreen(n.x, n.y)); ctx.lineTo(...toScreen(q.x, q.y)); ctx.stroke(); ctx.setLineDash([]); }
    const [x, y] = toScreen(n.x, n.y), r = Math.max(4, n.r * s * 0.85 + 3);
    ctx.strokeStyle = PAL.ink; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.arc(x, y, r, 0, 2 * Math.PI); ctx.stroke();
  }
  if (hover >= 0 && hover !== sel) {
    const n = G.nodes[hover], [x, y] = toScreen(n.x, n.y);
    ctx.strokeStyle = PAL.ink; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.arc(x, y, Math.max(3.5, n.r * s * 0.85 + 2), 0, 2 * Math.PI); ctx.stroke();
  }
}

// pan, zoom, hover, click
let drag = null;
cv.addEventListener("pointerdown", (e) => { cv.setPointerCapture(e.pointerId); drag = { x: e.offsetX, y: e.offsetY, vx: view.x, vy: view.y, moved: false }; });
cv.addEventListener("pointermove", (e) => {
  if (drag) {
    const dx = e.offsetX - drag.x, dy = e.offsetY - drag.y;
    if (Math.hypot(dx, dy) > 4) { drag.moved = true; cv.classList.add("drag"); }
    if (drag.moved) { view.x = drag.vx - dx / view.s; view.y = drag.vy - dy / view.s; dirty(); hideTip(); }
    return;
  }
  const h = nodeAt(e.offsetX, e.offsetY);
  if (h !== hover) { hover = h; dirty(); }
  if (h >= 0) showTip(G.nodes[h], e.clientX, e.clientY); else hideTip();
});
cv.addEventListener("pointerup", (e) => {
  const d = drag; drag = null; cv.classList.remove("drag");
  if (!d || d.moved) return;
  const i = nodeAt(e.offsetX, e.offsetY);
  if (i >= 0) select(i, false);
  else { const c = convAt(e.offsetX, e.offsetY); if (c) { select(c.hub, false); if (view.s * c.R < 60) zoomConv(c); } else select(-1); }
});
cv.addEventListener("pointerleave", () => { hover = -1; hideTip(); dirty(); });
cv.addEventListener("wheel", (e) => {
  e.preventDefault();
  const [wx, wy] = toWorld(e.offsetX, e.offsetY);
  view.s = Math.min(80, Math.max(0.05, view.s * Math.exp(-e.deltaY * (e.deltaMode ? 0.05 : 0.0015))));
  view.x = wx - (e.offsetX - W / 2) / view.s; view.y = wy - (e.offsetY - H / 2) / view.s;
  dirty();
}, { passive: false });
cv.addEventListener("dblclick", (e) => { const [wx, wy] = toWorld(e.offsetX, e.offsetY); view.s *= 2; view.x = wx; view.y = wy; dirty(); });
$("fit").onclick = fit;

const tip = $("tip");
function showTip(n, cx, cy) {
  const L = colorL(), os = optsOf(n, L);
  const lab = !os.length ? "" : `<div>${esc(L.name)}: ${gold.has(n.uri) ? esc(os.map((o) => optText(L, o)).join(" + ")) + " (your answer)" : esc(scoreText(L, n.res[L.id]))}</div>`;
  tip.innerHTML = `<div class="h">@${esc(n.handle)} · ${when(n)} · ${fmtN(n.likes)} likes</div><div class="x">${hidden(n) ? "<i>Hidden: the account limits its posts to logged-in users.</i>" : esc(n.state || "(no text)")}</div>${lab}`;
  tip.hidden = false;
  const w = tip.offsetWidth, h = tip.offsetHeight;
  tip.style.left = Math.min(cx + 14, innerWidth - w - 8) + "px";
  tip.style.top = Math.min(cy + 14, innerHeight - h - 8) + "px";
}
function hideTip() { tip.hidden = true; }
function when(n) {
  const h = (n.t - G.t0) / HOUR;
  if (n.i === 0) return new Date(n.t).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
  return h < 1 ? `+${Math.max(0, Math.round(h * 60))} min` : h < 48 ? `+${h.toFixed(h < 10 ? 1 : 0)} h` : `+${(h / 24).toFixed(1)} days`;
}

// ---------- selection and the card ----------
function select(i, center = true) {
  sel = i;
  const n = G?.nodes[i];
  selConv = n ? G.byHub.get(n.conv) : null;
  if (n && center) ensureVisible(n);
  renderCard(); dirty();
  for (const d of $("convs").children) d.classList.toggle("on", selConv && +d.dataset.hub === selConv.hub);
}
function pathText(n) {
  const N = G.nodes;
  if (n.i === 0) return "The first post of the conversation.";
  const hub = N[n.conv];
  if (n.via === "quote") return `Quote post of @${N[n.parent].handle}'s post.`;
  if (n.conv === 0) return n.parent === 0 ? "Reply to the first post." : `Reply in the original thread, to @${N[n.parent].handle}.`;
  return `Reply under @${hub.handle}'s quote post${n.parent === hub.i ? "" : `, to @${N[n.parent].handle}`}.`;
}
function renderCard() {
  const n = G?.nodes[sel];
  if (!n) { $("card").innerHTML = $("card").dataset.help ??= $("card").innerHTML; return; }
  $("card").dataset.help ??= $("card").innerHTML;
  const L = colorL(), N = G.nodes;
  const ctxN = n.parent >= 0 ? N[n.parent] : null;
  let body;
  if (hidden(n)) body = `<div class="text muted">This account limits its posts to logged-in users, so the map does not show the text. Tick "read and label posts from accounts that hide them" on the left to read and label it.</div>`;
  else body = `${ctxN && !hidden(ctxN) ? `<div class="ctx" data-go="${ctxN.i}" title="Go to this post">@${esc(ctxN.handle)}: ${esc(ctxN.state || "(no text)")}</div>` : ""}<div class="text">${esc(n.state || "This post has no text, so it is not labelled.")}</div>`;
  let opts = "";
  if (L && answerable(n)) {
    const r = n.res[L.id], scored = r && r.v === L.ver, g = gold.get(n.uri), c = L.cases.find((x) => x.id === n.uri);
    opts = `<p class="q">${esc(L.instructions)}</p>` + optNames(L).map((o, i) => {
      const pr = scored ? r.probs[o] : null;
      return `<button class="opt${g?.includes(o) ? " on" : ""}" data-o="${esc(o)}" title="${esc(L.criteria[o])}">${pr != null ? `<span class="fill" style="width:${(100 * pr).toFixed(1)}%"></span>` : ""}<span class="name">${esc(optText(L, o))}</span><span class="p">${pr != null ? pct(pr) : ""}</span>${optKey(L, o, i) ? `<kbd>${esc(optKey(L, o, i))}</kbd>` : ""}</button>`;
    }).join("") + `<div class="foot">${g ? `<button data-o="" title="x">Clear</button>${c?.split === "test" ? "<span>held out: this answer measures the label</span>" : ""}` : L.spike && !scored ? "<span>scoring…</span>" : ""}${isMulti(L) ? `<span>Pick every option that fits, then <kbd>u</kbd> for the next post.</span>` : ""}</div>`;
  }
  const chips = labels.filter((x) => x !== L && x.spike && n.res[x.id]?.v === x.ver).map((x) => `<span class="chip" title="${esc(x.name)}">${esc(x.name)}: ${esc(scoreText(x, n.res[x.id]))}</span>`).join("");
  const handle = hidden(n) ? "an account that hides from logged-out visitors" : `@${esc(n.handle)}${n.name ? ` · ${esc(n.name)}` : ""}`;
  const link = hidden(n) ? "" : `<a href="https://bsky.app/profile/${esc(n.did)}/post/${esc(n.uri.split("/").pop())}" target="_blank" rel="noopener">open</a>`;
  $("card").innerHTML = `<div class="who"><span>${handle}</span><span>${when(n)}</span><span>${fmtN(n.likes)} likes</span>${link}</div>
    <div class="path">${esc(pathText(n))}${n.i === G.nodes[0].i ? "" : n.did === N[0].did ? " By the author of the first post." : ""}</div>
    ${body}${opts}${chips ? `<div class="chips">${chips}</div>` : ""}
    <div class="nav">${n.parent >= 0 ? `<button data-go="${n.parent}" title="The post it answers or quotes">Up</button>` : ""}<button id="zoomConv" title="Zoom to the conversation this post is in">Conversation (${fmtN(selConv.n)})</button><button id="cardNext" title="u">Next to answer</button></div>`;
}
$("card").addEventListener("click", (e) => {
  const go = e.target.closest("[data-go]");
  if (go) return select(+go.dataset.go);
  const b = e.target.closest("button[data-o]");
  if (b) return answerSel(b.dataset.o);
  if (e.target.id === "zoomConv" && selConv) zoomConv(selConv);
  if (e.target.id === "cardNext") nextToAnswer();
});
function answerSel(o) {
  const L = colorL(), n = G?.nodes[sel];
  if (!L || !n || !answerable(n)) return;
  answer(L, n, o);
  if (o && !isMulti(L)) nextToAnswer();   // a multi label waits for more options; u moves on
}
// The next post to answer: the one the label is least sure about, among the posts drawn (and matching the
// search or filter, when one is set). Before the label has a spike, a random one.
function nextToAnswer() {
  const L = colorL();
  if (!G || !L) return;
  const cand = G.nodes.filter((n) => answerable(n) && drawn(n) && lit(n) && !gold.has(n.uri) && n.i !== sel);
  if (!cand.length) return;
  let best = null, bu = -1;
  if (L.spike) for (const n of cand) { const r = n.res[L.id], u = r?.v === L.ver ? uncertainty(L, r) : -1; if (u > bu) { bu = u; best = n; } }
  if (!best || bu < 0) best = cand[Math.floor(Math.random() * cand.length)];
  select(best.i);
}
function stepConv(d) {
  if (!G || sel < 0) return;
  const m = selConv.members, k = m.indexOf(sel);
  const next = m[Math.max(0, Math.min(m.length - 1, k + d))];
  if (next !== undefined) select(next);
}

// ---------- the left panel ----------
function renderRoot() {
  const r = G.nodes[0], N = G.nodes;
  const people = new Set(N.map((n) => n.did)).size, underQ = N.filter((n) => n.conv !== 0).length;
  $("rootCard").innerHTML = `<div class="who">@${esc(r.handle)} · ${when(r)} · <a href="https://bsky.app/profile/${esc(r.did)}/post/${esc(r.uri.split("/").pop())}" target="_blank" rel="noopener">open</a></div>
    <div class="text">${esc(r.state)}</div>
    <div class="totals">${fmtN(N.length)} posts by ${fmtN(people)} people in ${fmtN(G.convs.length)} conversations; ${fmtN(underQ)} posts are under quote posts.</div>`;
  const nA = N.filter((n) => n.noAuth).length;
  $("noAuthNote").textContent = `${fmtN(nA)} posts (${pct(nA / N.length)}) are from such accounts. Bluesky's API returns them; the accounts ask that people who are not logged in do not see them. Hidden, they show as hollow dots and are not labelled.`;
}
function renderLabelUI() {
  if (!byId(colorId)) colorId = (labels.find((L) => L.spike) ?? labels[0])?.id;
  if (breakId && !byId(breakId)) breakId = "";
  $("colorBy").innerHTML = labels.map((L) => `<option value="${esc(L.id)}" ${L.id === colorId ? "selected" : ""}>${esc(L.name)}${L.spike ? "" : " (not trained)"}</option>`).join("");
  $("breakBy").innerHTML = `<option value="">nothing</option>` + labels.filter((L) => L.id !== colorId).map((L) => `<option value="${esc(L.id)}" ${L.id === breakId ? "selected" : ""}>${esc(L.name)}${L.spike ? "" : " (not trained)"}</option>`).join("");
  renderLabelState();
}
function renderLabelState() {
  const L = colorL();
  if (!L) return;
  const t = trainable(L), tr = T.training?.L === L;
  $("labelState").textContent = labelStatus(L) + (T.queue.includes(L) ? " Queued to train." : "");
  $("trainNow").disabled = !t.ok || tr;
  $("stopTrain").hidden = !(tr && T.training.step);
  $("starterBtn").hidden = true;
  newStarterFor(L).then((s) => { if (s && colorL() === L) { $("starterBtn").hidden = false; $("starterBtn").title = starterTitle(s); } });
}
$("colorBy").onchange = () => { colorId = $("colorBy").value; setSetting("mapColor", colorId); filter = null; hooks.labels(); };
$("breakBy").onchange = () => { breakId = $("breakBy").value; setSetting("mapBreak", breakId); filter = null; hooks.labels(); };
$("newLabel").onclick = () => openLabelDlg(null, (L) => { colorId = L.id; setSetting("mapColor", L.id); hooks.labels(); });
$("editLabel").onclick = () => colorL() && openLabelDlg(colorL(), () => hooks.labels());
$("trainNow").onclick = () => { const L = colorL(); if (L && trainable(L).ok) queueTrain(L); };
$("stopTrain").onclick = () => { T.stop = true; };
$("starterBtn").onclick = async () => {
  const L = colorL();
  try { const done = L && await takeStarter(L, async (text) => confirm(text)); if (done) { $("status").textContent = done; wantScore(); } } catch (e) { showErr(e); }
};
$("leastSure").onclick = nextToAnswer;
$("showNoAuth").checked = !settings.hideNoAuth;
$("showNoAuth").onchange = () => { setSetting("hideNoAuth", !$("showNoAuth").checked); renderCard(); hooks.labels(); };
$("copyLog").onclick = async () => {
  const text = [...logHead(), G ? `map: ${G.root} ${G.nodes.length} posts ${JSON.stringify(G.stats ?? {})}` : "no map", ...LOG].join("\n");
  try { await navigator.clipboard.writeText(text); $("logNote").textContent = "Copied."; }
  catch { const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([text])); a.download = "sky-labeler-map-log.txt"; a.click(); $("logNote").textContent = "Saved as a file."; }
};

// counts per option over the posts drawn (a post counts under each of its options), and of the posts
// with no option, per class; labelled is the number of posts with an option
function counts(L, g) {
  const m = new Map(), add = (k) => m.set(k, (m.get(k) ?? 0) + 1);
  let labelled = 0;
  for (const n of G.nodes) {
    if (!drawn(n)) continue;
    const os = optsOf(n, L, g);
    if (os.length) { labelled++; for (const o of os) add(o); } else add(classOf(n, L, g));
  }
  return { m, labelled };
}
function renderLegend() {
  const L = colorL();
  if (!G || !L) { $("legend").innerHTML = ""; return; }
  const { m: c, labelled } = counts(L, gold), shown = shownOf(L);
  const opts = optNames(L);
  const row = (o) => {
    const i = shown.indexOf(o), col = L.type === "noul" ? (o === "true" ? PAL.s[0] : PAL.other) : i >= 0 ? PAL.s[i] : PAL.other;
    const box = L.type === "noul" ? "<span></span>" : `<input type="checkbox" data-pick="${esc(o)}" ${i >= 0 ? "checked" : ""} ${i < 0 && shown.length >= MAX_SHOWN ? `disabled title="Three colors at most, so they stay tellable apart: untick one first"` : 'title="Color this option on the map"'}>`;
    return `<div class="leg${filter && filter.a === o && filter.b === undefined ? " on" : ""}" data-f="${esc(o)}" title="${esc(L.criteria[o])}. Click to pick these posts out.">${box}<span class="sw" style="background:${col}"></span><span>${esc(optText(L, o))}</span><span class="n">${fmtN(c.get(o) ?? 0)}</span><span class="p">${labelled ? pct((c.get(o) ?? 0) / labelled) : ""}</span></div>`;
  };
  const pend = c.get("pending") ?? 0, none = c.get("none") ?? 0, hid = c.get("hidden") ?? 0;
  $("legend").innerHTML = opts.map(row).join("") +
    `<div class="leg" style="cursor:default"><span></span><span class="sw" style="background:${PAL.pending}"></span><span>${L.spike ? "not scored yet" : "not trained yet"}${none ? `, or no text (${fmtN(none)})` : ""}</span><span class="n">${fmtN(pend + none)}</span><span></span></div>` +
    (hid ? `<div class="leg" style="cursor:default"><span></span><span class="sw hollow"></span><span>hidden account</span><span class="n">${fmtN(hid)}</span><span></span></div>` : "") +
    `<p class="leg-note">A ring marks a post you answered; its color is your answer. Percentages are of the labelled posts${cut < Infinity ? " shown up to the time picked below the map" : ""}.${isMulti(L) ? " A post can have more than one option, so they add up to more than 100%; a dot with two colored options is split between them." : ""}${L.type === "choice" && opts.length > MAX_SHOWN ? " Tick up to three options to color." : ""}</p>`;
}
$("legend").addEventListener("click", (e) => {
  const L = colorL(); if (!L) return;
  const pick = e.target.closest("[data-pick]");
  if (pick) {
    const o = pick.dataset.pick, cur = shownOf(L).filter((x) => x !== o);
    if (pick.checked) cur.push(o);
    setSetting("mapShown", { ...(settings.mapShown ?? {}), [L.id]: cur.slice(0, MAX_SHOWN) });
    wantPanels(); dirty();
    return;
  }
  const f = e.target.closest("[data-f]");
  if (f) { filter = filter && filter.a === f.dataset.f && filter.b === undefined ? null : { a: f.dataset.f }; wantPanels(); dirty(); }
});
function renderBreakdown() {
  const L = colorL(), B = breakL();
  if (!G || !L || !B) { $("breakdown").innerHTML = B ? "" : `<p class="small muted">Pick a second label to count the posts of each of its options by the color label: a table of the map.</p>`; return; }
  const aOpts = optNames(L), bOpts = optNames(B), m = new Map(), tot = new Map(), add = (M, k) => M.set(k, (M.get(k) ?? 0) + 1);
  const flip = aOpts.length > bOpts.length;
  for (const n of G.nodes) {
    if (!drawn(n)) continue;
    const as = optsOf(n, L), bs = optsOf(n, B, goldB);
    if (!as.length || !bs.length) continue;
    for (const a of as) for (const b of bs) add(m, a + "\u0000" + b);
    for (const r of flip ? as : bs) add(tot, r);   // a row's total counts each post once
  }
  const shown = shownOf(L), sw = (o) => { const i = shown.indexOf(o); return `<span class="sw" style="background:${L.type === "noul" ? (o === "true" ? PAL.s[0] : PAL.other) : i >= 0 ? PAL.s[i] : PAL.other}"></span>`; };
  // the label with more options runs down the side, so the table fits the panel
  const [R, RO, C, CO] = flip ? [L, aOpts, B, bOpts] : [B, bOpts, L, aOpts];
  const cell = (r, c) => { const [a, b] = flip ? [r, c] : [c, r]; return [a, b, m.get(a + "\u0000" + b) ?? 0]; };
  const head = (X, o) => `${X === L ? sw(o) : ""}${esc(optText(X, o))}`;
  $("breakdown").innerHTML = `<table><tr><th>${esc(R.name)}</th>${CO.map((c) => `<th title="${esc(C.criteria[c])}">${head(C, c)}</th>`).join("")}<th>all</th></tr>` +
    RO.map((r) => `<tr><td title="${esc(R.criteria[r])}">${head(R, r)}</td>${CO.map((c) => { const [a, b, v] = cell(r, c); return `<td class="c${filter?.a === a && filter?.b === b ? " on" : ""}" data-a="${esc(a)}" data-b="${esc(b)}">${fmtN(v)}</td>`; }).join("")}<td>${fmtN(tot.get(r) ?? 0)}</td></tr>`).join("") +
    `</table><p class="small muted">Posts labelled by both. Columns: ${esc(C.name)}.${isMulti(L) || isMulti(B) ? " A post with more than one option counts under each." : ""} Click a number to pick those posts out on the map.${B.spike ? "" : ` ${esc(B.name)} has no spike yet, so only your answers count.`}</p>`;
}
$("breakdown").addEventListener("click", (e) => {
  const td = e.target.closest("td.c"); if (!td) return;
  filter = filter && filter.a === td.dataset.a && filter.b === td.dataset.b ? null : { a: td.dataset.a, b: td.dataset.b };
  wantPanels(); dirty();
});
function renderScoreState() {
  const L = colorL(), B = breakL();
  if (!G || !L) { $("scoreState").textContent = ""; return; }
  const parts = [];
  for (const X of [L, B]) {
    if (!X?.spike) continue;
    const todo = G.nodes.filter((n) => answerable(n)), done = todo.filter((n) => n.res[X.id]?.v === X.ver).length;
    if (done < todo.length) parts.push(`${X.name}: scored ${fmtN(done)} of ${fmtN(todo.length)}`);
  }
  $("scoreState").textContent = ML.err ? "" : parts.join(" · ");
}
function renderTally() {
  const N = G.nodes.filter(drawn);
  $("tally").textContent = `${cut < Infinity ? "Up to the time picked: " : ""}${plural(N.length, "post")} · ${plural(new Set(N.map((n) => n.did)).size, "person", "people")}${matches ? ` · ${fmtN(N.filter((n) => matches.has(n.i)).length)} match the search` : ""}${filter ? ` · ${fmtN(N.filter(passes).length)} picked out` : ""}`;
}
function renderConvs() {
  const N = G.nodes;
  $("convs").innerHTML = G.convs.slice(0, 60).map((c) => {
    const h = N[c.hub], hid = hidden(h);
    return `<div class="conv" data-hub="${c.hub}" title="${fmtN(c.n)} posts by ${fmtN(c.people)} people"><div class="h"><b>${hid ? "hidden account" : "@" + esc(h.handle)}</b><span>${c.hub === 0 ? "original" : when(h)}</span><span>${fmtN(c.n)} posts</span></div><div class="x">${hid ? "" : esc(h.state)}</div></div>`;
  }).join("") + (G.convs.length > 60 ? `<p class="small muted">And ${fmtN(G.convs.length - 60)} smaller ones.</p>` : "");
}
$("convs").addEventListener("click", (e) => { const d = e.target.closest(".conv"); if (!d) return; const c = G.byHub.get(+d.dataset.hub); select(c.hub, false); zoomConv(c); });

let panelT = 0;
function wantPanels() {
  if (panelT) return;
  panelT = setTimeout(() => { panelT = 0; if (!G) return; renderLegend(); renderBreakdown(); renderScoreState(); renderTally(); drawTimeline(); }, 120);
}

// ---------- search ----------
$("search").addEventListener("input", () => {
  const q = $("search").value.trim().toLowerCase().replace(/^@/, "");
  matches = q && G ? new Set(G.nodes.filter((n) => !hidden(n) && (n.handle.toLowerCase().includes(q) || n.name.toLowerCase().includes(q) || n.state.toLowerCase().includes(q))).map((n) => n.i)) : null;
  $("searchN").textContent = matches ? `${fmtN(matches.size)} found` : "";
  wantPanels(); dirty();
});
$("search").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && matches?.size) { const first = [...matches].find((i) => drawn(G.nodes[i])); if (first !== undefined) select(first); }
  if (e.key === "Escape") { $("search").value = ""; $("search").dispatchEvent(new Event("input")); $("search").blur(); }
});

// ---------- scoring: the color label first, then the breakdown label ----------
let scoring = false, scoreAgain = false;
async function wantScore() {
  if (scoring) { scoreAgain = true; return; }
  if (!G || ML.err || ![colorL(), breakL()].some((L) => L?.spike)) { renderScoreState(); return; }
  scoring = true;
  try {
    await loadModel();
    do {
      scoreAgain = false;
      for (;;) {
        let worked = false;
        for (const L of [colorL(), breakL()]) {
          if (!L?.spike) continue;
          const todo = pickTodo(L, 48);
          if (!todo.length) continue;
          await scoreRecs(L, todo);
          worked = true;
          dirty(); wantPanels();
          if (todo.includes(G.nodes[sel])) renderCard();
          break;   // back to the color label first
        }
        if (!worked) break;
        await new Promise((r) => setTimeout(r, 0));
      }
    } while (scoreAgain);
  } catch (e) { if (!ML.err) showErr(e); }
  scoring = false;
  renderScoreState();
}
// the selected post and its conversation first, then posts on screen, then the rest in time order
function pickTodo(L, k) {
  const need = (n) => answerable(n) && n.res[L.id]?.v !== L.ver;
  const out = [];
  const add = (n) => { if (out.length < k && need(n) && !out.includes(n)) out.push(n); };
  if (sel >= 0) { add(G.nodes[sel]); for (const i of selConv.members) add(G.nodes[i]); }
  if (out.length < k) for (const n of G.nodes) { const [x, y] = toScreen(n.x, n.y); if (x > 0 && x < W && y > 0 && y < H && drawn(n)) add(n); if (out.length >= k) break; }
  if (out.length < k) for (const n of G.nodes) { add(n); if (out.length >= k) break; }
  return out;
}

// ---------- the timeline ----------
const tl = $("tl"), tctx = tl.getContext("2d");
let bins = null, binH = 1, playing = 0;
function setupTimeline() {
  const steps = [1, 2, 3, 6, 12, 24, 48, 168];
  binH = steps.find((h) => G.hEnd / h <= 240) ?? 168;
  bins = Math.ceil(G.hEnd / binH) + 1;
  drawTimeline();
}
function drawTimeline() {
  if (!G || !bins) return;
  const r = tl.getBoundingClientRect(), dpr = devicePixelRatio || 1;
  tl.width = Math.round(r.width * dpr); tl.height = Math.round(r.height * dpr);
  tctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const w = r.width, h = r.height, base = h - 14;
  tctx.clearRect(0, 0, w, h);
  const L = colorL(), shown = shownOf(L);
  // stack: the colored options, then the other options, then everything not labelled
  const layers = [...shown.map((o, i) => [o, PAL.s[i]]), ["other", PAL.other], ["rest", null]];   // not labelled: an outline
  const M = Array.from({ length: bins }, () => new Array(layers.length).fill(0));
  for (const n of G.nodes) {
    const b = Math.min(bins - 1, Math.floor((n.t - G.t0) / HOUR / binH));
    if (b < 0) continue;
    const cls = classOf(n, L);
    let li = shown.indexOf(cls);
    if (li < 0) li = ["pending", "none", "hidden"].includes(cls) || !L ? layers.length - 1 : layers.length - 2;
    M[b][li]++;
  }
  const max = Math.max(1, ...M.map((a) => a.reduce((s, x) => s + x, 0)));
  const bw = w / bins;
  for (let b = 0; b < bins; b++) {
    let y = base;
    const after = b * binH > cut;
    tctx.globalAlpha = after ? 0.25 : 1;
    for (let li = 0; li < layers.length; li++) {
      const v = M[b][li]; if (!v) continue;
      const hh = (v / max) * (base - 4);
      const x = b * bw + 0.5, ww = Math.max(1, bw - 1), hgt = Math.max(0.5, hh - (hh > 2 ? 1 : 0));
      if (layers[li][1]) { tctx.fillStyle = layers[li][1]; tctx.fillRect(x, y - hh, ww, hgt); }
      else { tctx.strokeStyle = PAL.hollow; tctx.lineWidth = 1; if (ww > 2 && hgt > 2) tctx.strokeRect(x + 0.5, y - hh + 0.5, ww - 1, hgt - 1); else { tctx.fillStyle = PAL.hollow; tctx.fillRect(x, y - hh, ww, hgt); } }
      y -= hh;
    }
  }
  tctx.globalAlpha = 1;
  // axis: ticks at whole days
  tctx.fillStyle = PAL.muted; tctx.font = "10px system-ui, sans-serif";
  const dayEvery = Math.max(1, Math.ceil((G.hEnd / 24) / 12));
  for (let d = 0; d * 24 <= G.hEnd; d += dayEvery) { const x = (d * 24 / binH) * bw; tctx.fillRect(x, base, 1, 3); tctx.fillText(d ? `day ${d}` : "start", Math.min(x + 2, w - 34), h - 2); }
  if (cut < Infinity) { const x = Math.min(w - 1, ((cut / binH) + 1) * bw); tctx.fillStyle = PAL.ink; tctx.fillRect(x, 0, 1.5, base); }
  const ts = new Date(G.t0 + Math.min(cut, G.hEnd) * HOUR);
  $("tlRead").textContent = `${binH === 1 ? "Posts per hour" : `Posts per ${binH} hours`}. ${cut < Infinity ? `Showing up to ${(cut < 48 ? cut.toFixed(0) + " h" : (cut / 24).toFixed(1) + " days")} after the first post, ${ts.toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}. Click the end of the chart or press Esc for all.` : "Click the chart to show the map up to that time."}`;
}
function setCut(h) {
  cut = h >= G.hEnd ? Infinity : Math.max(0, h);
  if (sel >= 0 && !drawn(G.nodes[sel])) select(-1);
  dirty(); wantPanels();
}
let tlDrag = false;
const tlHour = (e) => { const r = tl.getBoundingClientRect(); return ((e.clientX - r.left) / r.width) * bins * binH; };
tl.addEventListener("pointerdown", (e) => { tlDrag = true; tl.setPointerCapture(e.pointerId); stopPlay(); setCut(tlHour(e)); });
tl.addEventListener("pointermove", (e) => { if (tlDrag) setCut(tlHour(e)); });
tl.addEventListener("pointerup", () => { tlDrag = false; });
function stopPlay() { if (playing) cancelAnimationFrame(playing); playing = 0; $("play").textContent = "Play"; }
function play() {
  if (playing) return stopPlay();
  if (cut === Infinity || cut >= G.hEnd) cut = 0;
  $("play").textContent = "Pause";
  let last = performance.now();
  const rate = Math.max(6, G.hEnd / 20);   // hours per second: the whole conversation in about 20 s
  const tick = (now) => {
    cut += rate * (now - last) / 1000; last = now;
    if (cut >= G.hEnd) { setCut(Infinity); stopPlay(); return; }
    setCut(cut);
    playing = requestAnimationFrame(tick);
  };
  playing = requestAnimationFrame(tick);
}
$("play").onclick = () => G && play();

// ---------- keys ----------
document.addEventListener("keydown", (e) => {
  if (!G || e.metaKey || e.ctrlKey || e.altKey || e.target.closest("input, textarea, select, dialog")) return;
  const L = colorL(), k = e.key;
  let used = true;
  if (k === "u") nextToAnswer();
  else if (k === "j" || k === "k") stepConv(k === "j" ? 1 : -1);
  else if ((k === "y" || k === "n") && L?.type === "noul") answerSel(k === "y" ? "true" : "false");
  else if (L?.type === "choice" && optOfKey(L, k)) answerSel(optOfKey(L, k));
  else if (k === "x") answerSel("");
  else if (k === "t") { if (L && trainable(L).ok) queueTrain(L); }
  else if (k === "[" || k === "]") { const i = labels.indexOf(L); colorId = labels[(i + (k === "]" ? 1 : -1) + labels.length) % labels.length].id; setSetting("mapColor", colorId); filter = null; hooks.labels(); }
  else if (k === "Escape") { if (filter) filter = null; else if (cut < Infinity) setCut(Infinity); else select(-1); wantPanels(); dirty(); }
  else if (k === " ") play();
  else if (k === "/") $("search").focus();
  else if (k === "f") fit();
  else used = false;
  if (used) e.preventDefault();
});

// ---------- start ----------
(async () => {
  await loadLabels();
  if (!byId(colorId)) colorId = (labels.find((L) => L.spike) ?? labels[0])?.id;
  renderLabelUI();
  $("env").textContent = navigator.gpu ? "" : "No WebGPU here: you can answer, not train";
  const q = new URLSearchParams(location.search);
  try {
    if (q.get("uri")) await open(q.get("uri"));
    else if (q.get("url")) await open(await resolveUri(q.get("url")));
    else showStart();
  } catch (e) { showErr(e); showStart(); }
  console.log("map ready", G?.nodes.length ?? 0, "posts");
})();

// test hook
globalThis.__map = { get G() { return G; }, get sel() { return sel; }, get colorId() { return colorId; }, get view() { return view; }, get cut() { return cut; },
  select, answerSel, nextToAnswer, classOf: (i) => classOf(G.nodes[i], colorL()), labels: () => labels, settings, get training() { return T.training; }, setCut, open };
