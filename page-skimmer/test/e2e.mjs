// End-to-end check in headless Chromium, WebGPU on SwiftShader:
//   node test/e2e.mjs PAGE.html [--out result.json] [--question "..."]
// Serves PAGE.html on localhost, loads the unpacked extension, opens the side panel as a tab pointed at the page,
// waits for the model, skims, asks one question, and writes what came back (sentences, picks, the asked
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
const server = http.createServer((_req, res) => { res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }); res.end(html); });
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
  await panel.waitForFunction(() => !document.getElementById("skim").disabled, null, { timeout: 300_000 });
  const t0 = Date.now();
  await panel.click("#skim");
  await panel.waitForFunction(() => document.querySelectorAll("#results li").length > 0 || /failed/i.test(document.getElementById("status").textContent), null, { timeout: 600_000 });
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
  fs.writeFileSync(out, JSON.stringify({ ...state, skimMs, highlighted, asked }, null, 1));
  console.log(state.status);
  console.log(`type=${state.type} sentences=${state.sentences.length} picks=${state.picks.length} skimMs=${skimMs} highlights=${highlighted.join(",")}`);
  console.log(state.log);
  if (!state.picks.length) fail = "no picks";
  if (!highlighted.length) fail = "no highlights on the page";
} catch (e) {
  fail = String(e?.message || e);
  if (panel) console.error(await panel.evaluate(() => document.getElementById("status").textContent + "\n" + document.getElementById("log").textContent).catch(() => ""));
} finally {
  await ctx.close();
  server.close();
}
if (fail) { console.error("FAIL:", fail); process.exit(1); }
console.log("PASS");
