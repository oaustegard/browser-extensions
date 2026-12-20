// Service worker: opens the side panel from the toolbar button. Everything else runs in the panel.
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
