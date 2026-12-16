// Service worker: keeps the offscreen document (which holds the model) alive, routes searches to it,
// opens results, and wires the hotkey and the address-bar keyword.

import { parseContext, fillUrl } from "./lib/rank.js";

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

async function activeTab() {
  const [t] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return t;
}

async function context(tabUrl) {
  const { user = null } = await chrome.storage.session.get("user");
  return parseContext(tabUrl ?? (await activeTab())?.url ?? "", user);
}

async function open(url, where) {
  const t = await activeTab();
  if (where === "new" || !t) await chrome.tabs.create({ url, index: t ? t.index + 1 : undefined });
  else await chrome.tabs.update(t.id, { url });
}

const handlers = {
  status: () => ask("status"),
  search: async (m) => ({ ...(await ask("search", { query: m.query, k: m.k })), ctx: await context(m.tabUrl) }),
  context: (m) => context(m.tabUrl),
  open: async (m) => { await open(m.url, m.where); return true; },
  user: async (m) => { if (m.user) await chrome.storage.session.set({ user: m.user }); return true; },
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
  const onGitHub = t?.url?.startsWith("https://github.com/");
  if (onGitHub && await chrome.tabs.sendMessage(t.id, { type: "toggle" }).catch(() => false)) return;
  chrome.action.openPopup().catch(() => {});
});

// Address bar: "gh" + space + query.
chrome.omnibox.setDefaultSuggestion({ description: "GitHub Nav: find a GitHub page" });
chrome.omnibox.onInputChanged.addListener(async (text, suggest) => {
  if (text.trim().length < 3) return;
  try {
    const { results, nodes, ctx } = await handlers.search({ query: text, k: 6 });
    const esc = (s) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
    suggest(results.map((r) => {
      const it = nodes[r.id];
      const target = it.url ?? nodes[it.steps?.at(-1)?.node]?.url ?? "/";
      const { url } = fillUrl(target, ctx);
      return { content: url, description: `<match>${esc(it.title)}</match> <dim>${esc((it.path ?? ["Workflow"]).join(" › "))}</dim>` };
    }));
  } catch { /* model still loading */ }
});
chrome.omnibox.onInputEntered.addListener(async (text, disposition) => {
  let url = text;
  if (!/^https:\/\/github\.com\//.test(text)) {
    const { results, nodes, ctx } = await handlers.search({ query: text, k: 1 });
    const it = nodes[results[0].id];
    url = fillUrl(it.url ?? nodes[it.steps.at(-1).node].url, ctx).url;
  }
  if (disposition === "currentTab") open(url, "current"); else open(url, "new");
});

chrome.runtime.onInstalled.addListener(() => ensureOffscreen());
chrome.runtime.onStartup.addListener(() => ensureOffscreen());
