// Service worker: opens the side panel from the toolbar button. Everything else runs in the panel.
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

// The panel keeps each tab's view in chrome.storage.session; drop a tab's view when the tab closes, panel open or not.
chrome.tabs.onRemoved.addListener((tabId) => { chrome.storage.session.remove(`view:${tabId}`).catch(() => {}); });
