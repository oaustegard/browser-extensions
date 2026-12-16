# GitHub Nav

Type what you want to do on GitHub ("stop people pushing to main", "where are my api keys") and get the page,
the breadcrumb that leads to it, and for multi-step tasks a numbered list of steps with a link for each one.
A 23M-parameter embedding model runs on your GPU (WebGPU). Your queries never leave the browser.

This is a proof of concept, not a product.

## Install

1. `chrome://extensions` → Developer mode → Load unpacked → this folder.
Needs Chrome 116+ with WebGPU; without a GPU adapter the palette shows an error.

2. Press **Alt+Shift+G** on github.com (a search box, the palette, opens over the page) or click the toolbar icon. You can also
   type `gh`, a space and a query in the address bar; Enter opens the top result.
3. The first run downloads the model (19.5 MB from `model-packs.austegard.workers.dev`, cached afterwards) and
   computes vectors for the page list once.

**Settings** (palette footer, or the extension's options page) has two options. *Auto-navigate* opens the top
result after a 1.8 s countdown when it clearly beats the rest (thresholds in `lib/config.js`); Esc cancels it. *Open in* chooses between the current tab and a new one. Ctrl/⌘+Enter always
opens a new tab.

## How it works

- `data/navgraph.json`: 170 GitHub pages, each with a URL template (`/{owner}/{repo}/settings/branches`), a
  breadcrumb, a description and aliases, plus 17 workflows whose steps point at pages. The repository or
  organization comes from the tab you are on; a repo page needs you to be in a repository first.
- `offscreen.js` holds the model, because the extension's service worker (`background.js`) cannot use WebGPU. It embeds each page's card
  (title, breadcrumb and description) and each of its aliases. A query is scored against each page by cosine
  similarity: 0.5 × card + 0.5 × max(card, aliases).
- `lib/rank.js` `decide()` makes the navigate / show / no-match call from the top score and the gap to the
  second result. It is a threshold rule calibrated on the eval set.

## Evaluation

`tools/eval.py` scores `data/eval.json`: 141 queries written in user wording, with typos, vague phrasing and 8
queries that GitHub has no page for.

The shipped model, `leafirc-t4-w8L63` (leaf-ir, int8), puts the right page first on 82.7% of answerable queries
and in the top three on 93.2%.

At the shipped thresholds, auto-navigate fires on 46 of the 141 queries and picks the right page on 44 of them
(95.7%).

```bash
python3 tools/eval.py path/to/leafirc-t4-w8L63 path/to/e17c-t4-w8L63
```

Model packages (`model.onnx`, `tokenizer.json`, `meta.json`) are the `web-*.zip` assets of the
[`ettin-native-20261021` release](https://github.com/oaustegard/experiments/releases/tag/ettin-native-20261021).
