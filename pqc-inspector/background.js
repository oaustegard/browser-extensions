/* global chrome, importScripts, PQPolicy */
// PQC Inspector service worker.
//
// Watching: webRequest records which origins each tab's page uses. That needs no debugger.
// Checking: Chrome's extension APIs do not report a connection's key-exchange group, so a
//   check attaches chrome.debugger to this service worker itself, sends a HEAD request without
//   cookies to each origin, and reads securityDetails from Network.responseReceived. The
//   debugger is attached only while checks run, so Chrome's "started debugging this browser"
//   bar appears only then.
// Blocking: declarativeNetRequest rules built from the block list, the sites set to block
//   non-PQC requests, and the allowed sites. They need no debugger.
importScripts("lib/policy.js");
const { classify, siteKey, originKey, isLocal } = PQPolicy;

const BLOCKED_PAGE = chrome.runtime.getURL("blocked.html");
const SELF_URL = chrome.runtime.getURL("background.js");
const SETTINGS = { mode: "kex", inspectOnOpen: true, autoInspect: false, autoBlock: false, exemptLocal: true };
const LISTS = { blocked: {}, allowed: {}, strictSites: {}, verdicts: {} };
const VERDICT_TTL_MS = 7 * 24 * 3600 * 1000;
const PROBE_TIMEOUT_MS = 8000;
const PROBE_CONCURRENCY = 6;
const DETACH_AFTER_MS = 1000;
const LOG_MAX = 300;
const SUBRESOURCE_TYPES = ["sub_frame", "stylesheet", "script", "image", "font", "object", "xmlhttprequest", "ping",
  "csp_report", "media", "websocket", "webtransport", "webbundle", "other"];

let state = { ...SETTINGS, ...structuredClone(LISTS) };
const tabs = new Map(); // tabId -> { url, site, origins: { [origin]: { count, types: [], blocked } } }
const log = [];

const ready = (async () => {
  state = { ...state, ...(await chrome.storage.local.get({ ...SETTINGS, ...LISTS })) };
  const { tabs: savedTabs = {}, log: savedLog = [] } = await chrome.storage.session.get(["tabs", "log"]);
  for (const [id, t] of Object.entries(savedTabs)) tabs.set(Number(id), t);
  log.push(...savedLog);
})();

// Settings changed elsewhere (another popup, or chrome.storage directly) take effect at once.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  for (const [k, { newValue }] of Object.entries(changes)) {
    state[k] = newValue ?? (k in SETTINGS ? SETTINGS[k] : structuredClone(LISTS[k]));
  }
  if (["blocked", "allowed", "strictSites", "mode", "exemptLocal"].some((k) => k in changes)) syncRules();
});

// ---------- persistence and log ----------

let saveTimer = null;
function saveSession() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    chrome.storage.session.set({ tabs: Object.fromEntries(tabs), log: log.slice(-LOG_MAX) }).catch(() => {});
  }, 500);
}

function note(entry) {
  log.push({ t: new Date().toISOString(), ...entry });
  if (log.length > LOG_MAX) log.splice(0, log.length - LOG_MAX);
  saveSession();
}

async function save(patch) {
  Object.assign(state, patch);
  await chrome.storage.local.set(patch);
}

// ---------- watching what each tab loads ----------

function recordRequest(d, blocked) {
  if (d.tabId < 0) return;
  const origin = originKey(d.url);
  if (!origin) return;
  if (d.type === "main_frame" && !blocked) {
    tabs.set(d.tabId, { url: d.url, site: siteKey(d.url), origins: {} });
  }
  const t = tabs.get(d.tabId);
  if (!t) return;
  const o = (t.origins[origin] ||= { count: 0, types: [], blocked: 0 });
  if (blocked) o.blocked++;
  else {
    o.count++;
    if (!o.types.includes(d.type)) o.types.push(d.type);
  }
  if (origin.startsWith("http:") && !state.verdicts[origin]) rememberVerdict(origin, null);
  associate(new URL(d.url).hostname, t.site);
  saveSession();
  if (d.type === "main_frame") updateBadge(d.tabId);
  if (state.autoInspect && !blocked) queueAutoInspect(origin, t.site);
}

