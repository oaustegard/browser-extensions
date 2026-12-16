# GitHub Nav

Type what you want to do on GitHub ("stop people pushing to main", "where are my api keys") and get the page,
the breadcrumb that leads to it, and for multi-step tasks a numbered list of steps with a link for each one.
A 23M-parameter embedding model runs on your GPU (WebGPU). Your queries never leave the browser.

This is a proof of concept, not a product.

## Install

1. `chrome://extensions` → Developer mode → Load unpacked → this folder.
2. Press **Alt+Shift+G** on github.com (the palette opens over the page) or click the toolbar icon. You can also
   type `gh`, a space and a query in the address bar.
3. The first run downloads the model (19.5 MB, cached afterwards) and embeds the page list once.

**Settings** has two options. *Auto-navigate* runs a short countdown, then opens the top result when the match
is confident; Esc cancels it. *Open in* chooses between the current tab and a new one. Ctrl/⌘+Enter always
opens a new tab.

## How it works

- `data/navgraph.json`: 170 GitHub pages, each with a URL template (`/{owner}/{repo}/settings/branches`), a
  breadcrumb, a description and aliases, plus 17 workflows whose steps point at pages. The repository or
  organization comes from the tab you are on.
- `offscreen.js` holds the model (service workers have no WebGPU). It embeds each page's card
  (title, breadcrumb and description) and each of its aliases. A query is scored against each page as
  0.5 × card + 0.5 × max(card, aliases).
- `lib/rank.js` `decide()` makes the navigate / show / no-match call from the top score and the gap to the
  second result. It is a threshold rule calibrated on the eval set, and a decision model could replace it.

## Evaluation

`tools/eval.py` scores `data/eval.json`: 141 queries written in user wording, with typos, vague phrasing and 8
queries that GitHub has no page for.

| model | top-1 | top-3 | answerable vs. no-answer AUC |
|---|---|---|---|
| leaf-ir, distilled (`leafirc-t4-w8L63`, shipped) | 0.827 | 0.932 | 0.93 |
| Ettin-17m, distilled (`e17c-t4-w8L63`) | 0.722 | 0.947 | 0.94 |

At the shipped thresholds, auto-navigate fires on 46 of the 141 queries and picks the right page on 44 of them
(95.7%).

```bash
python3 tools/eval.py path/to/leafirc-t4-w8L63 path/to/e17c-t4-w8L63
```

Model packages are in the `ettin-native-20261021` release of oaustegard/experiments.
