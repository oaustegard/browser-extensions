/* global chrome */
// PQ Guard's New Tab page. newtab.html sends new tabs here because Chrome reports an
// overridden New Tab page as chrome://newtab/, which the debugger cannot attach to;
// this page has its own chrome-extension:// address, so PQ Guard can hold whatever is
// opened from it, including addresses typed in the address bar.
document.getElementById("q").focus();

const looksLikeAddress = (t) => /^[a-z][a-z0-9+.-]*:\/\//i.test(t) || (/^[^\s]+\.[^\s]{2,}(\/.*)?$/.test(t) && !/\s/.test(t)) || /^localhost(:\d+)?(\/.*)?$/i.test(t);

document.getElementById("go").addEventListener("submit", (e) => {
  e.preventDefault();
  const text = document.getElementById("q").value.trim();
  if (!text) return;
  if (looksLikeAddress(text)) {
    location.href = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`;
  } else {
    chrome.search.query({ text, disposition: "CURRENT_TAB" });
  }
});