const MAX_SITES_PER_SERVER = 50;
let associateTimer = null;
// Notes that a blocked server was used, or would have been, by a page of `site`, so the popup can
// list the blocked servers that matter on the site in front of the user.
function associate(host, site) {
  const entry = state.blocked[host];
  if (!entry || !site || (entry.sites && entry.sites[site])) return;
  const sites = { ...(entry.sites || {}), [site]: true };
  const names = Object.keys(sites);
  if (names.length > MAX_SITES_PER_SERVER) delete sites[names[0]];
  state.blocked = { ...state.blocked, [host]: { ...entry, sites } };
  clearTimeout(associateTimer);
  associateTimer = setTimeout(() => chrome.storage.local.set({ blocked: state.blocked }).catch(() => {}), 1000);
}

chrome.webRequest.onBeforeRequest.addListener((d) => { ready.then(() => recordRequest(d, false)); }, { urls: ["<all_urls>"] });
chrome.webRequest.onErrorOccurred.addListener((d) => {
  if (d.error === "net::ERR_BLOCKED_BY_CLIENT") ready.then(() => recordRequest(d, true));
}, { urls: ["<all_urls>"] });
chrome.tabs.onRemoved.addListener((id) => { tabs.delete(id); saveSession(); });

function verdictFor(origin) {
  const e = state.verdicts[origin];
  return e ? classify(e.tls, state.mode) : null;
}

function updateBadge(tabId) {
  const t = tabs.get(tabId);
  const v = t ? verdictFor(originKey(t.url)) : null;
  const text = !t || !t.site ? "" : !v ? "" : v.pq ? "PQC" : "no";
  chrome.action.setBadgeText({ tabId, text }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ tabId, color: v && v.pq ? "#2e7d32" : "#c62828" }).catch(() => {});
}

function updateAllBadges() {
  for (const id of tabs.keys()) updateBadge(id);
}

// ---------- checking: probes from this service worker ----------

let probeTarget = null;
let probeUsers = 0;
let detachTimer = null;
const probeWaiters = new Map(); // probe URL -> { resolve, requestId }

async function acquireDebugger() {
  probeUsers++;
  clearTimeout(detachTimer);
  if (probeTarget) return;
  const me = (await chrome.debugger.getTargets()).find((t) => t.url === SELF_URL);
  if (!me) throw new Error("service worker target not found");
  const target = { targetId: me.id };
  try {
    await chrome.debugger.attach(target, "1.3");
  } catch (e) {
    if (!/already attached/i.test(e.message)) throw e;
  }
  await chrome.debugger.sendCommand(target, "Network.enable", {});
  probeTarget = target;
}

function releaseDebugger() {
  probeUsers = Math.max(0, probeUsers - 1);
  if (probeUsers) return;
  clearTimeout(detachTimer);
  detachTimer = setTimeout(async () => {
    if (probeUsers || !probeTarget) return;
    const target = probeTarget;
    probeTarget = null;
    await chrome.debugger.detach(target).catch(() => {});
  }, DETACH_AFTER_MS);
}

chrome.debugger.onEvent.addListener((src, method, p) => {
  if (!probeTarget || src.targetId !== probeTarget.targetId) return;
  if (method === "Network.requestWillBeSent") {
    const w = probeWaiters.get(p.request.url);
    if (w) w.requestId = p.requestId;
    if (p.redirectResponse) probeWaiters.get(p.redirectResponse.url)?.resolve(p.redirectResponse);
  } else if (method === "Network.responseReceived") {
    probeWaiters.get(p.response.url)?.resolve(p.response);
  } else if (method === "Network.loadingFailed") {
    for (const w of probeWaiters.values()) if (w.requestId === p.requestId) w.resolve(null);
  }
});
chrome.debugger.onDetach.addListener((src) => {
  if (probeTarget && src.targetId === probeTarget.targetId) probeTarget = null;
});

