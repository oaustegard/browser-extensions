---
name: verify
description: Load an extension from this repo unpacked in headless Chromium and check it works. Claude Usage Monitor (claude-usage.mjs) against a stubbed claude.ai; Sky Labeler (sky-labeler.mjs) against the live bsky.app. Run the matching script before every commit that touches claude-usage-extension/ or sky-labeler/, and whenever a change to either is called done.
---

# Verify

Run the script for the extension you changed, from the repo root. Each exits 0
and prints `OK: n/n` when the extension works.

## Claude Usage Monitor

```bash
node .claude/skills/verify/claude-usage.mjs
```

It prints `OK: 3/3` in about 1.5 s.
To check a copy of the extension somewhere else, pass its folder:
`node .claude/skills/verify/claude-usage.mjs path/to/claude-usage-extension`.

### What it does

1. Launches the Chromium that Playwright ships, in its new headless mode
   (`channel: 'chromium'`), with the extension loaded unpacked through
   `--load-extension`. The headless shell cannot load extensions; if the
   service worker never appears, that is the cause.
2. Stubs `https://claude.ai/**` with `context.route`. `/api/bootstrap` and
   `/api/organizations/<org>/usage` return fixtures, and every other path
   returns a stub page. `claude.ai` resolves nowhere
   (`--host-resolver-rules`), so no request reaches the real site and no login
   is needed.
3. Opens `https://claude.ai/` in a tab and waits for the extension's startup poll
   to finish. Then it clears the extension's storage and calls the service
   worker's own `fetchAndUpdateUsage()`, so the poll under test goes through the
   extension's real fetch path to the stub.
4. Reads the badge text, the badge colour, the tooltip and the cached org id
   through `chrome.action` and `chrome.storage`.

### Scenarios

| scenario | checks |
|---|---|
| chat org listed second, behind an API-only org | badge `42%`, green, the tooltip shows 5-hour and weekly; `/usage` is requested for the chat org (the stub returns 403 for the other one) |
| weekly usage far over pace | badge `7%`, red, the tooltip says "over pace" |
| a good poll, then the session expires (401) | badge cleared, the error tooltip shown, the cached org id removed |

### Stress test (2026-11-18)

- 30 sequential runs: 30/30 passed, 51 s in total.
- 4 runners at once, 5 runs each: 20/20 passed.
- Planted defects, each run against a patched copy: always picking
  `memberships[0]`, dropping `%` from the badge, a weekly-pace threshold
  that never turns red, an error state that keeps the old badge, and a 401
  that keeps the cached org. Each one fails at least one scenario.

### Limits

The stubs encode the API shape as of the code in `background.js`. If
claude.ai changes `/api/bootstrap` or `/usage`, this check still passes, and
only the extension loaded in Oskar's logged-in Chrome would show the break. When
a change depends on the live response shape, say that in the commit's
`Verified:` line.

## Sky Labeler

Sky Labeler puts a sidebar of labels beside bsky.app and a row of label chips
and answer buttons under each post; you answer posts and each label trains on
your answers. A thread map page (`map.html`, opened with `m`) draws a whole
discussion as dots colored by a label, and takes answers to the same labels.

```bash
node .claude/skills/verify/sky-labeler.mjs            # about 35 s
node .claude/skills/verify/sky-labeler.mjs --train    # adds head-only training and scoring, about 5 min
```

Pass a folder to check a copy elsewhere, as with the other script. Both need
the Playwright package and its Chromium (`npx playwright install chromium`).

Sky Labeler finds posts in bsky.app's markup, which is the likeliest thing to
break, so this script does not stub the site. It opens the live
`https://bsky.app/` logged out (Discover), dismisses the sign-up splash, and
needs the network: `bsky.app`, `public.api.bsky.app` (the Bluesky API the
sidebar reads post text from), `constellation.microcosm.blue` (the backlink
index the thread map asks for replies), and with `--train` `austegard.com` for
the model. A failure can therefore be Bluesky changing, not the extension. WebGPU
runs on SwiftShader, Chromium's software GPU
(`--enable-unsafe-webgpu --use-webgpu-adapter=swiftshader`), which is why
training is slow.

Terms in the table: the *card* is the sidebar's panel for the post in focus;
a *spike* is a label's trained LoRA adapter; *head-only* (the extension's
"fast training" setting) trains just the final layer; Sentiment, Sarcasm,
Shitpost and Topic are among the labels the extension starts with; a post *held out* is kept out of
training to measure the spike; a post's *ref* is `handle/rkey` from its URL.

| check | |
|---|---|
| sidebar | the iframe loads and sits 340 px wide on the right |
| posts | at least 10 found; 80% or more get their text from the Bluesky API with a full post URI (`at://did:…`); the rest fall back to the text on screen |
| rows | every visible feed item has a row right after its action bar |
| keys | `1` answers the focused post and moves on; `k` back and `x` clears; `]` switches the label the rows show |
| clicks | a row button records the answer and the page does not navigate |
| hide | `»` collapses the sidebar and hides the rows; the tab on the window's right edge brings both back |
| theme | dark color scheme reaches the page rows and the sidebar |
| reload | answers survive a page reload |
| topic upgrade | a Topic label stored with the wording of version 0.2.0 (one topic per post, AI under tech) loads with the current 12 options, `ai` third (key `3`), `business` among them, and takes several topics a post |
| thread | the open post of a thread gets its ref from the URL |
| map | `m` on that post opens `map.html` in a new tab on the post's thread root, and the map paints its dots |
| map answers | `1` in the map saves an answer to the label (the map and the sidebar share labels), the sidebar sees it, and the map moves to the next post to answer |
| map tools | a search for the first post's author finds posts; a click on the timeline cuts the map to that time |
| map multi | with Topic as the color label, `3` (ai) then `2` (news) answers a post with both without moving on, the legend counts it under both, and `2` again takes news back out, leaving ai |
| starter | the map's `Starter` button adds a Shitpost starter (30 answers, no spike, served from a fixture rather than austegard.com): the label gains the 30 as train-only starter answers, keeps your one answer, and the button hides; the sidebar's tab counts your answer only |
| `--train` | 13 Shitpost answers train a head-only spike; posts get scores and the card shows percentages. Then Topic answers on up to 14 unanswered posts, four of them with two topics, train Topic, and the posts held out from training get a score |

Full LoRA training (the default when fast training is off) is not in the
script, because it would add another 5 minutes or more. It was run once by
hand on SwiftShader: 9 answers on the Topic label, one epoch, 323 s.

## Adding another extension

Copy `claude-usage.mjs` to `<extension>.mjs`, keep the launch block (new
headless, `--load-extension`, `--host-resolver-rules` for each host it calls,
`context.route` stubs), and add a section with its command here. Stub the site
unless the site's own markup is what the extension depends on, as with Sky
Labeler above.
