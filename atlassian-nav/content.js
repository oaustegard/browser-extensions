// On a configured Jira, Confluence or Bitbucket instance: reports the page's <meta name="ajs-*"> tags (space
// key, page id, signed-in user...) and shows the palette (an extension page in an iframe) when the hotkey is
// pressed. Injected by background.js registerContentScripts(), so the manifest declares no matches.
(() => {
  if (window.__atlNav) return;
  window.__atlNav = true;
  const meta = () => Object.fromEntries([...document.querySelectorAll('meta[name^="ajs-"]')]
    .map((m) => [m.name.slice(4), m.content]));

  let host = null;
  function close() { host?.remove(); host = null; }
  function openPalette() {
    if (host) { close(); return; }
    host = document.createElement("div");
    host.style.cssText = "position:fixed;inset:0;z-index:2147483647;background:rgba(9,30,66,.45);display:flex;justify-content:center;align-items:flex-start;padding-top:10vh";
    const f = document.createElement("iframe");
    f.src = chrome.runtime.getURL("palette.html?embed=1&tab=" + encodeURIComponent(location.href) +
      "&meta=" + encodeURIComponent(JSON.stringify(meta())));
    f.allow = "";
    f.style.cssText = "width:min(680px,94vw);height:min(70vh,640px);border:0;border-radius:12px;box-shadow:0 16px 48px rgba(0,0,0,.4);background:transparent";
    host.appendChild(f);
    host.addEventListener("click", (e) => { if (e.target === host) close(); });
    document.documentElement.appendChild(host);
    f.focus();
  }
  chrome.runtime.onMessage.addListener((m, _s, reply) => {
    if (m.type === "toggle") { openPalette(); reply(true); }
    else if (m.type === "meta") reply(meta());
  });
  window.addEventListener("message", (e) => {
    if (e.origin === new URL(chrome.runtime.getURL("")).origin && e.data === "atlassian-nav:close") close();
  });
})();
