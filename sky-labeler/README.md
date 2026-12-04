# Sky Labeler

Labels Bluesky posts as you scroll, with labels you train yourself. A sidebar beside bsky.app holds the
labels and a card for the post in focus. Under each post the extension adds the model's chips and buttons
to answer the active label. Each label is a 0.5 MB LoRA adapter (a "spike") on Ettin-17m, an 11 MB
decision model that runs on your GPU. The label retrains in the background as you answer.

This is the extension version of the [Sky Labeler page](https://austegard.com/bsky/sky-labeler.html).
That page loads public feeds from the Bluesky API, logged out. The extension runs on bsky.app itself,
logged in or not, on any feed, profile or thread.

## Install

Needs Chrome or Edge 116 or later, and WebGPU for scoring and training. Without WebGPU you can still
answer: the answers are kept, and Export moves a label to a browser that can train it.

1. `chrome://extensions` → Developer mode → Load unpacked → this folder.
2. Open bsky.app. The sidebar opens on the right. `»` hides it, and the toolbar button or the tab on the
   right edge brings it back.

On first use the sidebar downloads the model from austegard.com; the browser caches it after that.

## Use

- **Labels**: pick the active label in the sidebar's tab row. It starts with Sentiment, Sarcasm,
  Shitpost, Topic and Rage bait, all untrained. `+ label` adds one: a yes/no question, or a choice
  with two or more options. A label can be gated by a yes/no label: Sentiment is gated by Sarcasm, so
  its chip is struck through when the post is probably sarcastic.
- **Answering**: the buttons under a post, the option buttons on the sidebar's card, or the keys. The
  post in focus has a blue bar on its left; focus follows your scrolling, and `j`/`k` move it.
- **Training**: a label can train once it has 8 answers that are not all the same. After that it
  retrains every 16 new answers (adjustable under Settings), or on `t`. "Fast training" under Settings
  trains only the model's final layer: much quicker on a weak GPU, and less accurate. Every fifth
  answer is held out, and the line under the tabs shows the spike's accuracy on those next to the
  accuracy of always giving the most common answer.
- **Chips**: each trained label puts a chip under every post. A dashed border means the model is unsure;
  a struck-through chip means its gating label said yes.
- **Export, Cases, import**: Export and Cases are buttons under the tabs, and `import` is at the end
  of the tab row. Export saves a label with its answers and spike as one JSON file, in the same format
  as the web page; `import` loads one, so
  labels move between browsers and between the page and the extension. Cases saves the answers as a
  dataset for the [spike creator page](https://austegard.com/experiments/decider-lora-creator/web/),
  which trains and evaluates spikes with more control.
- **Copy log** (under Settings) copies the sidebar's recent log, for when something goes wrong.

| key | |
|---|---|
| `j` `k` | next / previous post |
| `y` `n` | yes / no for a yes-no label |
| `1`–`9` | an option of a choice label |
| `x` | clear the post's answer |
| `u` | jump to the post the model is least sure about |
| `[` `]` | previous / next label |
| `t` | train the active label now |

Keys do nothing while you type, while a Bluesky dialog is open, or while the sidebar is hidden.

## What leaves the browser

The extension asks the public Bluesky API (`public.api.bsky.app`) for the posts on screen, to get the
full text the model reads: the post, image and video alt text, a link card's title and description,
and a quoted post. From `austegard.com` it downloads the model and seven pretrained spikes for general
decisions; each new label starts training from their merge. Labels, answers and spikes stay in the
extension's storage in this browser.

## How it is built

- `content.js` runs on bsky.app. It finds posts by Bluesky's `feedItem-by-*` and `postThreadItem-by-*`
  test ids, adds a row under each post's action bar, tracks focus and keys, and puts the sidebar in an
  iframe. The two talk over a `MessageChannel`, so the page never sees the traffic.
- `sidebar.html` / `sidebar.js` is an extension page. It holds the labels (IndexedDB), fetches post text,
  scores posts with adapter-library's `SpikeEngine`, and trains with decider-lora-creator's WGSL LoRA
  trainer, or head-only under the fast setting. Each Bluesky tab has its own sidebar and its own copy
  of the model on the GPU; a label saved in one tab reloads in the others.
- `vendor/` holds the engine, trainer and tokenizer code, which an extension cannot load from the web:
  [oaustegard/experiments](https://github.com/oaustegard/experiments) (`decider-lora-creator`,
  `adapter-library`, `ettin-wgsl-train`, `_lib/wgsl`) and `@huggingface/tokenizers` 0.2.0 (Apache 2.0).
  `./sync-vendor.sh` refreshes it; `vendor/SOURCE.txt` records when. The weights, unlike the code,
  download from austegard.com, so a change to the model format there needs a fresh `sync-vendor.sh`.

## Limits

- Bluesky can change its markup. If rows stop appearing, `node .claude/skills/verify/sky-labeler.mjs`
  from the repo root (needs Playwright) checks the extension against the live site.
- Tested in headless Chromium with a software GPU, logged out: head-only training and scoring in the
  verify script, and full LoRA training once by hand (9 answers, 5 minutes). Logged-in use and
  training on a real GPU are untested.