function slimTls(sd) {
  return {
    protocol: sd.protocol, keyExchange: sd.keyExchange, keyExchangeGroup: sd.keyExchangeGroup,
    serverSignatureAlgorithm: sd.serverSignatureAlgorithm, cipher: sd.cipher, subjectName: sd.subjectName, issuer: sd.issuer,
  };
}

function rememberVerdict(origin, tls) {
  state.verdicts = { ...state.verdicts, [origin]: { tls, at: Date.now() } };
  chrome.storage.local.set({ verdicts: state.verdicts }).catch(() => {});
}

async function probeOne(origin) {
  const url = `${origin}/?pqc-inspector-probe=${Math.random().toString(36).slice(2)}`;
  const response = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), PROBE_TIMEOUT_MS);
    probeWaiters.set(url, { resolve: (r) => { clearTimeout(timer); resolve(r); }, requestId: null });
    fetch(url, { method: "HEAD", credentials: "omit", cache: "no-store", redirect: "manual" }).catch(() => {});
  });
  probeWaiters.delete(url);
  if (!response || !response.securityDetails) {
    note({ kind: "probe-failed", origin });
    return false;
  }
  rememberVerdict(origin, slimTls(response.securityDetails));
  note({ kind: "probe", origin, group: response.securityDetails.keyExchangeGroup });
  return true;
}

let inspecting = 0;
// Checks the origins whose verdicts are missing or stale (all of them when force is set).
// sitesOf maps an origin to the sites whose pages used it, for automatic blocking.
async function inspect(origins, force = false, sitesOf = {}) {
  await ready;
  const now = Date.now();
  const todo = [...new Set(origins)].filter((o) => {
    if (o.startsWith("http:")) {
      if (!state.verdicts[o]) rememberVerdict(o, null);
      return false;
    }
    const e = state.verdicts[o];
    return force || !e || now - e.at > VERDICT_TTL_MS;
  });
  if (todo.length) {
    inspecting++;
    try {
      await acquireDebugger();
      try {
        const queue = [...todo];
        await Promise.all(Array.from({ length: Math.min(PROBE_CONCURRENCY, queue.length) }, async () => {
          while (queue.length) await probeOne(queue.shift());
        }));
      } finally {
        releaseDebugger();
      }
    } catch (e) {
      note({ kind: "error", where: "inspect", message: e.message });
    } finally {
      inspecting--;
    }
  }
  if (state.autoBlock) await autoBlock(origins, sitesOf);
  await syncRules();
  updateAllBadges();
}

async function autoBlock(origins, sitesOf) {
  const blocked = { ...state.blocked };
  let changed = false;
  for (const o of origins) {
    const host = new URL(o).hostname;
    const v = verdictFor(o);
    if (!v || v.pq || blocked[host] || state.allowed[host] || (state.exemptLocal && isLocal(host))) continue;
    const sites = Object.fromEntries([...(sitesOf[o] || [])].map((site) => [site, true]));
    blocked[host] = { since: new Date().toISOString(), reason: v.reason, auto: true, sites };
    note({ kind: "auto-block", host, reason: v.reason });
    changed = true;
  }
  if (changed) await save({ blocked });
}

let autoQueue = new Map(); // origin -> Set of sites
let autoTimer = null;
function queueAutoInspect(origin, site) {
  const e = state.verdicts[origin];
  if (e && Date.now() - e.at < VERDICT_TTL_MS) return;
  if (!autoQueue.has(origin)) autoQueue.set(origin, new Set());
  if (site) autoQueue.get(origin).add(site);
  clearTimeout(autoTimer);
  autoTimer = setTimeout(() => {
    const batch = autoQueue;
    autoQueue = new Map();
    inspect([...batch.keys()], false, Object.fromEntries(batch));
  }, 2000);
}

// ---------- blocking: declarativeNetRequest rules ----------

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const hostPattern = (h) => `^https?://${esc(h)}(:[0-9]+)?/`;

