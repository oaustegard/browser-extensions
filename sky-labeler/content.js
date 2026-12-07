// Sky Labeler on bsky.app: finds the posts on screen, puts every label under each of them (its score and
// your answer, which a click sets), and keeps the sidebar (an extension page in an iframe, where the model,
// the trainer and the labels live) told which posts are there and which one has focus. The rows stay when
// the sidebar is hidden; the keys and the focus bar go with it.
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
  const more = new Set();              // "ref|label": a long choice label showing all its options on that post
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
    for (const ref of order) renderRef(ref);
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
      const ref = row.dataset.ref, b = e.target.closest("button");
      if (!ref) return;
      setFocus(ref, false);
      if (b?.dataset.more) { const k = `${ref}|${b.dataset.more}`; more.has(k) ? more.delete(k) : more.add(k); renderRef(ref); }
      else if (b?.dataset.l) answer(ref, b.dataset.o, false, b.dataset.l);
    });
    // under the action bar: the smallest box holding both the reply button and the "..." menu
    let bar = el.querySelector('[data-testid="replyBtn"]');
    while (bar && bar !== el && !bar.querySelector('[data-testid="postDropdownBtn"]')) bar = bar.parentElement;
    if (bar && bar !== el) bar.after(row); else el.appendChild(row);
    return row;
  }
  const pct = (x) => Math.round(100 * x) + "%";
  const labelOf = (id) => view?.labels?.find((L) => L.id === id);
  const LONG = 5;   // a choice label with more options than this shows only its picks and your answer, and + for the rest
  // One label on one post. x: { g: your answer (options), held, s: null (no spike) | "wait" | the spike's score }.
  function groupHtml(L, x, ref) {
    if (!x) return "";
    const act = L.id === view.active, s = x.s && x.s !== "wait" ? x.s : null, wait = x.s === "wait";
    const mine = x.g.length ? `Your answer: ${x.g.map((o) => L.opts.find((y) => y.o === o)?.text ?? o).join(" + ")}${x.held ? " (held out: it measures the label)" : ""}` : "";
    const head = `<span class="skl-g${act ? " act" : ""}" data-l="${esc(L.id)}">`;
    if (L.type === "noul") {
      // one button: unanswered, then yes, then no, then unanswered again
      const ans = x.g[0], next = ans === "true" ? "false" : ans === "false" ? "" : "true";
      const cls = ["skl-yn", s ? (s.yes >= 0.5 ? "yes" : "off") : wait ? "wait" : "", s?.unsure ? "unsure" : "", ans === "true" ? "on" : ans === "false" ? "no" : ""].filter(Boolean).join(" ");
      const title = [s?.title ?? L.q, mine, `Click for ${next === "true" ? "yes" : next === "false" ? "no" : "no answer"}`].filter(Boolean).join("\n");
      return head + `<button type="button" class="${cls}" data-l="${esc(L.id)}" data-o="${next}" title="${esc(title)}">${ans === "true" ? "✓ " : ans === "false" ? "✗ " : ""}${esc(L.name)}`
        + `${s ? ` <span class="skl-p">${pct(s.yes)}</span>` : wait ? ' <span class="skl-p">…</span>' : ""}</button>${act ? '<span class="skl-k">y n</span>' : ""}</span>`;
    }
    const open = L.opts.length <= LONG || more.has(`${ref}|${L.id}`);
    const shown = open ? L.opts : L.opts.filter((o) => x.g.includes(o.o) || s?.picks.includes(o.o));
    const btns = shown.map((o) => {
      const pick = !!s?.picks.includes(o.o), on = x.g.includes(o.o);
      const cls = [pick ? "pick" : "", pick && s.unsure ? "unsure" : "", pick && s.gated ? "gated" : "", on ? "on" : ""].filter(Boolean).join(" ");
      // a click on your single answer clears it; on a multi label core.js takes the option in or out
      const v = on && !L.multi ? "" : o.o;
      const title = [o.title, s ? s.title : "", mine].filter(Boolean).join("\n");
      return `<button type="button" class="${cls}" data-l="${esc(L.id)}" data-o="${esc(v)}" data-c="${esc(o.o)}" title="${esc(title)}">${esc(o.text)}`
        + `${pick ? ` <span class="skl-p">${pct(s.probs[o.o])}</span>` : ""}${act && o.key ? `<span class="skl-k">${esc(o.key)}</span>` : ""}</button>`;
    }).join("");
    const rest = L.opts.length - shown.length;
    const tog = L.opts.length > LONG ? `<button type="button" class="skl-more" data-more="${esc(L.id)}" title="${open ? "Show only the picks and your answer" : `The other ${rest} options`}">${open ? "−" : `+${rest}`}</button>` : "";
    return head + `<span class="skl-tag" title="${esc(L.q)}">${esc(L.name)}${wait ? " …" : ""}</span>${btns}${tog}</span>`;
  }
  function renderRow(row, ref) {
    if (!row) return;
    const it = view?.items?.[ref];
    let html = "";
    if (it?.st === 1) html = '<span class="skl-g"><span class="skl-tag">no text, so not labelled</span></span>';
    else if (it?.st === 2) html = view.labels.map((L) => groupHtml(L, it.l[L.id], ref)).join("");
    if (row.__html !== html) { row.innerHTML = html; row.__html = html; }
  }
  const renderRef = (ref) => { for (const el of els.get(ref) ?? []) renderRow(rowFor(el), ref); };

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
  // Answers label (the active one by default) for the post ref. Keys move on to the next post; clicks do not.
  function answer(ref, o, advance = true, label = view?.active) {
    send({ t: "answer", ref, o, label });
    const A = labelOf(label);
    if (!advance || !o || A?.multi) return;   // a multi label waits for more options; j moves on
    if (view?.toUnsure && A?.spike) send({ t: "key", k: "u" });
    else move(1);
  }

  // ---------- keys ----------
  function onKey(k) {
    const A = labelOf(view?.active);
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
    if (m.t === "view") { view = m; for (const ref of order) renderRef(ref); }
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
