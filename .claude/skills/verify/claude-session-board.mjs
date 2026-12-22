// Drive Claude Session Board in headless Chromium against a stubbed claude.ai.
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
const EXT = resolve(process.argv[2] || join(here, '../../../claude-session-board'));
const SHOT = process.env.SHOT; // optional path for a screenshot

const s = (id, title, status_bucket, extra = {}) => ({
  id: 'cse_' + id, title, status_bucket, status: 'active', connection_status: 'connected', unread: false,
  updated_at: new Date(Date.now() - 6e5).toISOString(), last_event_at: new Date(Date.now() - 6e5).toISOString(),
  status_line: 'line for ' + title, tags: ['config:x'], external_metadata: { post_turn_summary: { needs_action: '' } },
  config: { sources: [{ url: 'https://github.com/acme/widgets' }] }, ...extra });
const PAGE1 = [
  s('a', 'Blocked one', 'blocked', { external_metadata: { post_turn_summary: { needs_action: 'Pick a <b>name</b>' } } }),
  s('b', 'Failed one', 'failed'),
  s('c', 'Working one', 'working'),
  s('d', 'Lost one', 'working', { connection_status: 'disconnected' }),
];
const PAGE2 = [
  s('e', 'Review one', 'review_ready', { tags: ['ui'], unread: true }),
  s('f', 'Done one', 'completed', { connection_status: 'disconnected' }),
  s('g', 'Novel one', 'some_new_state'),
];
const ARCHIVED = [s('h', 'Archived one', 'completed', { status: 'archived' }), s('a', 'Blocked one', 'blocked', { status: 'archived' })];

