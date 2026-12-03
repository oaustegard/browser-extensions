/* global chrome */
// Chrome reports this override as chrome://newtab/, and chrome.debugger cannot attach to
// chrome:// tabs. Replace it with start.html, which keeps its chrome-extension:// address,
// or with Chrome's own New Tab page when the option is off.
chrome.storage.local.get({ ownNewTab: true }).then(async ({ ownNewTab }) => {
  if (ownNewTab) {
    location.replace("start.html");
  } else {
    const tab = await chrome.tabs.getCurrent();
    chrome.tabs.update(tab.id, { url: "chrome://new-tab-page/" });
  }
});
