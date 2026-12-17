// Ranking, the navigate/show/abstain decision, and reading the current page's context.
// Pure functions: no DOM, no chrome.*, so node can test them (tools/test.mjs).

import { THRESHOLDS, APP_BOOST, APPS } from "./config.js";

// Must match card() in tools/eval.py.
export function cardText(item) {
  const path = (item.path ?? []).join(" > ");
  return [item.title, path, item.desc ?? ""].filter(Boolean).join(". ");
}

// The texts embedded for each item: its card, then each alias. owner[k] = index of the item text k belongs to.
export function indexTexts(items) {
  const texts = [], owner = [], isCard = [];
  items.forEach((it, k) => {
    texts.push(cardText(it)); owner.push(k); isCard.push(true);
    for (const a of it.aliases ?? []) { texts.push(a); owner.push(k); isCard.push(false); }
  });
  return { texts, owner, isCard };
}

// "https://tools.corp/jira/" -> "https://tools.corp/jira". Returns null for anything that is not an http(s) URL.
export function normalizeBase(s) {
  if (!s?.trim()) return null;
  try {
    const u = new URL(s.trim());
    if (!/^https?:$/.test(u.protocol)) return null;
    return (u.origin + u.pathname).replace(/\/+$/, "");
  } catch { return null; }
}

// Which configured app a URL belongs to: the longest base that prefixes it (Jira and Confluence often share
// a host and differ by context path).
export function appOf(url, bases = {}) {
  let best = null, len = -1;
  for (const app of APPS) {
    const b = bases[app];
    if (!b) continue;
    if ((url === b || url.startsWith(b + "/") || url.startsWith(b + "?") || url.startsWith(b + "#")) && b.length > len) {
      best = app; len = b.length;
    }
  }
  return best;
}

// What the current page tells us. meta: the page's <meta name="ajs-*"> tags, name without "ajs-" -> content,
// as content.js reads them. Returns { app, bases, project, board, space, pageId, bbproject, repo, user }.
export function parseContext(url, bases = {}, meta = {}) {
  const ctx = { app: null, bases, project: null, board: null, space: null, pageId: null, bbproject: null, repo: null, user: null };
  let u;
  try { u = new URL(url); } catch { return ctx; }
  const app = appOf(u.origin + u.pathname, bases);
  if (!app) return ctx;
  ctx.app = app;
  const rel = (u.origin + u.pathname).slice(bases[app].length);
  const seg = rel.split("/").filter(Boolean).map(decodeURIComponent);
  const q = u.searchParams;
  ctx.user = meta["remote-user"] || null;
  if (app === "jira") {
    // /browse/KEY-123, /browse/KEY, /projects/KEY/..., /plugins/servlet/project-config/KEY/...
    const key = seg[0] === "browse" && seg[1] ? seg[1].replace(/-\d+$/, "")
      : seg[0] === "projects" && seg[1] ? seg[1]
      : seg[0] === "plugins" && seg[2] === "project-config" && seg[3] ? seg[3]
      : q.get("projectKey") || meta["project-key"] || null;
    if (key && /^[A-Z][A-Z0-9_]+$/.test(key)) ctx.project = key;
    ctx.board = q.get("rapidView") || null;
  } else if (app === "confluence") {
    // /display/KEY/Title, /spaces/viewspace.action?key=KEY, ?spaceKey=KEY, meta ajs-space-key / ajs-page-id
    ctx.space = meta["space-key"] || (seg[0] === "display" && seg[1]) || q.get("spaceKey") || q.get("key") || null;
    ctx.pageId = meta["page-id"] || q.get("pageId") || null;
    if (ctx.pageId === "0") ctx.pageId = null;
  } else if (app === "bitbucket") {
    // /projects/PROJ/repos/slug/...; personal repos are /users/name/repos/slug, whose project key is ~NAME.
    if (seg[0] === "projects" && seg[1]) ctx.bbproject = seg[1];
    else if (seg[0] === "users" && seg[1]) ctx.bbproject = "~" + seg[1].toUpperCase();
    if (seg[2] === "repos" && seg[3]) ctx.repo = seg[3];
  }
  return ctx;
}

// Fill {project} {board} {space} {pageId} {bbproject} {repo} {user} in a node's url, relative to the base of
// the node's app. Returns { url, missing: [...] }; missing may include "base" (the app's URL is not set).
export function fillUrl(item, ctx) {
  const missing = [];
  const base = ctx.bases?.[item.app];
  if (!base) missing.push("base");
  const path = item.url.replace(/\{(\w+)\}/g, (_, k) => {
    if (ctx[k]) return encodeURIComponent(ctx[k]);
    missing.push(k); return `{${k}}`;
  });
  return { url: (base ?? "") + path, missing };
}

// The url-bearing node a result opens: the item itself, or for a workflow its last step's node.
export function target(item, byId) {
  return item.url ? item : byId[item.steps?.at(-1)?.node] ?? null;
}

// Items sorted by blend score = 0.5*card + 0.5*max(card, aliases), plus APP_BOOST for the current app.
export function rank(items, index, q, vecs, dim, app = null) {
  const n = items.length;
  const card = new Float32Array(n).fill(-1), best = new Float32Array(n).fill(-1);
  for (let k = 0; k < index.owner.length; k++) {
    let s = 0;
    for (let d = 0, o = k * dim; d < dim; d++) s += q[d] * vecs[o + d];
    const it = index.owner[k];
    if (index.isCard[k]) card[it] = s;
    if (s > best[it]) best[it] = s;
  }
  return items.map((item, k) => ({ item, score: 0.5 * card[k] + 0.5 * best[k] + (app && item.app === app ? APP_BOOST : 0) }))
    .sort((a, b) => b.score - a.score);
}

// The decision: "navigate" (confident single answer), "show" (list), or "none" (nothing relevant).
export function decide(ranked, t = THRESHOLDS) {
  const [a, b] = ranked;
  if (!a || a.score < t.none) return { action: "none", confidence: 0 };
  const margin = b ? a.score - b.score : 1;
  const confident = a.score >= t.navigate && margin >= t.margin;
  return { action: confident ? "navigate" : "show", margin, top: a.score };
}
