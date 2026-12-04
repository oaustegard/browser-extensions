// Drive the Sky Labeler extension in headless Chromium on the live bsky.app (logged out, Discover).
// Bluesky's markup is what breaks this extension, so this check runs against the real site and needs
// the network: bsky.app, public.api.bsky.app and, with --train, austegard.com for the model.
//   node .claude/skills/verify/sky-labeler.mjs [extension-dir] [--train]
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require('playwright')); }
catch { ({ chromium } = require('/opt/node-tools/node_modules/playwright')); }

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const TRAIN = args.includes('--train');
const EXT = resolve(args.find((a) => !a.startsWith('--')) || join(here, '../../../sky-labeler'));
const t0 = Date.now();
const T = () => `${((Date.now() - t0) / 1000).toFixed(0)}s`;
let pass = 0, fail = 0;
function check(name, ok, detail = '') {
  if (ok) pass++; else fail++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}`);
}
const until = async (fn, ms, step = 500) => { const end = Date.now() + ms; for (;;) { const v = await fn().catch(() => null); if (v || Date.now() > end) return v; await new Promise((r) => setTimeout(r, step)); } };

const profile = mkdtempSync(join(tmpdir(), 'skl-verify-'));
const ctx = await chromium.launchPersistentContext(profile, {
  headless: true,
  channel: 'chromium', // full Chromium's new headless mode; the headless shell cannot load extensions
  viewport: { width: 1440, height: 1000 },
  args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, '--no-sandbox',
    // WebGPU on SwiftShader, so the sidebar can load the model and train without a GPU
    '--enable-unsafe-webgpu', '--enable-features=Vulkan', '--use-vulkan=swiftshader', '--use-webgpu-adapter=swiftshader', '--disable-vulkan-surface'],
});
try {
  const page = await ctx.newPage();
  await page.goto('https://bsky.app/', { waitUntil: 'domcontentloaded' });
  await page.getByText('Explore the app').click({ timeout: 20000 }).catch(() => {});   // the logged-out splash
  const sidebar = () => page.frames().find((f) => f.url().startsWith('chrome-extension://'));
  const sb = await until(async () => { const f = sidebar(); return f && (await f.evaluate(() => !!globalThis.__sky)) && f; }, 20000);
  check('sidebar frame loads', !!sb);
  if (!sb) throw new Error('no sidebar');
  const S = (fn, a) => sidebar().evaluate(fn, a);

  const host = await page.evaluate(() => { const h = document.getElementById('skl-host'); return h && { w: Math.round(h.getBoundingClientRect().width), c: h.dataset.collapsed }; });
  check('sidebar is open beside the page', host?.w === 340 && host?.c === '0', JSON.stringify(host));

  const got = await until(() => S(() => { const ps = [...globalThis.__sky.posts.values()]; const r = ps.filter((p) => p.state !== undefined); return r.length >= 10 && { n: ps.length, resolved: r.length, api: r.filter((p) => !p.fromDom && /^at:\/\/did:/.test(p.uri)).length }; }), 30000);
  check('posts found and their text fetched from the AppView', got && got.api >= 0.8 * got.resolved, JSON.stringify(got));

  const rows = await page.evaluate(() => {
    const items = [...document.querySelectorAll('[data-testid^="feedItem-by-"]')].filter((e) => e.getClientRects().length).slice(0, 10);
    return { items: items.length, under: items.filter((it) => { const r = it.querySelector('.skl-row'), b = r?.previousElementSibling; return b?.querySelector('[data-testid="replyBtn"]') && b.querySelector('[data-testid="postDropdownBtn"]'); }).length };
  });
  check('a row sits under each post\'s action bar', rows.items >= 5 && rows.under === rows.items, JSON.stringify(rows));

  // keys: Sentiment is the first label, a choice; 1 answers "positive" and moves on
  await S(() => globalThis.__sky.settings.active = 'sentiment');
  await page.keyboard.press(']'); await page.keyboard.press('[');
  // focus the first post that has text (posts without any are not labelled)
  const f0 = await S(() => { const s = globalThis.__sky, r = s.order.find((r) => s.posts.get(r)?.state); s.goto(r); return r; });
  await until(() => S((f) => globalThis.__sky.focus === f, f0), 5000);
  await page.waitForTimeout(1000);   // let the scroll to it settle
  await page.keyboard.press('1');
  const k1 = await until(() => S((f) => { const s = globalThis.__sky, p = s.posts.get(f), L = s.active(); const c = L.cases.find((x) => x.id === p.uri); return c && s.focus !== f && { gold: c.gold.sentiment, moved: s.focus }; }, f0), 5000);
  check('key 1 answers the focused post and moves focus on', k1?.gold === 'positive', JSON.stringify(k1));
  await page.keyboard.press('k'); await page.waitForTimeout(400); await page.keyboard.press('x');
  const cleared = await until(() => S((f) => { const s = globalThis.__sky, p = s.posts.get(f); return !s.active().cases.some((x) => x.id === p.uri); }, f0), 5000);
  check('k goes back and x clears the answer', !!cleared);

  // a click on a row button answers that post and does not open it
  const url0 = page.url();
  const ref = await page.evaluate(() => { const r = [...document.querySelectorAll('.skl-row')].filter((e) => e.getClientRects().length)[2]; r.querySelector('button[data-o="negative"]').click(); return r.dataset.ref; });
  const clicked = await until(() => S((ref) => { const s = globalThis.__sky, p = s.posts.get(ref); return s.active().cases.find((x) => x.id === p.uri)?.gold.sentiment; }, ref), 5000);
  await page.waitForTimeout(800);
  check('clicking a row button answers without opening the post', clicked === 'negative' && page.url() === url0, `${clicked} ${page.url()}`);

  await page.keyboard.press(']');
  const sw = await until(() => page.evaluate(() => { const t = document.querySelector('.skl-row .skl-tag')?.textContent; return t === 'Sarcasm' && t; }), 5000);
  check('] switches the label the rows answer', sw === 'Sarcasm', String(sw));

  await sidebar().click('#hide');
  const hidden = await until(() => page.evaluate(() => document.getElementById('skl-host').dataset.collapsed === '1' && getComputedStyle(document.querySelector('.skl-row')).display === 'none'), 3000);
  await page.click('#skl-host .skl-open');
  const shown = await until(() => page.evaluate(() => document.getElementById('skl-host').dataset.collapsed === '0'), 3000);
  check('hide and show the sidebar (rows hide with it)', !!hidden && !!shown);

  await page.emulateMedia({ colorScheme: 'dark' });
  const dark = await until(async () => (await page.evaluate(() => document.documentElement.dataset.sklDark)) === '1' && (await S(() => document.documentElement.dataset.theme)) === 'dark', 8000);
  check('follows Bluesky into dark mode', !!dark);
  await page.emulateMedia({ colorScheme: 'light' });

  const before = await S(() => globalThis.__sky.labels().reduce((n, L) => n + L.cases.length, 0));
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.getByText('Explore the app').click({ timeout: 20000 }).catch(() => {});
  const after = await until(async () => { const f = sidebar(); return f && f.evaluate(() => globalThis.__sky?.labels().reduce((n, L) => n + L.cases.length, 0)); }, 20000);
  check('answers survive a reload', before === 1 && after === before, `${before} -> ${after}`);

  // the open post of a thread links only to its counts: its ref comes from the URL
  const thread = await page.evaluate(() => document.querySelector('[data-testid^="feedItem-by-"] a[data-tooltip][href*="/post/"]')?.getAttribute('href'));
  await page.goto('https://bsky.app' + thread, { waitUntil: 'domcontentloaded' });
  const want = thread.replace(/^\/profile\//, '').replace('/post/', '/');
  const anchor = await until(() => page.evaluate((want) => { const it = [...document.querySelectorAll('[data-testid^="postThreadItem-by-"]')].find((e) => e.getAttribute('role') !== 'link'); return it?.querySelector('.skl-row')?.dataset.ref === want && want; }, want), 20000);
  check('a thread\'s open post is recognised', anchor === want, `${want}`);

  if (TRAIN) {
    // head-only training on SwiftShader: about 1.5 min to train and 2 min for the first scores
    await page.goto('https://bsky.app/', { waitUntil: 'domcontentloaded' });
    await page.getByText('Explore the app').click({ timeout: 20000 }).catch(() => {});
    await until(async () => { const f = sidebar(); return f && f.evaluate(() => globalThis.__sky?.posts.size > 12); }, 30000);
    await S(() => { const s = globalThis.__sky; s.settings.fast = true; s.settings.epochs = 3; s.settings.active = 'shitpost'; });
    await page.keyboard.press(']'); await page.keyboard.press('[');
    for (const a of 'nynnynnnynnyn') { await page.keyboard.press(a); await page.waitForTimeout(500); }
    await page.keyboard.press('t');
    const trained = await until(() => S(() => { const L = globalThis.__sky.active(); return !globalThis.__sky.training && (L.spike ? L.stats : document.getElementById('err').textContent && { err: document.getElementById('err').textContent }); }), 300000, 5000);
    check('trains a spike from 13 answers (head only)', trained && !trained.err, `${T()} ${JSON.stringify(trained)}`);
    const scored = await until(() => S(() => [...globalThis.__sky.posts.values()].filter((p) => p.res.shitpost).length >= 8), 300000, 5000);
    const card = await S(() => document.querySelector('#card .opt .p')?.textContent);
    check('the spike scores the posts and the card shows its odds', !!scored && /%$/.test(card ?? ''), `${T()} ${card}`);
  }
} catch (e) {
  fail++; console.log('FAIL', e.message);
} finally {
  await ctx.close();
  rmSync(profile, { recursive: true, force: true });
}
console.log(`${fail ? 'FAILED' : 'OK'}: ${pass}/${pass + fail} in ${T()}`);
process.exit(fail ? 1 : 0);
