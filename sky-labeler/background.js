// The toolbar button shows or hides the sidebar on a Bluesky tab, and opens Bluesky from any other tab.
chrome.action.onClicked.addListener((tab) => {
  if (tab.url?.startsWith("https://bsky.app/")) chrome.tabs.sendMessage(tab.id, { t: "toggle" }).catch(() => {});
  else chrome.tabs.create({ url: "https://bsky.app/" });
});
