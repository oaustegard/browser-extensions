// Content script, injected into the active tab by the side panel. It reads the page into sentences, keeps a
// Range for each one, and draws highlights with the CSS Custom Highlight API, so the page's DOM is never changed.
// It sends sentence text to the side panel and nothing anywhere else.
(() => {
  if (window.__pageSkimmer) return;
  window.__pageSkimmer = true;

  const BLOCK = "p,li,h1,h2,h3,h4,h5,h6,blockquote,dd,dt,td,th,figcaption,pre,div,section,article,main";
  const SKIP = "nav,header,footer,aside,form,script,style,noscript,template,svg,button,select,textarea," +
    "[aria-hidden='true'],[hidden],[role='navigation'],[role='banner'],[role='contentinfo'],[role='complementary']";
  const HEAD = /^H[1-6]$/;
  const MAX_SENTENCES = 2000;
  const COLORS = ["#ffd54f", "#81d4fa", "#a5d6a7", "#f48fb1", "#ce93d8", "#ffab91", "#b0bec5"];
  // A sentence ends at . ! ? (optionally followed by a closing quote or bracket) before whitespace and a capital,
  // digit or opening quote. Abbreviations like "e.g." and "Dr." are not handled: a short fragment is the cost.
  const SPLIT = /[.!?][)"'\u201d\u2019\]]*\s+(?=[A-Z0-9"'\u201c\u2018(\[])/g;

  let sentences = [];   // { text, range, block }

  // The page's own summary: a paper's abstract, or a story's headline and standfirst (the line under it).
  const ABSTRACT = ".ltx_abstract, [role='doc-abstract'], section.abstract, div.abstract, blockquote.abstract, #abstract, " +
    "#Abs1, .abstract-content, .article-abstract, .c-article-section__content[id$='Abs1-content']";
  const DEK = ".dek, .article-dek, .article__dek, .c-article-dek, .standfirst, .article-standfirst, .subheadline, " +
    ".sub-headline, .subhead, .article-subheadline, .article-summary, [data-testid='standfirst'], " +
    "[data-component='standfirst'], [itemprop='description']";
  const norm = (t) => t.replace(/\s+/g, " ").trim();
  const splitText = (t) => {
    const out = [], cuts = [0, ...[...t.matchAll(SPLIT)].map((m) => m.index + m[0].length), t.length];
    for (let k = 0; k + 1 < cuts.length; k++) { const x = norm(t.slice(cuts[k], cuts[k + 1])); if (x.split(" ").length >= 4) out.push(x); }
    return out;
  };

  // Returns { kind: "abstract"|"headline", claims: [text], skip: [sentence index] } or null. skip holds the page
  // sentences that are the summary itself, so they are not offered as its support. A headline is returned on any
  // page; the panel uses it only on news pages.
  function findSummary() {
    const words = (el) => norm(el.innerText || "").split(" ").length;
    const abs = [...document.querySelectorAll(ABSTRACT)].find((el) => visible(el) && words(el) >= 25);
    let kind, els, claims;
    if (abs) {
      kind = "abstract"; els = [abs];
      const inside = sentences.filter((s) => abs.contains(s.block) && !s.heading).map((s) => s.text);
      claims = inside.length ? inside : splitText(norm(abs.innerText).replace(/^abstract[\s.:\u2014\u2013-]*/i, ""));
    } else {
      const h1 = [...document.querySelectorAll("h1")].find(visible);
      if (!h1) return null;
      const dek = [...document.querySelectorAll(DEK)].find((el) => el !== h1 && visible(el) && !el.contains(h1) &&
        words(el) >= 6 && words(el) <= 80 && h1.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING);
      const meta = document.querySelector("meta[property='og:description'], meta[name='description']")?.content || "";
      kind = "headline"; els = [h1, dek].filter(Boolean);
      claims = [norm(h1.innerText), ...splitText(dek ? dek.innerText : meta)];
      if (claims[0].split(" ").length < 3) return null;
    }
    claims = claims.map(norm).filter(Boolean).slice(0, 12);
    const same = new Set(claims.map((c) => c.toLowerCase()));
    const skip = [];
    sentences.forEach((s, i) => {
      if (els.some((el) => el.contains(s.block)) || same.has(s.text.toLowerCase())) skip.push(i);
    });
    return claims.length ? { kind, claims, skip } : null;
  }

  // The element whose text the page is about: <article> or <main> if one holds most of the text, else <body>.
  function pickRoot() {
    const total = document.body?.innerText?.length || 1;
    for (const sel of ["article", "main", "[role='main']", "#content", ".post", ".entry-content"]) {
      const els = [...document.querySelectorAll(sel)];
      const best = els.sort((a, b) => b.innerText.length - a.innerText.length)[0];
      if (best && best.innerText.length > 0.3 * total && best.innerText.length > 500) return best;
    }
    return document.body;
  }

  function visible(el) {
    if (!el.getClientRects().length) return false;
    const cs = getComputedStyle(el);
    return cs.visibility !== "hidden" && cs.display !== "none";
  }

  function extract() {
    const root = pickRoot();
    const blocks = new Map();   // block element -> [text nodes]
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode(n) {
        if (!n.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
        const p = n.parentElement;
        if (!p || p.closest(SKIP)) return NodeFilter.FILTER_REJECT;
        if (p.closest("sup") && /^\s*\[?\s*(\d+|[a-z]|note \d+|citation needed)\s*\]?\s*$/i.test(n.nodeValue)) return NodeFilter.FILTER_REJECT;   // footnote marks
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    const visCache = new Map();
    for (let n; (n = walker.nextNode());) {
      const b = n.parentElement.closest(BLOCK) || n.parentElement;
      if (!visCache.has(b)) visCache.set(b, visible(b));
      if (!visCache.get(b)) continue;
      if (!blocks.has(b)) blocks.set(b, []);
      blocks.get(b).push(n);
    }
    sentences = [];
    for (const [block, nodes] of blocks) {
      // Concatenate the block's text nodes, remembering where each starts, so a sentence maps back to a Range.
      let text = "";
      const starts = [];
      for (const n of nodes) { starts.push(text.length); text += n.nodeValue; }
      const at = (off) => {
        let i = starts.length - 1;
        while (i > 0 && starts[i] > off) i--;
        return [nodes[i], Math.min(off - starts[i], nodes[i].nodeValue.length)];
      };
      const cuts = [0];
      if (!HEAD.test(block.tagName)) for (const m of text.matchAll(SPLIT)) cuts.push(m.index + m[0].length);
      cuts.push(text.length);
      for (let k = 0; k + 1 < cuts.length; k++) {
        let s = cuts[k], e = cuts[k + 1];
        while (s < e && /\s/.test(text[s])) s++;
        while (e > s && /\s/.test(text[e - 1])) e--;
        const t = text.slice(s, e).replace(/\s+/g, " ");
        const words = t.split(" ").length;
        if (!HEAD.test(block.tagName) && (words < 4 || t.length < 20)) continue;
        if (words > 400) continue;   // a wall of unsplit text (a table dump, a code block) is not a sentence
        const range = document.createRange();
        const [sn, so] = at(s), [en, eo] = at(e - 1);
        range.setStart(sn, so); range.setEnd(en, eo + 1);
        sentences.push({ text: t, range, block, heading: HEAD.test(block.tagName) });
        if (sentences.length >= MAX_SENTENCES) break;
      }
      if (sentences.length >= MAX_SENTENCES) break;
    }
    return {
      url: location.href, host: location.hostname, title: document.title, lang: document.documentElement.lang || "",
      sentences: sentences.map((s) => ({ text: s.text, heading: s.heading })),
      truncated: sentences.length >= MAX_SENTENCES,
      signals: signals(),
      summary: findSummary(),
    };
  }

  // Hints for guessing the page type: schema.org types in JSON-LD, og:type, and the address.
  function signals() {
    const types = [];
    for (const s of document.querySelectorAll("script[type='application/ld+json']")) {
      try {
        const walk = (o) => {
          if (Array.isArray(o)) return o.forEach(walk);
          if (o && typeof o === "object") {
            const t = o["@type"];
            if (t) types.push(...[].concat(t).map(String));
            if (o["@graph"]) walk(o["@graph"]);
          }
        };
        walk(JSON.parse(s.textContent));
      } catch (e) { /* malformed JSON-LD is common */ }
    }
    const og = document.querySelector("meta[property='og:type']")?.content || "";
    return { types, og, path: location.pathname, citation: !!document.querySelector("meta[name='citation_title']") };
  }

  const css = document.createElement("style");
  css.textContent = COLORS.map((c, i) => `::highlight(ps-${i}) { background-color: ${c}; color: inherit; }`).join("\n") +
    "\n::highlight(ps-focus) { background-color: #ff7043; color: #000; }";
  (document.head || document.documentElement).appendChild(css);

  const NAMES = [...COLORS.map((_, i) => `ps-${i}`), "ps-focus"];
  let stash = null;   // highlights hidden with Esc: name -> Highlight

  function clear() { stash = null; for (const n of NAMES) CSS.highlights.delete(n); }

  // Esc hides the highlights on this page and shows them again. Pages that handle Esc themselves (closing a dialog)
  // call preventDefault, and then this leaves the highlights alone.
  function toggle() {
    if (stash) { for (const [n, h] of stash) CSS.highlights.set(n, h); stash = null; return true; }
    const shown = NAMES.filter((n) => CSS.highlights.has(n));
    if (!shown.length) return false;
    stash = shown.map((n) => [n, CSS.highlights.get(n)]);
    for (const n of shown) CSS.highlights.delete(n);
    return false;
  }
  addEventListener("keydown", (e) => { if (e.key === "Escape" && !e.defaultPrevented && !e.repeat) toggle(); });

  // marks: [{ i: sentence index, c: color index }]
  function highlight(marks) {
    clear();
    const groups = new Map();
    for (const { i, c } of marks) {
      if (!sentences[i]) continue;
      const k = c % COLORS.length;
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(sentences[i].range);
    }
    for (const [k, ranges] of groups) CSS.highlights.set(`ps-${k}`, new Highlight(...ranges));
  }

  function focus(i) {
    const s = sentences[i];
    if (!s) return false;
    CSS.highlights.set("ps-focus", new Highlight(s.range));
    const r = s.range.getBoundingClientRect();
    window.scrollBy({ top: r.top - innerHeight / 3, behavior: "smooth" });
    return true;
  }

  chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
    try {
      if (msg.type === "ps:ping") reply(true);
      else if (msg.type === "ps:extract") reply(extract());
      else if (msg.type === "ps:highlight") { highlight(msg.marks); reply(true); }
      else if (msg.type === "ps:focus") reply(focus(msg.i));
      else if (msg.type === "ps:clear") { clear(); reply(true); }
      else if (msg.type === "ps:toggle") reply(toggle());
      else return false;
    } catch (e) { reply({ error: String(e?.message || e) }); }
    return false;
  });
})();
