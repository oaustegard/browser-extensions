// Sky Labeler on bsky.app: finds the posts on screen, puts each label's chip and the active label's
// answer buttons under them, and keeps the sidebar (an extension page in an iframe, where the model,
// the trainer and the labels live) told which posts are there and which one has focus.
(() => {
  if (window.top !== window || document.getElementById("skl-host")) return;

  const ITEM = '[data-testid^="feedItem-by-"], [data-testid^="postThreadItem-by-"]';
  const POST_PATH = /^\/profile\/([^/]+)\/post\/([^/?#]+)/;
  const SIDEBAR = chrome.runtime.getURL("sidebar.html");
  const SIDEBAR_ORIGIN = new URL(SIDEBAR).origin;
  const nonce = crypto.randomUUID();
  const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

  let port = null, view = null, focusRef = null, collapsed = false, quietUntil = 0;
  let order = [];                      // refs ("handle/rkey") in page order, one per post
  const els = new Map();               // ref -> [elements showing that post]
  const infoCache = new WeakMap();     // element -> { tid, path, info }

  // ---------- the sidebar ----------
  const host = document.createElement("div");
  host.id = "skl-host";
  host.dataset.collapsed = "0";
  const frame = document.createElement("iframe");
  frame.src = SIDEBAR + "#" + nonce;
  frame.title = "Sky Labeler";
  const opener = document.createElement("button");
  opener.className = "skl-open";
  opener.type = "button";
  opener.textContent = "Sky Labeler";
  opener.title = "Show the Sky Labeler sidebar";
  opener.onclick = () => setCollapsed(false);
  host.append(frame, opener);
  document.body.appendChild(host);

  // The sidebar gets one end of a MessageChannel, so nothing on the page sees the traffic.
  frame.addEventListener("load", () => {
    const ch = new MessageChannel();
    port = ch.port1;
    port.onmessage = (e) => onMessage(e.data);
    frame.contentWindow.postMessage({ t: "skl-port", nonce }, SIDEBAR_ORIGIN, [ch.port2]);
    sendTheme(); sendPosts(true);
    if (focusRef) send({ t: "focus", ref: focusRef });
  });
  const send = (m) => { try { port?.postMessage(m); } catch { /* the extension was reloaded */ } };

  function setCollapsed(v) {
    collapsed = v;
    host.dataset.collapsed = v ? "1" : "0";
    document.documentElement.toggleAttribute("data-skl-on", !v);
    chrome.storage.local.set({ collapsed: v }).catch(() => {});
  }
  chrome.storage.local.get("collapsed").then((s) => setCollapsed(s.collapsed ?? innerWidth < 900)).catch(() => setCollapsed(false));
  chrome.runtime.onMessage.addListener((m) => { if (m?.t === "toggle") setCollapsed(!collapsed); });

  // ---------- theme: follow Bluesky's light, dim or dark ----------
  function isDark() {
    const c = document.documentElement.className;
    if (/theme--light/.test(c)) return false;
    if (/theme--(dark|dim)/.test(c)) return true;
    const m = getComputedStyle(document.body).backgroundColor.match(/\d+/g);
    return m ? (+m[0] + +m[1] + +m[2]) / 3 < 128 : matchMedia("(prefers-color-scheme: dark)").matches;
  }
  function sendTheme() {
    const d = isDark();
    document.documentElement.setAttribute("data-skl-dark", d ? "1" : "0");
    send({ t: "theme", dark: d });
  }
  new MutationObserver(sendTheme).observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });

  // ---------- finding posts ----------
  // A feed item links to its own post from the timestamp. The open post of a thread links only to
  // its reposts, quotes and likes pages, and is the one thread item that is not itself a link.
  function infoOf(el) {
    const tid = el.dataset.testid, c = infoCache.get(el);
    if (c && c.tid === tid && c.path === location.pathname) return c.info;
    const h = tid.replace(/^(feedItem|postThreadItem)-by-/, "").toLowerCase();
    let m = null;
    if (tid.startsWith("postThreadItem") && el.getAttribute("role") !== "link") m = location.pathname.match(POST_PATH);
    if (!m) for (const a of el.querySelectorAll('a[href*="/post/"]')) {
      const x = a.getAttribute("href").match(POST_PATH);
      if (x && x[1].toLowerCase() === h) { m = x; break; }
    }
    let info = null;
    if (m) {
      const handle = decodeURIComponent(m[1]), rkey = m[2];
      const img = el.querySelector(`a[href="/profile/${m[1]}"] img[src*="/did:"]`);
      const did = img?.src.match(/\/(did:[a-z]+:[A-Za-z0-9._:%-]+)\//)?.[1] ?? (handle.startsWith("did:") ? handle : null);
      info = { ref: `${handle}/${rkey}`, handle, rkey, did };
    }
    infoCache.set(el, { tid, path: location.pathname, info });
    return info;
  }
  const domText = (el) => (el.querySelector('[data-testid="postText"]')?.innerText ?? "").trim().slice(0, 1500);

  let lastSent = "";
  function scan() {
    const next = [], map = new Map(), list = [];
    const vh = innerHeight;
    for (const el of document.querySelectorAll(ITEM)) {
      if (!el.getClientRects().length) continue;          // a screen Bluesky keeps mounted but hidden
      const info = infoOf(el);
      if (!info) continue;
      rowFor(el).dataset.ref = info.ref;
      if (!map.has(info.ref)) {
        map.set(info.ref, []);
        next.push(info.ref);
        const r = el.getBoundingClientRect();
        list.push({ ...info, near: r.bottom > -300 && r.top < vh + 900, dom: "" , el });
      }
      map.get(info.ref).push(el);
    }
    order = next;
    els.clear();
    for (const [k, v] of map) els.set(k, v);
    for (const ref of order) for (const el of els.get(ref)) renderRow(rowFor(el), ref);
    markFocus();
    const key = JSON.stringify(list.map((p) => [p.ref, p.did, p.near]));
    if (key !== lastSent) {
      lastSent = key;
      send({ t: "posts", list: list.map(({ el, ...p }) => ({ ...p, dom: domText(el) })) });
    }
    if (focusRef && !els.has(focusRef)) focusRef = null;
    autoFocus();
  }
  function sendPosts(force) { if (force) lastSent = ""; scan(); }

  let scanT = 0;
  const wantScan = () => { if (!scanT) scanT = setTimeout(() => { scanT = 0; scan(); }, 200); };
  new MutationObserver((recs) => {
    for (const r of recs) if (!r.target.closest?.(".skl-row, #skl-host")) return wantScan();
  }).observe(document.body, { childList: true, subtree: true });
  addEventListener("scroll", wantScan, { passive: true });
  addEventListener("resize", wantScan);

  // ---------- the row under each post ----------
  function rowFor(el) {
    for (const r of el.querySelectorAll(".skl-row")) if (r.closest(ITEM) === el) return r;
    const row = document.createElement("div");
    row.className = "skl-row";
    // Bluesky opens the post on a click anywhere in it; keep clicks on the row to ourselves.
    for (const ev of ["pointerdown", "pointerup", "mousedown", "mouseup", "touchstart", "touchend", "dblclick", "auxclick"]) row.addEventListener(ev, (e) => e.stopPropagation());
    row.addEventListener("click", (e) => {
      e.stopPropagation(); e.preventDefault();
      const ref = row.dataset.ref, b = e.target.closest("button[data-o]");
      if (!ref) return;
      setFocus(ref, false);
      if (b) answer(ref, b.dataset.o, false);
    });
    // under the action bar: the smallest box holding both the reply button and the "..." menu
    let bar = el.querySelector('[data-testid="replyBtn"]');
    while (bar && bar !== el && !bar.querySelector('[data-testid="postDropdownBtn"]')) bar = bar.parentElement;
    if (bar && bar !== el) bar.after(row); else el.appendChild(row);
    return row;
  }
  function chipHtml(c) {
    return `<span class="skl-chip ${esc(c.cls ?? "")}"${c.c ? ` data-c="${esc(c.c)}"` : ""} title="${esc(c.title ?? "")}">${esc(c.text)}</span>`;
  }
  function renderRow(row, ref) {
    if (!row) return;
    const it = view?.items?.[ref], A = view?.active;
    let html = "";
    if (it?.chips?.length) html += `<span class="skl-chips">${it.chips.map(chipHtml).join("")}</span>`;
    if (A && it && !it.nostate) {
      html += `<span class="skl-lab"><span class="skl-tag">${esc(A.name)}</span>` + A.opts.map((o) =>
        `<button type="button" data-o="${esc(o.o)}" class="${it.gold?.includes(o.o) ? "on" : ""}" title="${esc(o.title)}">${esc(o.text)}${o.key ? `<span class="skl-k">${esc(o.key)}</span>` : ""}</button>`).join("")
        + (it.gold?.length ? `<button type="button" data-o="" title="Clear (x)">×</button>${it.held ? '<span class="skl-tag">held out</span>' : ""}` : "") + "</span>";
    }
    if (row.__html !== html) { row.innerHTML = html; row.__html = html; }
  }

  // ---------- focus: the post the keys and the sidebar's buttons answer ----------
  function markFocus() {
    for (const el of document.querySelectorAll("[data-skl-focus]")) if (!(els.get(focusRef) ?? []).includes(el)) el.removeAttribute("data-skl-focus");
    for (const el of els.get(focusRef) ?? []) el.setAttribute("data-skl-focus", "");
  }
  function setFocus(ref, scroll = true) {
    if (!ref || !els.has(ref)) return;
    if (ref !== focusRef) { focusRef = ref; send({ t: "focus", ref }); }
    markFocus();
    if (scroll) { quietUntil = performance.now() + 900; els.get(ref)[0].scrollIntoView({ block: "center", behavior: "smooth" }); }
  }
  // While you scroll, focus follows: the first post whose bottom is below a quarter of the screen.
  function autoFocus() {
    if (performance.now() < quietUntil || !order.length) return;
    const el = focusRef && els.get(focusRef)?.[0];
    if (el) { const r = el.getBoundingClientRect(); if (r.bottom > 60 && r.top < innerHeight - 60) return; }
    const line = innerHeight * 0.25;
    for (const ref of order) { const r = els.get(ref)[0].getBoundingClientRect(); if (r.bottom > line) return setFocus(ref, false); }
  }
  function move(d) {
    if (!order.length) return;
    const i = order.indexOf(focusRef);
    setFocus(order[i < 0 ? 0 : Math.max(0, Math.min(order.length - 1, i + d))]);
  }
  function answer(ref, o, advance = true) {
    send({ t: "answer", ref, o });
    if (!advance || !o || view?.active?.multi) return;   // a multi label waits for more options; j moves on
    if (view?.toUnsure && view.active?.spike) send({ t: "key", k: "u" });
    else move(1);
  }

  // ---------- keys ----------
  function onKey(k) {
    const A = view?.active;
    if (k === "j" || k === "k") { move(k === "j" ? 1 : -1); return true; }
    if ((k === "y" || k === "n") && A?.type === "noul" && focusRef) { answer(focusRef, k === "y" ? "true" : "false"); return true; }
    if (/^[0-9=-]$/.test(k) && A?.type === "choice" && focusRef) { const o = A.opts.find((x) => x.key === k); if (!o) return false; answer(focusRef, o.o); return true; }
    if (k === "x" && focusRef) { answer(focusRef, ""); return true; }
    if (["u", "t", "m", "[", "]", "?"].includes(k)) { send({ t: "key", k }); return true; }
    return false;
  }
  addEventListener("keydown", (e) => {
    if (collapsed || e.metaKey || e.ctrlKey || e.altKey || e.isComposing) return;
    const t = e.composedPath()[0];
    if (t?.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t?.tagName ?? "")) return;
    if ([...document.querySelectorAll('[aria-modal="true"]')].some((d) => d.getClientRects().length)) return;   // a Bluesky dialog is open
    if (onKey(e.key)) { e.preventDefault(); e.stopPropagation(); }
  }, true);

  // ---------- messages from the sidebar ----------
  function onMessage(m) {
    if (m.t === "view") { view = m; for (const ref of order) for (const el of els.get(ref)) renderRow(rowFor(el), ref); }
    else if (m.t === "focus") setFocus(m.ref, true);
    else if (m.t === "advance") move(1);
    else if (m.t === "collapse") setCollapsed(true);
    else if (m.t === "key") onKey(m.k);
    else if (m.t === "hello") { sendTheme(); sendPosts(true); if (focusRef) send({ t: "focus", ref: focusRef }); }
  }

  // test hook (the isolated world is not reachable from the page)
  globalThis.__sklContent = { get order() { return order; }, get focus() { return focusRef; }, get view() { return view; }, setFocus, scan };
  scan();
})();
