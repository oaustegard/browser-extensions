# Atlassian Nav

Type what you want to do in Jira, Confluence or Bitbucket Data Center ("add someone to my project", "restore a
deleted page", "stop pushes to main") and get the page, the breadcrumb that leads to it, and for multi-step
tasks a numbered list of steps with a link for each one. It covers what an end user and a project, space or
repository administrator can reach; system administration is out of scope. A 23M-parameter embedding model runs
on your GPU (WebGPU), so your queries never leave the browser.

**Status: crawled, not yet tested with the model.** The 275 pages in `data/navgraph.json` were checked against
dev servers running Jira 11.3.12, Confluence 10.2.19 and Bitbucket 10.2.8; 270 are verified, 5 are not
([CRAWL.md](CRAWL.md)). Gaps are listed in the commit messages. Ranking quality on the grown graph (268 eval
queries) has not been measured yet.

## Install

1. `chrome://extensions` → Developer mode → Load unpacked → this folder. Needs Chrome 116+ with WebGPU.
2. Open the extension's options page and enter the base URL of each app, for example
   `https://tools.example.com/jira`. Save; Chrome asks once for access to those sites.
3. Press **Alt+Shift+J** on any of those sites (the palette opens over the page) or click the toolbar icon. In
   the address bar, type `at`, a space and a query; Enter opens the top result.
4. The first run downloads the model (19.5 MB from `model-packs.austegard.workers.dev`, cached afterwards).

## How it works

- `data/navgraph.json` holds pages, each with an `app`, a URL path relative to that app's base
  (`/plugins/servlet/project-config/{project}/roles`), a breadcrumb, a description and aliases, plus workflows
  whose steps point at pages.
- The project, board, space, page or repository comes from the tab you are on: its URL and its
  `<meta name="ajs-*">` tags (`lib/rank.js` `parseContext()`). A page that needs one shows "open a Jira project
  first" until you are in one.
- `content.js` is injected only into the instances set in Settings (`chrome.scripting.registerContentScripts`),
  so the manifest asks for no hosts up front.
- `offscreen.js` holds the model, because the service worker cannot use WebGPU. A query is scored against each
  page by cosine similarity, 0.5 × card + 0.5 × max(card, aliases), plus 0.03 for pages in the app you are in.
  Without that boost, "permissions" asked in Confluence ranks Jira's project permissions first.

## Evaluation

`tools/eval.py` scores `data/eval.json`: queries in user wording, each with the app the user is in; some have
no page at this permission level (system-admin tasks and non-Atlassian ones).

On the earlier 100-page draft graph and 48 queries, the shipped model `leafirc-t4-w8L63` puts the right page first on 38 of 42 answerable
queries (90.5%) and in the top three on all 42. The same person wrote the queries and the aliases, so these
numbers are optimistic. The auto-navigate thresholds in `lib/config.js` are copied from github-nav and need
recalibrating on the full eval set.

```bash
node tools/test.mjs                              # context parsing, URL filling, graph integrity
python3 tools/eval.py path/to/leafirc-t4-w8L63   # model.onnx, tokenizer.json, meta.json from model-packs
python3 tools/merge_crawl.py patch.json          # apply a crawl patch (CRAWL.md)
```
