// Service worker: opens the side panel from the toolbar button. Everything else runs in the panel.
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

// The panel keeps each tab's view in chrome.storage.session; drop a tab's view when the tab closes, panel open or not.
chrome.tabs.onRemoved.addListener((tabId) => { chrome.storage.session.remove(`view:${tabId}`).catch(() => {}); });

// Highlights exist only while the panel is open: when a window's panel closes (its port disconnects), clear them in
// that window's tabs. Skimming itself runs in the panel, so it stops with it.
chrome.runtime.onConnect.addListener((port) => {
  const m = /^panel:(\d+)$/.exec(port.name);
  if (!m) return;
  port.onDisconnect.addListener(async () => {
    const tabs = await chrome.tabs.query({ windowId: +m[1] });
    for (const t of tabs) chrome.tabs.sendMessage(t.id, { type: "ps:clear" }).catch(() => {});
  });
});
