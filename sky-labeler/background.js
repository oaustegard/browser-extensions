// The toolbar button shows or hides the sidebar on a Bluesky tab, and opens Bluesky from any other tab.
chrome.action.onClicked.addListener((tab) => {
  if (tab.url?.startsWith("https://bsky.app/")) chrome.tabs.sendMessage(tab.id, { t: "toggle" }).catch(() => {});
  else chrome.tabs.create({ url: "https://bsky.app/" });
});

// The sidebar asks for a thread map; it opens in a tab next to the Bluesky tab.
chrome.runtime.onMessage.addListener((m, sender, reply) => {
  if (m?.t !== "map" || !/^at:\/\/did:[^/]+\/app\.bsky\.feed\.post\/[^/?#]+$/.test(m.uri ?? "")) return;
  const url = chrome.runtime.getURL("map.html") + "?uri=" + encodeURIComponent(m.uri);
  chrome.tabs.create({ url, index: sender.tab ? sender.tab.index + 1 : undefined, openerTabId: sender.tab?.id })
    .then(() => reply({ ok: true }), (e) => reply({ ok: false, error: String(e) }));
  return true;
});