const ORGS = [
  { uuid: 'org-api', name: 'API only', capabilities: ['api'] },
  { uuid: 'org-home', name: 'Home', capabilities: ['chat'] },
  { uuid: 'org-work', name: 'Work', capabilities: ['chat', 'raven'] },
];
let mode = 'ok', tabHits = 0, slowHome = false;
const checks = [];
const check = (name, ok, got) => { checks.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ': ' + JSON.stringify(got)}`); };

const profile = mkdtempSync(join(tmpdir(), 'csb-verify-'));
const ctx = await chromium.launchPersistentContext(profile, {
  headless: true, channel: 'chromium', viewport: { width: 1300, height: 700 },
  args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, '--no-sandbox', '--host-resolver-rules=MAP claude.ai ~NOTFOUND'],
});
try {
  await ctx.route('https://claude.ai/**', async route => {
    const req = route.request(), url = new URL(req.url());
    const json = (status, body) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (url.pathname === '/api/organizations') return json(200, ORGS);
    if (url.pathname !== '/v1/code/sessions') return route.fulfill({ contentType: 'text/html', body: '<title>Claude</title>stub' });
    const fromTab = req.frame().url().startsWith('https://claude.ai/');
    if (fromTab) tabHits++;
    if (mode === '401') return json(401, { error: { message: 'no' } });
    if (mode === 'refuse' && !fromTab) return route.fulfill({ status: 403, contentType: 'text/html', body: '<html>challenge</html>' });
    if (mode === 'shape') return json(200, { sessions: [] });
    if (req.headers()['anthropic-version'] !== '2023-06-01') return json(400, { error: { message: 'anthropic-version: header is required' } });
    const org = req.headers()['x-organization-uuid'];
    if (org === 'org-work') return json(200, { data: [s('w', 'Work thing', 'working')] });
    if (org !== 'org-home') return json(400, { error: { message: 'wrong organization ' + org } });
    if (slowHome) await new Promise(r => setTimeout(r, 700));
    if (url.searchParams.get('statuses') === 'archived') return json(200, { data: ARCHIVED, next_cursor: 'more' });
    return url.searchParams.get('cursor') === 'p2' ? json(200, { data: PAGE2 }) : json(200, { data: PAGE1, next_cursor: 'p2' });
  });
  let [sw] = ctx.serviceWorkers();
  if (!sw) sw = await ctx.waitForEvent('serviceworker', { timeout: 10000 });
  const claude = await ctx.newPage();
  await claude.goto('https://claude.ai/code');

  const opened = ctx.waitForEvent('page');
  await sw.evaluate(() => chrome.action.onClicked.dispatch({}));
  const page = await opened;
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.waitForSelector('#board li a');
  const titles = id => page.$$eval(`#${id} li a`, as => as.map(a => a.textContent).sort());
  const status = () => page.textContent('#status');
  const again = async () => { await page.click('#refresh'); await page.waitForFunction(() => !document.getElementById('refresh').disabled); };

  const win = await page.evaluate(async () => (await chrome.windows.getCurrent()).type);
  check('opens in its own window', win === 'popup', win);
  const cols = {}; for (const c of ['wait', 'work', 'review', 'done']) cols[c] = await titles(c);
  check('columns, across two pages', JSON.stringify(cols) === JSON.stringify({
    wait: ['Blocked one', 'Failed one', 'Lost one', 'Novel one'], work: ['Working one'], review: ['Review one'], done: ['Done one'] }), cols);
  const href = await page.getAttribute('#work li a', 'href');
  check('card links to the session page', href === 'https://claude.ai/code/session_c', href);
  const ask = await page.textContent('.ask');
  check('needs_action shown as plain text', ask === 'Pick a <b>name</b>', ask);
  const wait = await page.textContent('#wait');
  check('lost and unknown states are labelled', /lost its worker/.test(wait) && /some_new_state/.test(wait), wait);
  check('title counts what is waiting', await page.title() === '(4) Session board', await page.title());

  await page.fill('#filter', 'ui');
  check('filter by tag', (await titles('review')).length === 1 && (await titles('work')).length === 0, await titles('work'));
  await page.fill('#filter', '');
  await page.check('#archived');
  await page.waitForFunction(() => document.querySelector('#done').textContent.includes('Archived one'));
  check('archived added once, live row wins', (await titles('done')).length === 2 && (await titles('wait')).length === 4, await titles('done'));

  check('no tab request while direct ones work', tabHits === 0, tabHits);
  mode = 'refuse'; await again();
  check('refused request falls back to the claude.ai tab', tabHits > 0 && /^7 open sessions/.test(await status()), await status());
  mode = '401'; await again();
  check('signed out keeps the old cards and says so', /signed out/.test(await status()) && (await titles('work')).length === 1, await status());
  mode = 'shape'; await again();
  check('changed format is reported', /changed its session list format/.test(await status()), await status());
  mode = 'ok'; await again();
  check('recovers', /^7 open sessions/.test(await status()), await status());

  const names = await page.$$eval('#org option', os => os.map(o => o.textContent));
  check('picker lists app organizations only', names.join() === 'Home,Work' && await page.isVisible('#org'), names);
  slowHome = true;
  await page.click('#refresh'); // still loading Home when the switch happens
  await page.selectOption('#org', 'org-work');
  await page.waitForSelector('#work li a');
  await new Promise(r => setTimeout(r, 1800));
  slowHome = false;
  check('switching shows only that organization', /^1 open/.test(await status()) && (await titles('work')).join() === 'Work thing', await status());
  await page.reload();
  await page.waitForSelector('#work li a');
  check('choice survives a reload', (await titles('work')).join() === 'Work thing' && await page.inputValue('#org') === 'org-work', await titles('work'));
  if (SHOT) await page.screenshot({ path: SHOT });

  const before = ctx.pages().length;
  await sw.evaluate(() => chrome.action.onClicked.dispatch({}));
  await new Promise(r => setTimeout(r, 400));
  check('second click focuses the open board', ctx.pages().length === before, ctx.pages().length);
  check('no page errors', errors.length === 0, errors);
} catch (e) { check('run completed', false, e.message); }
finally { await ctx.close(); rmSync(profile, { recursive: true, force: true }); }
const bad = checks.filter(x => !x).length;
console.log(`${bad ? 'FAILED' : 'OK'}: ${checks.length - bad}/${checks.length}`);
process.exit(bad ? 1 : 0);
