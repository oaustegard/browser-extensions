// Service worker: keeps the offscreen document (which holds the model) alive, routes searches to it, opens
// results, injects content.js into the Jira/Confluence/Bitbucket instances set in Settings, and wires the
// hotkey and the address-bar keyword.

import { parseContext, fillUrl, target, appOf } from "./lib/rank.js";
import { APPS } from "./lib/config.js";

let creating = null;
async function ensureOffscreen() {
  if (await chrome.offscreen.hasDocument()) return;
  creating ??= chrome.offscreen.createDocument({
    url: "offscreen.html", reasons: ["WORKERS"],
    justification: "Runs the embedding model on WebGPU, which service workers cannot use.",
  }).finally(() => { creating = null; });
  await creating;
}

async function ask(type, payload = {}) {
  await ensureOffscreen();
  for (let i = 0; i < 20; i++) {
    const r = await chrome.runtime.sendMessage({ target: "offscreen", type, ...payload }).catch(() => undefined);
    if (r) { if (!r.ok) throw new Error(r.error); return r.r; }
    await new Promise((res) => setTimeout(res, 100));   // document still starting
  }
  throw new Error("offscreen document did not answer");
}

const bases = async () => (await chrome.storage.sync.get({ bases: {} })).bases;

async function activeTab() {
  const [t] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return t;
}

// Context from the tab's URL and its <meta name="ajs-*"> tags. The embedded palette passes both; the popup
// and the omnibox ask the active tab's content script for the tags.
async function context(tabUrl, meta) {
  const b = await bases();
  if (!tabUrl) {
    const t = await activeTab();
    tabUrl = t?.url ?? "";
    if (!meta && t && appOf(tabUrl, b)) meta = await chrome.tabs.sendMessage(t.id, { type: "meta" }).catch(() => ({}));
  }
  return parseContext(tabUrl, b, meta ?? {});
}

async function open(url, where) {
  const t = await activeTab();
  if (where === "new" || !t) await chrome.tabs.create({ url, index: t ? t.index + 1 : undefined });
  else await chrome.tabs.update(t.id, { url });
}

// content.js runs only on the configured instances, and only once the user has granted access to them.
async function registerContentScripts() {
  const b = await bases();
  const origins = [...new Set(APPS.map((a) => b[a]).filter(Boolean).map((u) => new URL(u).origin + "/*"))];
  const granted = [];
  for (const o of origins) if (await chrome.permissions.contains({ origins: [o] })) granted.push(o);
  const existing = await chrome.scripting.getRegisteredContentScripts({ ids: ["atl"] });
  if (existing.length) await chrome.scripting.unregisterContentScripts({ ids: ["atl"] });
  if (granted.length) {
    await chrome.scripting.registerContentScripts([{ id: "atl", matches: granted, js: ["content.js"], runAt: "document_idle", persistAcrossSessions: true }]);
  }
  return granted;
}

const handlers = {
  status: () => ask("status"),
  search: async (m) => {
    const ctx = await context(m.tabUrl, m.meta);
    return { ...(await ask("search", { query: m.query, k: m.k, app: ctx.app })), ctx };
  },
  context: (m) => context(m.tabUrl, m.meta),
  open: async (m) => { await open(m.url, m.where); return true; },
  register: () => registerContentScripts(),
};

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (msg.target === "offscreen" || msg.type === "status" && msg.status) return;   // not for us
  const h = handlers[msg.type];
  if (!h) return;
  h(msg, sender).then(reply, (e) => reply({ error: String(e.message ?? e) }));
  return true;
});

chrome.commands.onCommand.addListener(async (cmd) => {
  if (cmd !== "toggle-palette") return;
  const t = await activeTab();
  if (t && appOf(t.url ?? "", await bases()) && await chrome.tabs.sendMessage(t.id, { type: "toggle" }).catch(() => false)) return;
  chrome.action.openPopup().catch(() => {});
});

// Address bar: "at" + space + query.
chrome.omnibox.setDefaultSuggestion({ description: "Atlassian Nav: find a Jira, Confluence or Bitbucket page" });
chrome.omnibox.onInputChanged.addListener(async (text, suggest) => {
  if (text.trim().length < 3) return;
  try {
    const { results, nodes, ctx } = await handlers.search({ query: text, k: 6 });
    const esc = (s) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
    suggest(results.flatMap((r) => {
      const it = nodes[r.id], t = target(it, nodes);
      const f = t && fillUrl(t, ctx);
      if (!f || f.missing.length) return [];
      return [{ content: f.url, description: `<match>${esc(it.title)}</match> <dim>${esc((it.path ?? ["Workflow"]).join(" › "))}</dim>` }];
    }));
  } catch { /* model still loading */ }
});
chrome.omnibox.onInputEntered.addListener(async (text, disposition) => {
  let url = text;
  if (!/^https?:\/\//.test(text)) {
    const { results, nodes, ctx } = await handlers.search({ query: text, k: 8 });
    const f = results.map((r) => target(nodes[r.id], nodes)).filter(Boolean).map((t) => fillUrl(t, ctx)).find((f) => !f.missing.length);
    if (!f) return;
    url = f.url;
  }
  open(url, disposition === "currentTab" ? "current" : "new");
});

chrome.runtime.onInstalled.addListener(() => { ensureOffscreen(); registerContentScripts(); });
chrome.runtime.onStartup.addListener(() => { ensureOffscreen(); registerContentScripts(); });
chrome.permissions.onAdded.addListener(() => registerContentScripts());
chrome.permissions.onRemoved.addListener(() => registerContentScripts());
