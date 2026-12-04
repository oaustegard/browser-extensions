// End-to-end test: loads the extension into Chromium (Playwright) and serves three local
// HTTPS sites, each restricted to one TLS key-exchange group:
//   A  https://localhost:8443   X25519MLKEM768 (post-quantum); its page loads an image from B and frames C
//   B  https://127.0.0.1:8444   X25519 (classical)
//   C  https://127.0.0.1:8445   X25519MLKEM768
// Run: node test/e2e.mjs   (needs Node linked against OpenSSL >= 3.5 for ML-KEM, and openssl on PATH)
import https from "node:https";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");

const here = path.dirname(fileURLToPath(import.meta.url));
const extDir = path.resolve(here, "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pqc-inspector-e2e-"));
execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes",
  "-keyout", `${tmp}/key.pem`, "-out", `${tmp}/cert.pem`, "-days", "2", "-subj", "/CN=localhost",
  "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1"], { stdio: "ignore" });
const key = fs.readFileSync(`${tmp}/key.pem`);
const cert = fs.readFileSync(`${tmp}/cert.pem`);

const hits = []; // { server, method, path, cookie }
const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"/>';
const routes = {
  A: (req, res) => {
    if (req.url.startsWith("/pixel")) return res.writeHead(200, { "content-type": "image/svg+xml" }).end(svg);
    res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><title>A</title>
      <img id="same" src="/pixel.svg"><img id="classical" src="https://127.0.0.1:8444/pixel.svg">
      <iframe src="https://127.0.0.1:8445/frame"></iframe>`);
  },
  B: (req, res) => {
    if (req.url.startsWith("/pixel")) return res.writeHead(200, { "content-type": "image/svg+xml" }).end(svg);
    res.writeHead(200, { "content-type": "text/html", "set-cookie": "sid=secret; Secure; SameSite=None" })
      .end("<!doctype html><title>B</title><h1>classical</h1>");
  },
  C: (req, res) => res.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><title>C</title>"),
};
const servers = [["A", 8443, "X25519MLKEM768"], ["B", 8444, "X25519"], ["C", 8445, "X25519MLKEM768"]].map(([name, port, curve]) =>
  https.createServer({ key, cert, ecdhCurve: curve }, (req, res) => {
    hits.push({ server: name, method: req.method, path: req.url, cookie: req.headers.cookie || "" });
    routes[name](req, res);
  }).listen(port));

const results = [];
function check(name, ok, detail = "") {
  results.push(ok);
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}
const got = (server, prefix, method = "GET") => hits.filter((h) => h.server === server && h.method === method && h.path.startsWith(prefix));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const ctx = await chromium.launchPersistentContext(path.join(tmp, "profile"), {
  channel: "chromium",
  headless: true,
  args: ["--ignore-certificate-errors", `--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`],
});
try {
  let [sw] = ctx.serviceWorkers();
  if (!sw) sw = await ctx.waitForEvent("serviceworker");
  const extId = new URL(sw.url()).host;
  const store = (patch) => sw.evaluate((p) => chrome.storage.local.set(p), patch);
  await store({ exemptLocal: false }); // the test servers are on localhost
  await sleep(200);

  const page = await ctx.newPage();
  const tabIdOf = (p) => sw.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u)?.id, p.url());
  // Opens the popup in a tab of its own, pointed at the tab under test.
  async function popupFor(p) {
    const id = await tabIdOf(p);
    const pop = await ctx.newPage();
    await pop.goto(`chrome-extension://${extId}/popup.html?tab=${id}`);
    return pop;
  }
  const lists = () => sw.evaluate(() => chrome.storage.local.get(["blocked", "allowed"]));

  // 1. Browsing alone touches nothing: no probes, nothing blocked.
  await page.goto("https://localhost:8443/", { waitUntil: "load" });
  check("a page with a classical image loads untouched", got("B", "/pixel.svg").length === 1);
  check("nothing is probed while browsing", hits.filter((h) => h.method === "HEAD").length === 0);

  // 2. Opening the popup checks the page's servers and lists them.
  let pop = await popupFor(page);
  await pop.waitForFunction(() => /server\(s\)/.test(document.getElementById("note").textContent), null, { timeout: 15000 }).catch(() => {});
  const rows = await pop.$$eval("#origins tr", (trs) => trs.map((tr) => tr.innerText.replace(/\s+/g, " ")));
  check("the popup lists the page's three servers", rows.length === 3, rows.join(" | "));
  check("the page's server is post-quantum", rows.some((r) => r.startsWith("localhost:8443 (page)") && r.includes("PQC · X25519MLKEM768")));
  check("the image server is not", rows.some((r) => r.startsWith("127.0.0.1:8444") && r.includes("not PQC · X25519")));
  check("the probes carried no cookies", hits.filter((h) => h.method === "HEAD").length >= 3 && hits.filter((h) => h.method === "HEAD").every((h) => h.cookie === ""));
  await sleep(1500);
  const st = await pop.evaluate((id) => chrome.runtime.sendMessage({ type: "status", tabId: id }), await tabIdOf(page));
  check("the debugger is detached after the check", st.debuggerAttached === false);

  // 3. "Block non-PQC requests on this site" stops the classical image on reload.
  await pop.click("text=Block non-PQC requests on this site");
  await sleep(800);
  await page.reload({ waitUntil: "load" });
  await sleep(300);
  check("with non-PQC requests blocked, the classical image is not requested", got("B", "/pixel.svg").length === 1,
    `${got("B", "/pixel.svg").length} image request(s) reached B in total`);
  check("the PQC frame still loads", got("C", "/frame").length >= 2);
  await pop.close().catch(() => {});

  // 3b. "Allow non-PQC requests on this site" lets the image through again.
  let imgBefore = got("B", "/pixel.svg").length;
  pop = await popupFor(page);
  await pop.click("text=Allow non-PQC requests on this site");
  await sleep(800);
  await page.reload({ waitUntil: "load" });
  await sleep(300);
  check("allowing non-PQC requests lets the classical image load again", got("B", "/pixel.svg").length > imgBefore);
  await pop.close().catch(() => {});

  // 4. Block a classical site: later visits never reach it.
  await page.goto("https://127.0.0.1:8444/secret");
  pop = await popupFor(page);
  await pop.waitForFunction(() => document.getElementById("verdict").textContent.includes("Not post-quantum"), null, { timeout: 15000 }).catch(() => {});
  check("the popup reports the classical site", (await pop.textContent("#verdict")).includes("Not post-quantum"));
  await pop.click("text=Block this site");
  await page.waitForURL(/blocked\.html/, { timeout: 5000 }).catch(() => {});
  check("blocking reloads the tab into the block page", page.url().startsWith(`chrome-extension://${extId}/blocked.html?url=https://127.0.0.1:8444/secret`), page.url().slice(0, 90));
  await page.goto("https://127.0.0.1:8444/other").catch(() => {});
  await page.waitForURL(/blocked\.html/, { timeout: 5000 }).catch(() => {});
  check("a later visit is blocked before the request", page.url().includes("blocked.html") && got("B", "/other").length === 0);
  check("the block page shows the last check", (await page.textContent("#reason")).includes("Classical key exchange"));

  // 5. Unblock and reload from the block page.
  await page.click("#unblock");
  await page.waitForURL("https://127.0.0.1:8444/other", { timeout: 5000 }).catch(() => {});
  check("unblocking reloads the site", page.url() === "https://127.0.0.1:8444/other" && got("B", "/other").length === 1, page.url().slice(0, 80));
  const after = await lists();
  check("unblocking moves the site to the allowed list", !after.blocked["127.0.0.1"] && !!after.allowed["127.0.0.1"]);

  // 6. Learning: with automatic checking and blocking on, a classical site is blocked on the next visit.
  await store({ allowed: {}, blocked: {}, strictSites: {}, verdicts: {}, autoInspect: true, autoBlock: true });
  await sleep(300);
  const headsBefore = hits.filter((h) => h.method === "HEAD").length;
  await page.goto("https://127.0.0.1:8444/first-visit");
  await sleep(4500); // the automatic check runs two seconds after the last new server
  check("automatic checking probes the visited site", hits.filter((h) => h.method === "HEAD").length > headsBefore);
  await page.goto("https://127.0.0.1:8444/second-visit").catch(() => {});
  await page.waitForURL(/blocked\.html/, { timeout: 5000 }).catch(() => {});
  check("automatic blocking adds a classical site to the block list", page.url().includes("blocked.html") && got("B", "/second-visit").length === 0, page.url().slice(0, 80));
  await page.goto("https://localhost:8443/", { waitUntil: "load" }).catch(() => {});
  await sleep(4500);
  await page.goto("https://localhost:8443/again", { waitUntil: "load" }).catch(() => {});
  check("automatic blocking leaves a PQC site alone", page.url() === "https://localhost:8443/again", page.url().slice(0, 80));
  const auto = await lists();
  check("the classical image server joined the block list too", !!auto.blocked["127.0.0.1"] && !auto.blocked["localhost"], Object.keys(auto.blocked).join(","));
  check("the block list records the sites that used the server", !!auto.blocked["127.0.0.1"]?.sites?.localhost, JSON.stringify(auto.blocked["127.0.0.1"]?.sites));

  // 7. The popup lists only the blocked servers seen on this site, and allowing the site unblocks them here.
  await store({ blocked: { ...auto.blocked, "elsewhere.example": { since: "2026-01-01", reason: "test", sites: { "other.example": true } } } });
  await sleep(300);
  imgBefore = got("B", "/pixel.svg").length;
  await page.reload({ waitUntil: "load" });
  await sleep(300);
  check("the auto-blocked image server is blocked on the PQC site", got("B", "/pixel.svg").length === imgBefore);
  pop = await popupFor(page);
  await pop.waitForFunction(() => document.querySelectorAll("#here li span").length > 0, null, { timeout: 5000 }).catch(() => {});
  const here = await pop.$$eval("#here li span", (ss) => ss.map((x) => x.textContent));
  check("the popup lists only the blocked servers seen on this site", here.length === 1 && here[0] === "127.0.0.1", here.join(","));
  await pop.click("text=Allow non-PQC requests on this site");
  await sleep(800);
  await page.reload({ waitUntil: "load" });
  await sleep(300);
  check("allowing the site lets the auto-blocked image load there", got("B", "/pixel.svg").length > imgBefore);
  const final = await lists();
  check("allowing the site leaves the server on the block list", !!final.blocked["127.0.0.1"] && !!final.allowed["localhost"]);
  await pop.close().catch(() => {});

  const log = await sw.evaluate(() => chrome.storage.session.get("log"));
  const errors = (log.log || []).filter((l) => l.kind === "error");
  check("no errors in the extension's log", errors.length === 0, JSON.stringify(errors).slice(0, 300));
} catch (e) {
  results.push(false);
  console.log("ERROR", e.message.split("\n")[0]);
} finally {
  await ctx.close();
  servers.forEach((s) => s.close());
}
const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
