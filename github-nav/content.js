// On github.com: tells the extension who is signed in, and shows the palette (an extension page in an iframe)
// over the page when the hotkey is pressed.
(() => {
  const user = document.querySelector('meta[name="user-login"]')?.content;
  if (user) chrome.runtime.sendMessage({ type: "user", user }).catch(() => {});

  let host = null;
  function close() { host?.remove(); host = null; }
  function openPalette() {
    if (host) { close(); return; }
    host = document.createElement("div");
    host.style.cssText = "position:fixed;inset:0;z-index:2147483647;background:rgba(1,4,9,.45);display:flex;justify-content:center;align-items:flex-start;padding-top:10vh";
    const f = document.createElement("iframe");
    f.src = chrome.runtime.getURL("palette.html?embed=1&tab=" + encodeURIComponent(location.href));
    f.allow = "";
    f.style.cssText = "width:min(680px,94vw);height:min(70vh,640px);border:0;border-radius:12px;box-shadow:0 16px 48px rgba(0,0,0,.4);background:transparent";
    host.appendChild(f);
    host.addEventListener("click", (e) => { if (e.target === host) close(); });
    document.documentElement.appendChild(host);
    f.focus();
  }
  chrome.runtime.onMessage.addListener((m, _s, reply) => {
    if (m.type === "toggle") { openPalette(); reply(true); }
  });
  window.addEventListener("message", (e) => {
    if (e.origin === new URL(chrome.runtime.getURL("")).origin && e.data === "github-nav:close") close();
  });
})();
