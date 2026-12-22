// Toolbar click: focus the board if it is already open, otherwise open it in its own window.
// (Chrome blocks this page when it is installed as an app: ERR_BLOCKED_BY_CLIENT.)
chrome.action.onClicked.addListener(async () => {
  const url = chrome.runtime.getURL("board.html");
  const [open] = await chrome.runtime.getContexts({ contextTypes: ["TAB"], documentUrls: [url] });
  if (!open) return chrome.windows.create({ url, type: "popup", width: 1300, height: 850 });
  await chrome.tabs.update(open.tabId, { active: true });
  await chrome.windows.update(open.windowId, { focused: true });
});
