// Toolbar click: focus the board if it is already open, otherwise open it.
chrome.action.onClicked.addListener(async () => {
  const url = chrome.runtime.getURL("board.html");
  const [open] = await chrome.runtime.getContexts({ contextTypes: ["TAB"], documentUrls: [url] });
  if (!open) return chrome.tabs.create({ url });
  await chrome.tabs.update(open.tabId, { active: true });
  await chrome.windows.update(open.windowId, { focused: true });
});
