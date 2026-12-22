---
name: verify
description: Load an extension from this repo unpacked in headless Chromium and check it works. Claude Usage Monitor (claude-usage.mjs) against a stubbed claude.ai; Claude Session Board (claude-session-board.mjs) against a stubbed session list; Sky Labeler (sky-labeler.mjs) against the live bsky.app. Run the matching script before every commit that touches claude-usage-extension/, claude-session-board/ or sky-labeler/, and whenever a change to one is called done.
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

Sky Labeler puts a sidebar of labels beside bsky.app and a row under each post
with every label, its score and your answer, which a click sets; you answer posts and each label trains on
your answers. A thread map page (`map.html`, opened with `m`) draws a whole
discussion as dots colored by a label, and takes answers to the same labels.

```bash
node .claude/skills/verify/sky-labeler.mjs            # about 40 s
node .claude/skills/verify/sky-labeler.mjs --train    # adds head-only and LoRA training and scoring, about 35 min on SwiftShader
# --v2 (only with --train) also imports a published v2 label file; this path assumes
# oaustegard/experiments is cloned beside this repo
node .claude/skills/verify/sky-labeler.mjs --train --v2 ../experiments/sky-labeler-starters/out/v2/sarcasm.label.json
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
a *spike* is a label's trained model: a LoRA adapter on Ettin-17m (7 layers; a
rank-2 LoRA is 89,600 bytes) and a decision head, the final layer that turns the
model's output into an answer. The *shared head* (`sky-head-v1`, in the extension's
`heads/` folder) is one decision head that the five starting labels (Sentiment,
Sarcasm, Shitpost, Topic, Rage bait, in that tab order) train against without
changing it, so their spikes store only the rank-2 LoRA and name the head; a label
you make trains a head of its own. A *v2 label file* is an exported label whose spike
may be LoRA-only in that way. *Head-only* (the extension's "fast training"
setting) trains just a decision head, starting from the shared head; a post *held out* is kept out of
training to measure the spike; a post's *ref* is `handle/rkey` from its URL. A row has
one *group* per label; the active label's group is outlined and shows its keys, and
Topic's group shows only the model's picks and your answer until `+` opens its other
options, as any label with more than five options does. The starter and merge-import
files are fixtures the script writes itself.

| check | |
|---|---|
| sidebar | the iframe loads and sits 340 px wide on the right |
| posts | at least 10 found; 80% or more get their text from the Bluesky API with a full post URI (`at://did:…`); the rest fall back to the text on screen |
| rows | every visible feed item has a row right after its action bar |
| keys | `1` answers the focused post and moves on; `k` back and `x` clears |
| clicks | a row button records the answer and the page does not navigate |
| all labels | every label has a group in the row; on one post, clicks answer Sentiment (negative), Sarcasm (yes) and Topic (ai and news, after `+`) while Sentiment stays the active label |
| cycles | a second and third click on Sarcasm answer no and then clear it; a second click on a Topic option takes it out |
| active label | `]` moves the outline and the key hints in the rows to Sarcasm |
| hide | `»` collapses the sidebar and the rows stay; a click on Rage bait in a row records an answer while it is hidden; the tab on the window's right edge brings the sidebar back |
| merge import | two fixture files picked at once. The Rage bait file overlaps the post answered in the hide check and holds two answers for other posts (one held out), two starter answers (one on the overlapping post) and one answer with an option Rage bait lacks. Its import asks Merge, Replace or Cancel; Merge keeps your answer on the overlapping post, adds the two answers (the held-out one still held out) and the one starter answer on a new post, leaves out the unknown option, keeps your label's question and sets it to retrain. The second file, for a label you do not have, adds it without asking |
| theme | dark color scheme reaches the page rows and the sidebar |
| reload | answers survive a page reload |
| topic upgrade | a Topic label stored with the wording of version 0.2.0 (one topic per post, AI under tech) loads with the current 12 options, `ai` third (key `3`), `business` among them, and takes several topics a post |
| thread | the open post of a thread gets its ref from the URL |
| map | `m` on that post opens `map.html` in a new tab on the post's thread root, and the map paints its dots |
| map answers | `1` in the map saves an answer to the label (the map and the sidebar share labels), the sidebar sees it, and the map moves to the next post to answer |
| map tools | a search for the first post's author finds posts; a click on the timeline cuts the map to that time |
| map multi | with Topic as the color label, `3` (ai) then `2` (news) answers a post with both without moving on, the legend counts it under both, and `2` again takes news back out, leaving ai |
| starter | the map's `Starter` button adds a Shitpost starter (30 answers, no spike, served from a fixture rather than austegard.com): the label gains the 30 as train-only starter answers, keeps your one answer, and the button hides; the sidebar's tab counts your answer only |
| `--train`: head-only | 13 Shitpost answers train a head-only spike; posts get scores and the card shows percentages |
| `--train`: Topic | Topic answers on up to 14 unanswered posts, four of them with two topics, train Topic head-only, and the posts held out from training get a score |
| `--train`: LoRA | 12 Sarcasm answers train with fast training off (2 epochs): the spike is a LoRA against the shared head, stored as 89,600 bytes with no head of its own, and it scores posts |
| `--train --v2 <file>` | the v2 label file (such as a starter from `sky-labeler-starters/out/v2/`), imported under a new id so it does not replace the Sarcasm label, brings its 89,600-byte spike, which names `sky-head-v1`, and scores posts |

## Claude Session Board

```bash
node .claude/skills/verify/claude-session-board.mjs   # prints OK: 18/18, about 8 s
```

Stubs `claude.ai/v1/code/sessions`, opens the board from the toolbar action and
checks the columns across two pages, links, filter, archived merge, the organization picker, the fallback
through a claude.ai tab when the extension's own request is refused, and the
signed-out and changed-format errors. `SHOT=<file.png>` saves a screenshot.
The stub encodes the response shape seen on 2026-12-21, so a change on
claude.ai's side does not fail this check.

## Adding another extension

Copy `claude-usage.mjs` to `<extension>.mjs`, keep the launch block (new
headless, `--load-extension`, `--host-resolver-rules` for each host it calls,
`context.route` stubs), and add a section with its command here. Stub the site
unless the site's own markup is what the extension depends on, as with Sky
Labeler above.