function buildRules() {
  const rules = [];
  let id = 1;
  const allowed = state.allowed;
  for (const [host] of Object.entries(state.blocked)) {
    if (allowed[host]) continue;
    rules.push({
      id: id++, priority: 1,
      action: { type: "redirect", redirect: { regexSubstitution: `${BLOCKED_PAGE}?url=\\0` } },
      condition: { regexFilter: `${hostPattern(host)}.*`, resourceTypes: ["main_frame"] },
    });
    rules.push({
      id: id++, priority: 1, action: { type: "block" },
      condition: { regexFilter: hostPattern(host), resourceTypes: SUBRESOURCE_TYPES },
    });
  }
  const nonPq = Object.keys(state.verdicts).filter((o) => {
    const host = new URL(o).hostname;
    const v = verdictFor(o);
    return v && !v.pq && !allowed[host] && !(state.exemptLocal && isLocal(host));
  });
  for (const site of Object.keys(state.strictSites)) {
    if (allowed[site] || !nonPq.length) continue;
    // RE2 patterns are size-limited, so long origin lists are split over several rules.
    for (let i = 0; i < nonPq.length; ) {
      const chunk = [];
      let len = 0;
      while (i < nonPq.length && len + nonPq[i].length < 900) {
        len += nonPq[i].length + 1;
        chunk.push(esc(nonPq[i++]));
      }
      if (!chunk.length) chunk.push(esc(nonPq[i++]));
      rules.push({
        id: id++, priority: 1, action: { type: "block" },
        condition: { regexFilter: `^(${chunk.join("|")})/`, initiatorDomains: [site], resourceTypes: SUBRESOURCE_TYPES },
      });
    }
  }
  for (const host of Object.keys(allowed)) {
    rules.push({
      id: id++, priority: 2, action: { type: "allowAllRequests" },
      condition: { regexFilter: hostPattern(host), resourceTypes: ["main_frame", "sub_frame"] },
    });
  }
  return rules;
}

let syncing = Promise.resolve();
function syncRules() {
  syncing = syncing.then(async () => {
    const old = await chrome.declarativeNetRequest.getDynamicRules();
    const addRules = buildRules();
    try {
      await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds: old.map((r) => r.id), addRules });
    } catch (e) {
      note({ kind: "error", where: "rules", message: e.message });
    }
  });
  return syncing;
}

chrome.runtime.onInstalled.addListener(() => ready.then(syncRules));
chrome.runtime.onStartup.addListener(() => ready.then(syncRules));

// ---------- messages from the popup and the block page ----------

async function tabInfo(tabId) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  let t = tabs.get(tabId);
  if (tab && tab.url && !tab.url.startsWith(BLOCKED_PAGE) && originKey(tab.url) && (!t || originKey(t.url) !== originKey(tab.url))) {
    // Nothing recorded for this page (the worker restarted, or the page came from the
    // back-forward cache): start from the tab's own address.
    t = { url: tab.url, site: siteKey(tab.url), origins: { [originKey(tab.url)]: { count: 1, types: ["main_frame"], blocked: 0 } } };
    tabs.set(tabId, t);
  }
  if (tab && tab.url && tab.url.startsWith(BLOCKED_PAGE)) {
    const url = tab.url.slice(BLOCKED_PAGE.length + "?url=".length);
    return { url, site: siteKey(url), origins: { [originKey(url)]: { count: 0, types: ["main_frame"], blocked: 1 } }, blockedPage: true };
  }
  return t || null;
}

async function status(tabId) {
  await ready;
  const t = await tabInfo(tabId);
  const mainOrigin = t ? originKey(t.url) : null;
  const origins = t
    ? Object.entries(t.origins).map(([origin, o]) => ({
        origin, ...o, verdict: verdictFor(origin), checkedAt: state.verdicts[origin]?.at || null,
        tls: state.verdicts[origin]?.tls || null, main: origin === mainOrigin,
      }))
    : [];
  origins.sort((a, b) => (b.main - a.main) || ((a.verdict?.pq ?? 0.5) - (b.verdict?.pq ?? 0.5)) || a.origin.localeCompare(b.origin));
  const site = t ? t.site : null;
  const pageHosts = new Set(origins.map((o) => new URL(o.origin).hostname));
  const blockedHere = site
    ? Object.entries(state.blocked)
        .filter(([host, e]) => host !== site && (pageHosts.has(host) || (e.sites && e.sites[site])))
        .map(([host, e]) => ({ host, reason: e.reason, auto: !!e.auto, since: e.since }))
        .sort((a, b) => a.host.localeCompare(b.host))
    : [];
  return {
    blockedHere,
    site, mainOrigin, origins, blockedPage: !!(t && t.blockedPage),
    siteBlocked: !!(site && state.blocked[site]), siteAllowed: !!(site && state.allowed[site]),
    strict: !!(site && state.strictSites[site]),
    inspecting: inspecting > 0, debuggerAttached: !!probeTarget,
    settings: Object.fromEntries(Object.keys(SETTINGS).map((k) => [k, state[k]])),
    blocked: state.blocked, allowed: state.allowed, strictSites: state.strictSites,
  };
}

