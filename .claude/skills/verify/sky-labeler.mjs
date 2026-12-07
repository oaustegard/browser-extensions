// Drive the Sky Labeler extension in headless Chromium on the live bsky.app (logged out, Discover).
// Bluesky's markup is what breaks this extension, so this check runs against the real site and needs
// the network: bsky.app, public.api.bsky.app and, with --train, austegard.com for the model.
//   node .claude/skills/verify/sky-labeler.mjs [extension-dir] [--train [--v2 <label file>]]
// --train also trains with LoRA at rank 2 against the shared head (about 10 minutes on a software GPU).
// --v2 imports a published v2 label file (a 90 KB LoRA-only spike naming the shared head, such as
// experiments/sky-labeler-starters/out/v2/sarcasm.label.json) and checks that it scores.
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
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
const V2 = args.includes('--v2') ? resolve(args[args.indexOf('--v2') + 1]) : null;
const EXT = resolve(args.find((a, i) => !a.startsWith('--') && args[i - 1] !== '--v2') || join(here, '../../../sky-labeler'));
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
  // Starters are served from a fixture, not austegard.com, so the run does not depend on what is published.
  // The list is empty until the map step, which then offers a Shitpost starter of 30 teacher answers.
  let offerStarter = false;
  const STARTER_FILE = { format: 'sky-labeler-label', v: 1, spike: null, label: { id: 'shitpost', name: 'Shitpost', type: 'noul',
    instructions: 'Is this Bluesky post a shitpost?',
    criteria: { true: 'A shitpost: deliberately absurd, silly or low-effort, posted for laughs rather than to inform or argue.', false: 'Not a shitpost: the post means to inform, argue, share or connect.' },
    cases: Array.from({ length: 30 }, (_, i) => ({ id: `at://did:plc:verify/app.bsky.feed.post/${i}`, state: `verify post ${i}`, gold: { shitpost: 'false' }, source: 'teacher' })),
    stats: { test: 0.8, nTest: 10, prior: 0.6, nTrain: 30 } } };
  await ctx.route('https://austegard.com/experiments/sky-labeler-starters/out/**', (route) => {
    const u = route.request().url();
    if (u.endsWith('/starters.json')) return route.fulfill({ json: { labels: offerStarter ? [{ id: 'shitpost', file: 'shitpost.label.json', version: 'verify-1', posts: 30, test: 0.8, nTest: 10, prior: 0.6 }] : [] } });
    if (u.endsWith('/shitpost.label.json')) return route.fulfill({ json: STARTER_FILE });
    return route.fulfill({ status: 404 });
  });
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
  const rowN = await page.evaluate(() => { const rs = [...document.querySelectorAll('.skl-row')].filter((e) => e.getClientRects().length && e.querySelector('.skl-g[data-l="sentiment"]')); return rs.length; });
  const ref = await page.evaluate(() => { const r = [...document.querySelectorAll('.skl-row')].filter((e) => e.getClientRects().length && e.querySelector('.skl-g[data-l="sentiment"]'))[2]; r.querySelector('.skl-g[data-l="sentiment"] button[data-c="negative"]').click(); return r.dataset.ref; });
  const clicked = await until(() => S((ref) => { const s = globalThis.__sky, p = s.posts.get(ref); return s.active().cases.find((x) => x.id === p.uri)?.gold.sentiment; }, ref), 5000);
  await page.waitForTimeout(800);
  check('clicking a row button answers without opening the post', clicked === 'negative' && page.url() === url0, `${clicked} ${page.url()} rows=${rowN}`);

  // every label is under the post, and clicks answer any of them on the same post: Sarcasm yes, Topic ai + news
  const rowFor = (ref) => `.skl-row[data-ref="${ref}"]`;
  const groups = await page.evaluate((sel) => [...document.querySelector(sel).querySelectorAll('.skl-g')].map((g) => g.dataset.l), rowFor(ref));
  const goldsOf = (ref) => S((ref) => { const s = globalThis.__sky, p = s.posts.get(ref); return Object.fromEntries(s.labels().map((L) => [L.id, L.cases.find((x) => x.id === p.uri)?.gold[L.id] ?? null])); }, ref);
  const clickIn = (ref, l, c) => page.evaluate(({ sel, l, c }) => { const b = document.querySelector(`${sel} .skl-g[data-l="${l}"] ${c}`); b?.click(); return !!b; }, { sel: rowFor(ref), l, c });
  await clickIn(ref, 'sarcasm', 'button[data-l]');
  await clickIn(ref, 'topic', 'button.skl-more');
  await until(() => page.evaluate((sel) => !!document.querySelector(`${sel} .skl-g[data-l="topic"] button[data-c="news"]`), rowFor(ref)), 3000);
  await clickIn(ref, 'topic', 'button[data-c="ai"]'); await page.waitForTimeout(300);
  await clickIn(ref, 'topic', 'button[data-c="news"]');
  const many = await until(async () => { const g = await goldsOf(ref); return g.sarcasm === 'true' && g.topic && typeof g.topic === 'object' && g; }, 5000);
  const onBtns = await page.evaluate((sel) => [...document.querySelectorAll(`${sel} button.on`)].map((b) => b.dataset.c ?? b.dataset.l), rowFor(ref));
  check('every label shows under a post, and clicks give one post answers to several (Sentiment, Sarcasm, Topic ai + news)',
    ['sentiment', 'sarcasm', 'shitpost', 'topic', 'ragebait'].every((l) => groups.includes(l)) && many?.sentiment === 'negative' && many.topic.ai === 1 && many.topic.news === 1
      && Object.keys(many.topic).length === 2 && (await S(() => globalThis.__sky.active().id)) === 'sentiment',
    `${JSON.stringify(groups)} ${JSON.stringify(many)} on=${JSON.stringify(onBtns)}`);
  // a yes/no label goes yes, no, unanswered; a second click on a multi option takes it out
  await page.waitForTimeout(500);   // the row takes the new answer, so the button's next click is "no"
  await clickIn(ref, 'sarcasm', 'button[data-l]');
  const no = await until(async () => (await goldsOf(ref)).sarcasm === 'false', 3000);
  await page.waitForTimeout(500);
  await clickIn(ref, 'sarcasm', 'button[data-l]');
  await clickIn(ref, 'topic', 'button[data-c="news"]'); await page.waitForTimeout(300);
  await clickIn(ref, 'topic', 'button[data-c="ai"]');
  const back = await until(async () => { const g = await goldsOf(ref); return g.sarcasm === null && g.topic === null && g; }, 5000);
  check('a yes/no label cycles yes, no, unanswered, and a second click takes a topic out', !!no && back?.sentiment === 'negative', JSON.stringify(back));

  await page.keyboard.press(']');
  const sw = await until(() => page.evaluate(() => { const g = document.querySelector('.skl-row .skl-g.act'); return g?.dataset.l === 'sarcasm' && getComputedStyle(g.querySelector('.skl-k')).display !== 'none' && g.dataset.l; }), 5000);
  check('] switches the label the keys answer, marked in the rows', sw === 'sarcasm', String(sw));
  await page.keyboard.press('[');

  // hidden, the sidebar keeps the rows on the page, and a click there still answers
  await sidebar().click('#hide');
  const hidden = await until(() => page.evaluate(() => document.getElementById('skl-host').dataset.collapsed === '1' && getComputedStyle(document.querySelector('.skl-row')).display !== 'none'), 3000);
  const ref2 = await page.evaluate(() => { const r = [...document.querySelectorAll('.skl-row')].filter((e) => e.getClientRects().length && e.querySelector('.skl-g[data-l="ragebait"]'))[3]; r.querySelector('.skl-g[data-l="ragebait"] button').click(); return r.dataset.ref; });
  const rb = await until(async () => (await goldsOf(ref2)).ragebait === 'true', 5000);
  await page.click('#skl-host .skl-open');
  const shown = await until(() => page.evaluate(() => document.getElementById('skl-host').dataset.collapsed === '0'), 3000);
  check('hide and show the sidebar; the rows stay, and answer, while it is hidden', !!hidden && !!rb && !!shown, `hidden=${!!hidden} answered=${!!rb} shown=${!!shown}`);

  // import merges a saved file into a label you have: yours stays where you both answered, the rest comes in;
  // a second file in the same pick adds a new label
  const rbUri = await S((r) => globalThis.__sky.posts.get(r).uri, ref2);
  const fake = (i) => `at://did:plc:verify/app.bsky.feed.post/m${i}`;
  const rbFile = { format: 'sky-labeler-label', v: 2, spike: null, label: { id: 'ragebait', name: 'Rage bait', type: 'noul', instructions: 'saved', criteria: { true: 'yes', false: 'no' },
    cases: [{ id: rbUri, state: 'x', gold: { ragebait: 'false' } }, { id: fake(1), state: 'one', gold: { ragebait: 'true' } }, { id: fake(2), state: 'two', gold: { ragebait: 'false' }, split: 'test' },
      { id: fake(3), state: 'three', gold: { ragebait: 'false' }, source: 'teacher' }, { id: rbUri, state: 'x', gold: { ragebait: 'false' }, source: 'teacher' }, { id: fake(4), state: 'four', gold: { ragebait: 'maybe' } }] } };
  const newFile = { format: 'sky-labeler-label', v: 2, spike: null, label: { id: 'mergecheck', name: 'Merge check', type: 'noul', instructions: 'Is this a test?', criteria: { true: 'yes', false: 'no' },
    cases: [{ id: fake(5), state: 'five', gold: { mergecheck: 'true' } }] } };
  const f1 = join(profile, 'ragebait.label.json'), f2 = join(profile, 'mergecheck.label.json');
  writeFileSync(f1, JSON.stringify(rbFile)); writeFileSync(f2, JSON.stringify(newFile));
  await sidebar().setInputFiles('#importFile', [f1, f2]);
  const asked = await until(() => S(() => document.getElementById('askDlg').open && [...document.querySelectorAll('#askBtns button')].map((b) => b.value).join()), 5000);
  await sidebar().click('#askBtns button[value="merge"]');
  const merged = await until(() => S((u) => { const s = globalThis.__sky, L = s.labels().find((x) => x.id === 'ragebait'), N = s.labels().find((x) => x.id === 'mergecheck');
    if (!N) return null;
    const by = (id) => L.cases.find((c) => c.id === id);
    return { mine: by(u)?.gold.ragebait, mineSrc: by(u)?.source ?? null, own: L.cases.filter((c) => c.source !== 'teacher').length, teacher: L.cases.filter((c) => c.source === 'teacher').length,
      held: by('at://did:plc:verify/app.bsky.feed.post/m2')?.split ?? null, skipped: !by('at://did:plc:verify/app.bsky.feed.post/m4'), newSince: L.newSince, wording: L.instructions,
      other: N.cases.length, note: document.querySelector('#panel .stats')?.textContent };
  }, rbUri), 8000);
  check('import merges a saved label into yours and adds a new one from the same pick', asked === 'no,merge,replace' && merged?.mine === 'true' && !merged.mineSrc && merged.own === 3 && merged.teacher === 1
    && merged.held === 'test' && merged.skipped && merged.newSince >= 16 && merged.wording !== 'saved' && merged.other === 1 && /merged 2 answers and 1 starter answer/.test(merged.note),
    `${asked} ${JSON.stringify(merged)}`);

  await page.emulateMedia({ colorScheme: 'dark' });
  const dark = await until(async () => (await page.evaluate(() => document.documentElement.dataset.sklDark)) === '1' && (await S(() => document.documentElement.dataset.theme)) === 'dark', 8000);
  check('follows Bluesky into dark mode', !!dark);
  await page.emulateMedia({ colorScheme: 'light' });

  // a Topic label still worded as the first template (one topic per post, tech included AI) takes the current wording on load
  await S(() => new Promise((res, rej) => {
    const L = structuredClone(globalThis.__sky.labels().find((x) => x.id === 'topic'));
    delete L.multi;
    L.instructions = 'What is this Bluesky post mainly about?';
    L.criteria = { politics: 'Politics, government, elections, policy or activism.', news: 'Current events, disasters, crime or business that are not mainly political.',
      tech: 'Software, AI, gadgets or the internet.', science: 'Science, medicine, nature, space or research.',
      culture: 'Books, film, TV, music, games, art or fandom.', sports: 'Sports, fitness or the outdoors.',
      personal: "The author's own life: family, work, health, pets, food or a day out.", humor: 'Jokes, memes or wordplay with no other main subject.',
      bluesky: 'Bluesky itself, other social media, or the people on it.', other: 'None of the above.' };
    const r = indexedDB.open('sky-labeler', 1);
    r.onsuccess = () => { const t = r.result.transaction('labels', 'readwrite'); t.objectStore('labels').put(L); t.oncomplete = res; t.onerror = rej; };
  }));
  const before = await S(() => globalThis.__sky.labels().reduce((n, L) => n + L.cases.length, 0));
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.getByText('Explore the app').click({ timeout: 20000 }).catch(() => {});
  const after = await until(async () => { const f = sidebar(); return f && f.evaluate(() => globalThis.__sky?.labels().reduce((n, L) => n + L.cases.length, 0)); }, 20000);
  check('answers survive a reload', before >= 5 && after === before, `${before} -> ${after}`);
  const topic = await until(() => sidebar().evaluate(() => { const L = globalThis.__sky?.labels().find((x) => x.id === 'topic'); return L && { opts: Object.keys(L.criteria), multi: L.multi }; }), 10000);
  check('an old Topic label gains AI and Business and takes several topics a post', topic?.opts[2] === 'ai' && topic.opts.includes('business') && topic.opts.length === 12 && topic.multi === true, JSON.stringify(topic));

  // the open post of a thread links only to its counts: its ref comes from the URL
  const thread = await page.evaluate(() => document.querySelector('[data-testid^="feedItem-by-"] a[data-tooltip][href*="/post/"]')?.getAttribute('href'));
  await page.goto('https://bsky.app' + thread, { waitUntil: 'domcontentloaded' });
  const want = thread.replace(/^\/profile\//, '').replace('/post/', '/');
  const anchor = await until(() => page.evaluate((want) => { const it = [...document.querySelectorAll('[data-testid^="postThreadItem-by-"]')].find((e) => e.getAttribute('role') !== 'link'); return it?.querySelector('.skl-row')?.dataset.ref === want && want; }, want), 20000);
  check('a thread\'s open post is recognised', anchor === want, `${want}`);

  // m on a post opens the thread map in a new tab; an answer given there reaches the sidebar
  await until(() => S((want) => { const s = globalThis.__sky; const r = s.order.find((r) => r.toLowerCase() === want.toLowerCase()); if (r && s.posts.get(r)?.uri) { s.goto(r); return true; } }, want), 15000);
  await page.waitForTimeout(500);
  const rootUri = await S(() => { const p = globalThis.__sky.posts.get(globalThis.__sky.focus); return p?.root ?? p?.uri; });
  const [mapPage] = await Promise.all([ctx.waitForEvent('page', { timeout: 15000 }).catch(() => null), page.keyboard.press('m')]);
  const M = (fn, a) => mapPage.evaluate(fn, a);
  const loaded = mapPage && await until(() => M(() => globalThis.__map?.G && { n: globalThis.__map.G.nodes.length, root: globalThis.__map.G.root, convs: globalThis.__map.G.convs.length }), 120000, 1000);
  check('m opens the thread map on the post\'s thread', loaded?.n >= 1 && loaded.root === rootUri && /\/map\.html\?uri=/.test(mapPage.url()), `${T()} ${JSON.stringify(loaded)} ${rootUri}`);
  if (loaded?.n >= 1) {
    const drawnDots = await M(() => { const c = document.getElementById('map'), x = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; let k = 0; for (let i = 3; i < x.length; i += 16) if (x[i]) k++; return k; });
    check('the map draws its dots', drawnDots > 50, `${drawnDots} painted samples`);
    await M(() => globalThis.__map.settings.hideNoAuth = false);
    const pick = await M(() => { const m = globalThis.__map, n = m.G.nodes.find((n) => n.state); m.select(n.i); return n.uri; });
    await mapPage.keyboard.press('1');
    const mapGold = await until(() => M((u) => globalThis.__map.labels().find((L) => L.id === globalThis.__map.colorId)?.cases.find((c) => c.id === u)?.gold, pick), 5000);
    const color = await M(() => globalThis.__map.colorId);
    const synced = await until(() => S(({ u, color }) => globalThis.__sky.labels().find((L) => L.id === color)?.cases.some((c) => c.id === u), { u: pick, color }), 8000);
    check('an answer in the map is saved and reaches the sidebar', !!mapGold && !!synced, `${color} ${JSON.stringify(mapGold)} synced=${!!synced}`);
    const moved = await M((u) => { const m = globalThis.__map; return m.sel >= 0 && m.G.nodes[m.sel].uri !== u; }, pick);
    check('answering moves on to the next post to answer', !!moved || loaded.n < 3);
    const q = await M(() => { const n = globalThis.__map.G.nodes[0]; return n.handle.slice(0, 6); });
    await mapPage.fill('#search', q);
    const found = await until(() => M(() => document.getElementById('searchN').textContent), 3000);
    await mapPage.fill('#search', '');
    const tl = await mapPage.locator('#tl').boundingBox();
    await mapPage.mouse.click(tl.x + 3, tl.y + tl.height / 2);
    const cut = await until(() => M(() => { const t = document.getElementById('tally').textContent; return /Up to the time picked/.test(t) && { cut: globalThis.__map.cut, tally: t }; }), 3000) || {};
    await mapPage.keyboard.press('Escape');
    check('search finds the first post\'s author and the timeline cuts the map', /found/.test(found ?? '') && cut.cut < Infinity, `${found}; ${JSON.stringify(cut)}`);

    // Topic takes several options a post: 3 then 2 answers ai and news and stays on the post; 2 again takes news out
    await mapPage.selectOption('#colorBy', 'topic');
    const tp = await M(() => { const m = globalThis.__map, L = m.labels().find((x) => x.id === 'topic'), done = new Set(L.cases.map((c) => c.id));
      const n = m.G.nodes.find((n) => n.state && !done.has(n.uri)); m.select(n.i); return n?.uri; });
    const goldT = (u) => M((u) => globalThis.__map.labels().find((L) => L.id === 'topic').cases.find((c) => c.id === u)?.gold?.topic ?? null, u);
    await mapPage.keyboard.press('3'); await mapPage.keyboard.press('2');
    const both = await until(async () => { const g = await goldT(tp); return g && typeof g === 'object' && g; }, 3000);
    const stayed = await M((u) => globalThis.__map.G.nodes[globalThis.__map.sel]?.uri === u, tp);
    const leg = await until(() => M(() => { const n = (o) => +document.querySelector(`.leg[data-f="${o}"] .n`)?.textContent.replace(/,/g, ''); return n('ai') >= 1 && n('news') >= 1 && { ai: n('ai'), news: n('news') }; }), 3000);
    await mapPage.keyboard.press('2');
    const one = await until(async () => { const g = await goldT(tp); return g === 'ai' && g; }, 3000);
    check('a Topic answer takes two topics, counts under both, and drops one on a second press',
      both?.ai === 1 && both?.news === 1 && Object.keys(both).length === 2 && stayed && !!leg && one === 'ai', `${JSON.stringify(both)} stayed=${stayed} ${JSON.stringify(leg)} then ${one}`);
    await mapPage.keyboard.press('x');

    // the Starter button adds the teacher's answers and keeps yours; they train but are not shown as yours
    offerStarter = true;
    await mapPage.reload({ waitUntil: 'domcontentloaded' });
    await until(() => M(() => globalThis.__map?.G), 60000);
    await mapPage.selectOption('#colorBy', 'shitpost');
    const btn = await until(() => M(() => !document.getElementById('starterBtn').hidden), 8000);
    await M(() => { const m = globalThis.__map, n = m.G.nodes.find((n) => n.state); m.select(n.i); });
    await mapPage.keyboard.press('y');   // one answer of your own, which the starter must keep
    await until(() => M(() => globalThis.__map.labels().find((L) => L.id === 'shitpost').cases.length > 0), 3000);
    const own0 = await M(() => globalThis.__map.labels().find((L) => L.id === 'shitpost').cases.filter((c) => c.source !== 'teacher').length);
    mapPage.once('dialog', (d) => d.accept());
    await mapPage.click('#starterBtn');
    const st = await until(() => M(() => { const L = globalThis.__map.labels().find((x) => x.id === 'shitpost'); const t = L.cases.filter((c) => c.source === 'teacher');
      return t.length && { teacher: t.length, own: L.cases.length - t.length, version: L.starter?.version, held: t.some((c) => c.split), status: document.getElementById('labelState').textContent, hidden: document.getElementById('starterBtn').hidden }; }), 8000);
    const sideSees = await until(() => S(() => { const L = globalThis.__sky.labels().find((x) => x.id === 'shitpost'); return L.cases.some((c) => c.source === 'teacher') && document.querySelector('.tab[data-id="shitpost"] .n')?.textContent; }), 8000);
    check('the Starter button adds teacher answers, keeps yours, and the sidebar counts only yours', !!btn && st?.teacher === 30 && own0 === 1 && st.own === own0 && st.version === 'verify-1' && !st.held && st.hidden && /plus 30 from the starter|train/i.test(st.status) && sideSees === String(own0),
      `button=${!!btn} ${JSON.stringify(st)} sidebar tab=${sideSees} own before=${own0}`);
  }

  if (TRAIN) {
    // head-only training on SwiftShader: Shitpost holds the Starter step's 30 teacher answers too, so it encodes
    // 43 posts at about 6 s each (5 min) before it trains, then 2 min for the first scores
    await page.goto('https://bsky.app/', { waitUntil: 'domcontentloaded' });
    await page.getByText('Explore the app').click({ timeout: 20000 }).catch(() => {});
    await until(async () => { const f = sidebar(); return f && f.evaluate(() => globalThis.__sky?.posts.size > 12); }, 30000);
    await S(() => { const s = globalThis.__sky; s.settings.fast = true; s.settings.epochs = 3; s.settings.active = 'shitpost'; });
    await page.keyboard.press(']'); await page.keyboard.press('[');
    for (const a of 'nynnynnnynnyn') { await page.keyboard.press(a); await page.waitForTimeout(500); }
    await page.keyboard.press('t');
    const trained = await until(() => S(() => { const L = globalThis.__sky.active(); return !globalThis.__sky.training && (L.spike ? L.stats : document.getElementById('err').textContent && { err: document.getElementById('err').textContent }); }), 900000, 5000);
    check('trains a spike from 13 answers (head only)', trained && !trained.err, `${T()} ${JSON.stringify(trained)}`);
    if (!trained || trained.err) {   // what the sidebar was doing: its training phase and the end of its log
      const diag = await S(async () => { const { LOG } = await import('./core.js'); return { training: globalThis.__sky.training && { ...globalThis.__sky.training, L: globalThis.__sky.training.L?.id }, log: LOG.slice(-25) }; }).catch((e) => ({ diagError: String(e) }));
      console.log(JSON.stringify(diag, null, 1));
    }
    const scored = await until(() => S(() => [...globalThis.__sky.posts.values()].filter((p) => p.res.shitpost).length >= 8), 300000, 5000);
    const card = await S(() => document.querySelector('#card .opt .p')?.textContent);
    check('the spike scores the posts and the card shows its odds', !!scored && /%$/.test(card ?? ''), `${T()} ${card}`);

    // Topic trains on answers of one topic and of two (an even split), and scores its held-out posts itself
    const nT = await S(() => { const s = globalThis.__sky; s.settings.active = 'topic';
      const sets = [['personal'], ['politics', 'news'], ['humor'], ['culture'], ['ai', 'tech'], ['bluesky'], ['personal'], ['politics'], ['sports'], ['news', 'business'], ['humor', 'bluesky'], ['other'], ['science'], ['culture', 'humor']];
      const L = s.active(), ps = [...s.posts.values()].filter((p) => p.state && p.uri && !L.cases.some((c) => c.id === p.uri)).slice(0, sets.length);
      ps.forEach((p, i) => s.setLabel(p, sets[i])); s.queueTrain(L); return ps.length; });
    const topicT = await until(() => S(() => { const L = globalThis.__sky.active(); return !globalThis.__sky.training && L.id === 'topic' && (L.spike ? { ...L.stats, multiGold: L.cases.filter((c) => typeof c.gold.topic === 'object').length } : document.getElementById('err').textContent && { err: document.getElementById('err').textContent }); }), 900000, 5000);
    check('Topic trains on answers with two topics and scores its held-out posts', nT >= 10 && topicT && !topicT.err && topicT.multiGold >= 3 && typeof topicT.test === 'number' && topicT.nTest >= 1, `${T()} ${nT} answers ${JSON.stringify(topicT)}`);

    // LoRA at rank 2 against the frozen shared head: the label keeps only its LoRA, 89,600 bytes
    const nS = await S(() => { const s = globalThis.__sky; s.settings.fast = false; s.settings.epochs = 2; s.settings.active = 'sarcasm';
      const L = s.active(), ps = [...s.posts.values()].filter((p) => p.state && p.uri && !L.cases.some((c) => c.id === p.uri)).slice(0, 12);
      ps.forEach((p, i) => s.setLabel(p, i % 3 === 0 ? 'true' : 'false')); s.queueTrain(L); return ps.length; });
    const lora = await until(() => S(() => { const L = globalThis.__sky.active(); return !globalThis.__sky.training && L.id === 'sarcasm' && (L.spike ? { mode: L.stats.mode, shared: L.spike.sm.sharedHead, ownHead: !!L.spike.sm.head, bytes: L.spike.bytes.length, test: L.stats.test, ms: L.stats.ms } : document.getElementById('err').textContent && { err: document.getElementById('err').textContent }); }), 900000, 5000);
    check('LoRA trains at rank 2 against the shared head and stores 89,600 bytes', nS >= 10 && lora && !lora.err && lora.shared === 'sky-head-v1' && !lora.ownHead && lora.bytes === 89600 && lora.mode === 'LoRA, shared head', `${T()} ${JSON.stringify(lora)}`);
    const scoredS = await until(() => S(() => [...globalThis.__sky.posts.values()].filter((p) => p.res.sarcasm?.v === globalThis.__sky.active().ver).length >= 8), 300000, 5000);
    check('the LoRA-only spike scores with the shared head attached', !!scoredS, T());

    if (V2) {
      // a v2 label file imports with its LoRA-only spike and scores; renamed so it does not replace a label
      const j = JSON.parse(readFileSync(V2, 'utf8'));
      j.label.id = 'v2check'; j.label.name = 'V2 check'; j.label.pos = 99;
      const tmp = join(profile, 'v2check.label.json');
      writeFileSync(tmp, JSON.stringify(j));
      await sidebar().setInputFiles('#importFile', tmp);
      const imp = await until(() => S(() => { const L = globalThis.__sky.labels().find((x) => x.id === 'v2check'); return L?.spike && { shared: L.spike.sm.sharedHead, ownHead: !!L.spike.sm.head, bytes: L.spike.bytes.length }; }), 10000);
      const scoredV = await until(() => S(() => [...globalThis.__sky.posts.values()].filter((p) => p.res.v2check).length >= 8), 300000, 5000);
      check('a v2 label file imports its 90 KB spike and scores', imp?.shared === 'sky-head-v1' && !imp.ownHead && imp.bytes === 89600 && !!scoredV, `${T()} ${JSON.stringify(imp)} scored=${!!scoredV}`);
    }
  }
} catch (e) {
  fail++; console.log('FAIL', e.message);
} finally {
  await ctx.close();
  rmSync(profile, { recursive: true, force: true });
}
console.log(`${fail ? 'FAILED' : 'OK'}: ${pass}/${pass + fail} in ${T()}`);
process.exit(fail ? 1 : 0);
