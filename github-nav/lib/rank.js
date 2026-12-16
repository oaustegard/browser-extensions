// Ranking and the navigate/show/abstain decision. Pure functions: no DOM, no chrome.*, so node can test them.

import { THRESHOLDS } from "./config.js";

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

// First path segments on github.com that are not an owner.
const RESERVED = new Set(["settings", "notifications", "explore", "trending", "marketplace", "search", "codespaces",
  "pulls", "issues", "new", "organizations", "orgs", "sponsors", "login", "logout", "features", "topics",
  "collections", "events", "stars", "dashboard", "account", "apps", "enterprises", "github-copilot", "copilot",
  "watching", "discussions", "about", "pricing", "security", "site", "readme", "users"]);

// What the current page tells us: { owner, repo, org, user }. user comes from the page (meta user-login).
export function parseContext(url, user = null) {
  const ctx = { owner: null, repo: null, org: null, user };
  let u;
  try { u = new URL(url); } catch { return ctx; }
  if (u.hostname !== "github.com") return ctx;
  const seg = u.pathname.split("/").filter(Boolean);
  if (seg[0] === "orgs" && seg[1]) { ctx.org = seg[1]; return ctx; }
  if (!seg[0] || RESERVED.has(seg[0])) return ctx;
  ctx.owner = seg[0];
  if (seg[1]) ctx.repo = seg[1];
  return ctx;
}

// Fill {owner} {repo} {user} {org}. Returns { url, missing: [...] }.
export function fillUrl(template, ctx) {
  const missing = [];
  const map = { owner: ctx.owner, repo: ctx.repo, user: ctx.user, org: ctx.org ?? ctx.owner };
  const path = template.replace(/\{(\w+)\}/g, (_, k) => {
    if (map[k]) return encodeURIComponent(map[k]);
    missing.push(k); return `{${k}}`;
  });
  return { url: path.startsWith("http") ? path : "https://github.com" + path, missing };
}

// scores: Float32Array over index texts. Returns items sorted by blend score = 0.5*card + 0.5*max(card, aliases).
export function rank(items, index, q, vecs, dim) {
  const n = items.length;
  const card = new Float32Array(n).fill(-1), best = new Float32Array(n).fill(-1);
  for (let k = 0; k < index.owner.length; k++) {
    let s = 0;
    for (let d = 0, o = k * dim; d < dim; d++) s += q[d] * vecs[o + d];
    const it = index.owner[k];
    if (index.isCard[k]) card[it] = s;
    if (s > best[it]) best[it] = s;
  }
  return items.map((item, k) => ({ item, score: 0.5 * card[k] + 0.5 * best[k] }))
    .sort((a, b) => b.score - a.score);
}

// The decision: "navigate" (confident single answer), "show" (list), or "none" (nothing relevant).
// A calibrated threshold rule, tuned on data/eval.json by tools/eval.py. The place a decision model would plug in.
export function decide(ranked, t = THRESHOLDS) {
  const [a, b] = ranked;
  if (!a || a.score < t.none) return { action: "none", confidence: 0 };
  const margin = b ? a.score - b.score : 1;
  const confident = a.score >= t.navigate && margin >= t.margin;
  return { action: confident ? "navigate" : "show", margin, top: a.score };
}