async function reloadTab(tabId, url) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) return;
  if (tab.url && tab.url.startsWith(BLOCKED_PAGE)) {
    return chrome.tabs.update(tabId, { url: url || tab.url.slice(BLOCKED_PAGE.length + "?url=".length) });
  }
  return chrome.tabs.reload(tabId);
}

function without(obj, key) {
  const copy = { ...obj };
  delete copy[key];
  return copy;
}

const handlers = {
  status: (m) => status(m.tabId),
  async inspect(m) {
    const t = await tabInfo(m.tabId);
    if (t) await inspect(Object.keys(t.origins), !!m.force, Object.fromEntries(Object.keys(t.origins).map((o) => [o, [t.site]])));
    return status(m.tabId);
  },
  async verdict(m) {
    const origin = originKey(m.url);
    return origin ? verdictFor(origin) : null;
  },
  async block(m) {
    const v = verdictFor(originKey(`https://${m.host}`)) || verdictFor(originKey(`http://${m.host}`));
    const sites = { ...(state.blocked[m.host]?.sites || {}), ...(m.site ? { [m.site]: true } : {}) };
    await save({ blocked: { ...state.blocked, [m.host]: { since: new Date().toISOString(), reason: v ? v.reason : "added by hand", sites } }, allowed: without(state.allowed, m.host) });
    note({ kind: "block", host: m.host });
    await syncRules();
    if (m.tabId != null && m.reload) await reloadTab(m.tabId);
    return true;
  },
  async unblock(m) {
    // An explicit unblock also marks the site allowed, so automatic blocking leaves it alone
    // and nothing its pages load is blocked.
    await save({ blocked: without(state.blocked, m.host), allowed: { ...state.allowed, [m.host]: { since: new Date().toISOString() } } });
    note({ kind: "unblock", host: m.host });
    await syncRules();
    const tabId = m.tabId ?? m.senderTabId;
    if (tabId != null && m.reload) await reloadTab(tabId, m.url);
    return true;
  },
  async forget(m) {
    await save({ blocked: without(state.blocked, m.host), allowed: without(state.allowed, m.host), strictSites: without(state.strictSites, m.host) });
    await syncRules();
    return true;
  },
  // What a site's pages may load: "strict" blocks requests to servers whose check failed,
  // "allowed" blocks nothing (the block list included), "default" applies only the block list.
  async siteMode(m) {
    const since = { since: new Date().toISOString() };
    await save({
      strictSites: m.mode === "strict" ? { ...state.strictSites, [m.site]: since } : without(state.strictSites, m.site),
      allowed: m.mode === "allowed" ? { ...state.allowed, [m.site]: since } : without(state.allowed, m.site),
    });
    note({ kind: "site-mode", site: m.site, mode: m.mode });
    await syncRules();
    if (m.tabId != null && m.reload) await reloadTab(m.tabId);
    return true;
  },
  async settings(m) {
    await save(m.patch);
    await syncRules();
    updateAllBadges();
    return true;
  },
  async clearVerdicts() {
    await save({ verdicts: {} });
    await syncRules();
    updateAllBadges();
    return true;
  },
  log: () => log.slice(-LOG_MAX),
};

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  const h = handlers[msg.type];
  if (!h) return false;
  ready.then(() => h({ ...msg, senderTabId: sender.tab?.id })).then(reply, (e) => reply({ error: e.message }));
  return true;
});
