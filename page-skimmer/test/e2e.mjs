// End-to-end check in headless Chromium, WebGPU on SwiftShader:
//   node test/e2e.mjs PAGE.html [--out result.json] [--question "..."]
// Serves PAGE.html on localhost, loads the unpacked extension, opens the side panel as a tab pointed at the page,
// waits for the model and the automatic skim, asks one question, and writes what came back (sentences, picks, the asked
// question's per-sentence scores, timings, the panel's log) to --out, for a parity check against PyTorch.
import { createRequire } from "node:module";
const { chromium } = createRequire(import.meta.url)("playwright");   // CommonJS, so a global install resolves
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const EXT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const file = args.find((a) => !a.startsWith("--") && !args[args.indexOf(a) - 1]?.startsWith("--"));
const out = opt("--out", "e2e-result.json");
const question = opt("--question", "What is this page about?");
if (!file) { console.error("usage: node test/e2e.mjs PAGE.html [--out F] [--question Q]"); process.exit(2); }

const html = fs.readFileSync(file);
const OTHER = "<!doctype html><title>Other page</title><article><p>This second page is here so the test can switch tabs and come back. It has a couple of sentences in it.</p></article>";
// A paper with an abstract and a news story with a headline and standfirst, for the summary check.
const PAPER = `<!doctype html><html lang="en"><title>Sparse gating for small encoders</title><article class="ltx_document">
<h1 class="ltx_title">Sparse gating for small encoders</h1>
<div class="ltx_abstract"><h6 class="ltx_title">Abstract</h6><p class="ltx_p">We introduce a sparse gating layer that lets a small
encoder skip most of its input tokens. On three reading comprehension benchmarks the gated encoder keeps 97 percent of the
dense encoder's accuracy. Inference runs 2.4 times faster on a laptop GPU because skipped tokens never reach attention.</p></div>
<section><h2>1 Introduction</h2><p>Small encoders are cheap to run, but they still spend the same compute on every token they
read. Many of those tokens carry little information for the question being asked. Our sparse gating layer scores each input
token and passes only the top fifth of them on to the attention blocks. The remaining tokens are copied forward unchanged.</p></section>
<section><h2>2 Related work</h2><p>Token pruning has been studied for large decoders, where the savings are easy to measure. Early
exit methods stop the whole sequence at once rather than single tokens. Distillation shrinks the model instead of its input.</p></section>
<section><h2>4 Results</h2><p>Across the three reading comprehension benchmarks the gated encoder reaches 97 percent of the dense
encoder's accuracy on average. The largest drop is on the benchmark with the longest passages. On a laptop GPU inference is
2.4 times faster than the dense encoder, since skipped tokens never enter the attention blocks.</p></section></article>`;
const NEWS = `<!doctype html><html lang="en"><title>Council approves bike lanes</title>
<script type="application/ld+json">{"@context":"https://schema.org","@type":"NewsArticle","headline":"Council approves bike lanes"}</script>
<article><header><h1>City council approves protected bike lanes on Main Street</h1>
<p class="dek">The plan adds two miles of protected lanes and should be finished by next autumn, the mayor said.</p></header>
<p>The city council voted seven to two on Tuesday to build protected bike lanes along Main Street. Construction of the two miles
of lanes starts in the spring. The mayor said the work should be finished by next autumn if the weather holds. Two council
members voted against the plan, citing the loss of parking spaces. Local shop owners were split on the change.</p></article>`;
let pdfBytes = null, paperPdf = null;
const server = http.createServer((req, res) => {
  if (req.url.startsWith("/doc.pdf")) { res.writeHead(200, { "Content-Type": "application/pdf" }); return res.end(pdfBytes); }
  if (req.url.startsWith("/paper.pdf")) { res.writeHead(200, { "Content-Type": "application/pdf" }); return res.end(paperPdf); }
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  res.end(req.url.startsWith("/other") ? OTHER : req.url.startsWith("/paper") ? PAPER : req.url.startsWith("/news") ? NEWS : html);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const url = `http://127.0.0.1:${server.address().port}/page.html`;

const ctx = await chromium.launchPersistentContext(fs.mkdtempSync(path.join(os.tmpdir(), "ps-")), {
  headless: true, channel: "chromium",   // the new headless mode, which loads extensions
  args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`,
    "--enable-unsafe-webgpu", "--use-angle=swiftshader", "--use-webgpu-adapter=swiftshader", "--enable-features=Vulkan"],
});
let fail = null, panel = null;
try {
  const sw = ctx.serviceWorkers()[0] ?? await ctx.waitForEvent("serviceworker");
  const id = new URL(sw.url()).host;
  const pg = await ctx.newPage();
  await pg.goto(url, { waitUntil: "load" });
  const tabId = await sw.evaluate(async (u) => (await chrome.tabs.query({ url: u + "*" }))[0]?.id, url.replace("/page.html", "/"));
  panel = await ctx.newPage();
  panel.on("console", (m) => { if (m.type() === "error") console.error("panel:", m.text()); });
  await panel.goto(`chrome-extension://${id}/sidepanel.html?tab=${tabId}`);
  // Auto-skim is on by default: the extract should appear without pressing Skim.
  const t0 = Date.now();
  await panel.waitForFunction(() => document.querySelectorAll("#results li").length > 0 || /failed/i.test(document.getElementById("status").textContent), null, { timeout: 900_000 });
  const skimMs = Date.now() - t0;
  const highlighted = await pg.evaluate(() => [...CSS.highlights.keys()]);
  const asked = await panel.evaluate(async (q) => {
    const { sk, page } = globalThis.__pageSkimmer;
    const r = await sk.score(q, page.ids);
    return { question: q, scores: Array.from(r.scores), ms: r.ms, windows: r.windows };
  }, question);
  const state = await panel.evaluate(() => {
    const { page, picks } = globalThis.__pageSkimmer;
    return {
      title: page.title, type: document.getElementById("type").value,
      questions: document.getElementById("questions").value.split("\n"),
      sentences: page.sentences.map((s) => s.text), picks,
      status: document.getElementById("status").textContent,
      log: document.getElementById("log").textContent,
    };
  });
  // Headless Chromium has no Summarizer: a stand-in that returns two bullet points tests the panel's side of it.
  await panel.evaluate(() => {
    self.Summarizer = { availability: async () => "available", create: async (o) => (globalThis.__summarizerOpts = o, { inputQuota: 1e6, measureInputUsage: async () => 10,
      async *summarizeStreaming() { yield "- first point\n"; yield "- second point"; }, destroy() {} }) };
  });
  await panel.click("#summarize");
  await panel.waitForFunction(() => document.querySelectorAll("#summary li").length === 2, null, { timeout: 30_000 });
  const sumOpts = await panel.evaluate(() => globalThis.__summarizerOpts);
  console.log("summarizer options:", JSON.stringify(sumOpts));
  if (!["de", "en", "es", "fr", "ja"].includes(sumOpts?.outputLanguage)) fail = "the Summarizer was not given an output language";
  const bullets = () => panel.evaluate(() => document.getElementById("summary-box").hidden ? -1 : document.querySelectorAll("#summary li").length);

  // Switch to another tab and back, then reload the page: the extract and summary must survive both.
  const count = () => panel.evaluate(() => document.querySelectorAll("#results li").length);
  const show = (id) => panel.evaluate((i) => globalThis.__pageSkimmer.showTab(i), id);
  const other = await ctx.newPage();
  await other.goto(url.replace("/page.html", "/other.html"), { waitUntil: "load" });
  const otherId = await sw.evaluate(async (u) => (await chrome.tabs.query({ url: u }))[0]?.id, url.replace("/page.html", "/other.html"));
  await show(otherId);
  const onOther = { results: await count(), summary: await bullets(), title: await panel.evaluate(() => document.getElementById("page-title").textContent) };
  await show(tabId);
  const back = { results: await count(), summary: await bullets() };
  await pg.reload({ waitUntil: "load" });
  await show(tabId);
  const afterReload = { results: await count(), summary: await bullets(), highlights: await pg.evaluate(() => [...CSS.highlights.keys()]) };
  // Highlights: Esc on the page hides and shows them; the panel's checkbox turns them off and on.
  const hl = () => pg.evaluate(() => [...CSS.highlights.keys()].length);
  await pg.bringToFront();
  await pg.keyboard.press("Escape"); const escOff = await hl();
  await pg.keyboard.press("Escape"); const escOn = await hl();
  await panel.click("#highlight"); await panel.waitForTimeout(300); const boxOff = await hl();
  await panel.click("#highlight"); await panel.waitForTimeout(300); const boxOn = await hl();
  const highlights = { escOff, escOn, boxOff, boxOn };

  // Close the panel: its highlights go. Open it again: the view comes back from chrome.storage.session.
  await panel.close();
  await pg.waitForTimeout(500);
  highlights.afterClose = await hl();
  panel = await ctx.newPage();
  await panel.goto(`chrome-extension://${id}/sidepanel.html?tab=${tabId}`);
  await panel.waitForFunction((n) => document.querySelectorAll("#results li").length === n, state.picks.length, { timeout: 60_000 }).catch(() => {});
  await panel.waitForTimeout(500);
  const reopened = { results: await count(), summary: await bullets() };
  highlights.reopened = await hl();
  console.log("highlights:", JSON.stringify(highlights));
  if (highlights.escOff !== 0 || !highlights.escOn) fail = "Esc did not hide and show the highlights";
  if (highlights.boxOff !== 0 || !highlights.boxOn) fail = "the Highlight checkbox did not turn highlights off and on";
  if (highlights.afterClose !== 0 || !highlights.reopened) fail = "highlights did not clear when the panel closed, or come back when it opened";
  const switching = { picks: state.picks.length, onOther, back, afterReload, reopened };
  console.log("tab switching:", JSON.stringify(switching));
  if (onOther.results !== 0 || onOther.summary !== -1 || onOther.title !== "Other page") fail = "the other tab showed this page's extract or summary";
  if (back.results !== state.picks.length || back.summary !== 2) fail = "the extract or summary did not survive switching tabs";
  if (afterReload.results !== state.picks.length || afterReload.summary !== 2 || !afterReload.highlights.length) fail = "the extract, summary or highlights did not survive a reload";
  if (reopened.results !== state.picks.length || reopened.summary !== 2) fail = "the extract or summary did not survive closing and reopening the panel";
  // PDFs: print the test page to PDF, serve it, and read it in the panel with pdf.js.
  pdfBytes = await pg.pdf();
  const pdfUrl = url.replace("/page.html", "/doc.pdf");
  const pdfRead = await panel.evaluate(async (u) => {
    const m = await import("./lib/pdf.js");
    const p = await m.readPdf(u);
    return { looksLikePdf: m.looksLikePdf(u), pdf: p.pdf, pages: p.pages, sentences: p.sentences.length, first: p.sentences[0]?.text, pageNo: p.sentences[0]?.pageNo };
  }, pdfUrl);
  // The whole path for a PDF tab: Chrome's viewer can't be scripted, so the panel reads the file and auto-skims it.
  // Headless Chromium may download a PDF rather than show it; then the tab never reaches the address and this is skipped.
  const pdfTab = await sw.evaluate(async (u) => (await chrome.tabs.create({ url: u, active: false })).id, pdfUrl);
  await new Promise((r) => setTimeout(r, 3000));
  const pdfTabUrl = await sw.evaluate(async (i) => (await chrome.tabs.get(i)).url, pdfTab);
  if (pdfTabUrl === pdfUrl) {
    await show(pdfTab);
    await panel.waitForFunction(() => document.querySelectorAll("#results li").length > 0, null, { timeout: 300_000 }).catch(() => {});
    pdfRead.tab = { results: await count(), pageNos: await panel.evaluate(() => document.querySelectorAll("#results .pageno").length),
      status: await panel.evaluate(() => document.getElementById("status").textContent) };
    if (!pdfRead.tab.results || !pdfRead.tab.pageNos) fail = "the PDF tab was not skimmed";
  } else pdfRead.tab = `skipped: the tab shows ${pdfTabUrl}`;
  console.log("pdf:", JSON.stringify(pdfRead));
  if (!pdfRead.looksLikePdf || !pdfRead.pdf || pdfRead.sentences < 3 || pdfRead.pageNo !== 1) fail = "the PDF was not read";
  // The summary check: a paper's abstract and a news story's headline, each sentence with its support on the page.
  const checks = {};
  for (const name of ["paper", "news"]) {
    const t = await ctx.newPage();
    const u = url.replace("/page.html", `/${name}.html`);
    await t.goto(u, { waitUntil: "load" });
    const tid = await sw.evaluate(async (x) => (await chrome.tabs.query({ url: x }))[0]?.id, u);
    await show(tid);
    await panel.waitForFunction(() => document.querySelectorAll("#results li.claim").length > 0, null, { timeout: 60_000 }).catch(() => {});
    checks[name] = await panel.evaluate(() => {
      const { page } = globalThis.__pageSkimmer, v = [...globalThis.__pageSkimmer.views.values()].find((x) => x.page === page);
      const skip = new Set(page.summary?.skip || []);
      return { kind: page.summary?.kind, type: document.getElementById("type").value, claims: v.support?.claims,
        supported: v.support?.rows.map((r) => r.length), leaks: v.support?.rows.flat().filter((x) => skip.has(x.i)).length,
        top: v.support?.rows.map((r) => page.sentences[r[0]?.i]?.text), shown: document.querySelectorAll("#results li.claim").length,
        check: !document.getElementById("check").hidden };
    });
    checks[name].highlights = await t.evaluate(() => [...CSS.highlights.keys()].length);
    if (name === "paper") paperPdf = await t.pdf();
  }
  checks.pdf = await panel.evaluate(async (u) => (await (await import("./lib/pdf.js")).readPdf(u)).summary, url.replace("/page.html", "/paper.pdf"));
  console.log("summary check:", JSON.stringify(checks, null, 1));
  const ok = (c, kind, n) => c.kind === kind && c.claims?.length === n && c.supported.every((x) => x > 0) && !c.leaks && c.shown === n && c.check && c.highlights > 0;
  if (!ok(checks.paper, "abstract", 3)) fail = "the paper's abstract was not checked against the paper";
  if (!ok(checks.news, "headline", 2) || checks.news.type !== "news") fail = "the news story's headline was not checked against the story";
  if (checks.pdf?.kind !== "abstract" || checks.pdf.claims.length !== 3) fail = "the PDF's abstract was not found";
  fs.writeFileSync(out, JSON.stringify({ ...state, skimMs, highlighted, asked, switching, pdfRead, checks }, null, 1));
  console.log(state.status);
  console.log(`type=${state.type} sentences=${state.sentences.length} picks=${state.picks.length} skimMs=${skimMs} highlights=${highlighted.join(",")}`);
  console.log(state.log);
  if (!state.picks.length) fail ??= "no picks";
  if (!highlighted.length) fail ??= "no highlights on the page";
} catch (e) {
  fail = String(e?.message || e);
  if (panel) console.error(await panel.evaluate(() => document.getElementById("status").textContent + "\n" + document.getElementById("log").textContent).catch(() => ""));
} finally {
  await ctx.close();
  server.close();
}
if (fail) { console.error("FAIL:", fail); process.exit(1); }
console.log("PASS");
