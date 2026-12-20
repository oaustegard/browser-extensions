# Page Skimmer

A side panel that picks out the sentences on a web page or PDF that answer a set of questions, highlights them on the
page, and can hand them to Chrome's on-device Summarizer. The scoring model is a 17M-parameter encoder that runs
on your GPU. Page text never leaves the browser. Besides fetching a PDF you open (see Privacy), the extension's only network request is a one-time 13 MB model download (Chrome's own Summarizer model, if you use it, is downloaded by Chrome).

On a page that carries its own summary (a paper's abstract, a news story's headline and standfirst), automatic
skimming shows a summary check in place of the extract: each sentence of that summary with the sentences elsewhere on the page that back it.

This is a prototype. On arXiv papers, the sentences it picks by question cover the paper's abstract no better than the
paper's opening few hundred words do (see "Evidence" below).

## Install

Skimming needs Chrome 116 or later with WebGPU (most desktops with a GPU; without it the panel says the model could not load). Summarizing also needs Chrome 138 or later (see Use).

1. Clone or download [oaustegard/browser-extensions](https://github.com/oaustegard/browser-extensions).
2. Open `chrome://extensions`, turn on Developer mode, choose Load unpacked, and select the `page-skimmer` folder.
3. Click the toolbar icon (pin it from the puzzle-piece menu) or press Alt+Shift+S (change it at `chrome://extensions/shortcuts`) to open the side panel.

On first open the panel downloads the model and caches it. Skimming starts once the model has loaded.

## Use

- **Skimming** scores every sentence against each question and builds an extract. With the **Skim each page
  automatically** checkbox on (the default; the choice is remembered), the panel skims a page as soon as it reads it,
  which happens when you open the panel or switch to or load a tab, for any page or PDF of at least five sentences.
  Press **Skim this page** to skim a shorter page, or to skim again after editing the questions. Skimming runs in
  the panel, so nothing is skimmed while the panel is closed.
- **Highlights**: the extract is highlighted on the page while the panel is open, and cleared from the window's tabs
  when it closes. Press Esc on the page (or in the panel) to hide them and again to show them; the **Highlight the
  results on the page** checkbox turns them off altogether. The **Extract length** menu sets its length, from 150 to 1,200 words (300 by default).
  The questions take turns, each adding its best sentence not yet picked, so every question gets a share of the extract.
  The picks are highlighted on the page in their question's colour and listed in page order in the panel. Click one to scroll to it.
- **Questions** come from the page type, which the panel guesses from the address and the page's schema.org data:
  general, news, research paper, documentation, recipe, product or discussion. Change it in the **Page type** menu.
  Under **Edit questions** you can rewrite them, one per line, then:
  - **Save for this site**: these questions replace the type's defaults on this exact hostname (`www.example.com`
    and `example.com` are different sites). A site's questions win over any type defaults.
  - **Save as default for this type**: they become the defaults for every page of that type.
  - **Forget this site's questions** deletes them; **Restore this type's built-in questions** resets the selected type only.
  Saved questions sync through your Chrome profile (`chrome.storage.sync`).
- **Summary check**: when a page has an abstract (a paper, on arXiv's HTML pages, journals that mark it up, or a PDF
  whose first page has one), or is a news story with a headline and a standfirst, the panel lists each sentence of
  that summary with up to three sentences from the rest of the page that share the most words with it, highlighted
  in that sentence's colour. With automatic skimming on, such a page gets the summary check instead of a skim;
  **Skim this page** runs the questions, and **Check the page's summary** comes back to the check. Matching words is
  not agreement: a listed sentence may qualify or contradict the claim, so read it. **Summarize the extract** works
  on the skim's extract only, and **Copy** copies whichever is on screen. Headlines are checked only on
  pages whose type is News. A sentence with no match says so. The check uses no model and runs in milliseconds.
- **Ask this page a question** is a one-off search. The six best sentences are highlighted and listed best first,
  with the model's score (a logit; above 0 means the model judged the sentence relevant). **Add to this site's questions**
  keeps the question for this hostname, and **Back** returns to the extract or the summary check.
- **Summarize the extract** passes the extract to Chrome's built-in Summarizer (Gemini Nano, on the device). It needs Chrome
  138 or later on hardware that can run Gemini Nano (Chrome's requirements are in its built-in AI documentation); Chrome downloads its model the first time. If the extract is longer than the
  Summarizer's input limit, the panel drops the lowest-ranked sentences until it fits. The on-device model can take tens of seconds; the summary appears as it is written. Without the Summarizer, **Copy extract** gives you
  the text to paste anywhere.

Each tab keeps its own extract, search results and summary until the tab closes or Chrome quits, including while
the panel is closed. If the page's text changes, the panel reads it again and starts over.

**PDFs**: Chrome's PDF viewer cannot be scripted by extensions, so for a PDF the panel downloads the file again and
reads its text with [PDF.js](https://github.com/mozilla/pdf.js). Everything above works except highlighting:
each sentence is labelled with its page, and clicking it opens that page in the viewer. A scanned PDF without a text
layer has nothing to read, and the panel says so. Local PDFs (`file://`) need **Allow access to file URLs** on the extension's details page.

The panel cannot read `chrome://` pages or the Chrome Web Store.

## How it works

`content.js` takes the page's `<article>` or `<main>` (or `<body>`), skips navigation, headers, footers, forms and
hidden elements, and splits each block of text into sentences, keeping a DOM `Range` for each. Highlights use the
CSS Custom Highlight API, so the page's DOM is not changed.

`lib/skimmer.js` runs the model in the panel with WebGPU. The input is
`[CLS] question [SEP] page title\n sentence\n sentence\n ... [SEP]`, packed into windows of up to 512 tokens. Each
sentence is cut to 48 tokens. A sentence's score is the mean of its tokens' logits. The page is tokenized once
and reused for every question.

The summary check is BM25 (`lib/bm25.js`, which reproduces the scores of the `bm25s` Python library the benchmark used) with each summary sentence as
the query, over the page's sentences minus headings and the summary itself. `content.js` finds the summary by
markup: an element marked as the abstract (`.ltx_abstract` on arXiv, `role="doc-abstract"`, `#abstract` and the
like), else the first visible `<h1>` and a standfirst element after it (`.dek`, `.standfirst` and the like) or the
page's meta description. For a PDF, `lib/pdf.js` takes the first page's text after "Abstract", up to the introduction
or the keywords.

The model is `mix_squad_hotpot` from
[skimmer-vs-provence](https://github.com/oaustegard/experiments/tree/main/skimmer-vs-provence): the
[tool-output skimmer](https://github.com/oaustegard/experiments/tree/main/tool-output-skimmer), a model first trained to
pick the lines of a coding agent's command output that the agent needs, retrained on that data plus SQuAD and HotpotQA
questions so it also handles prose. It is packed to int8 and runs on a WebGPU engine (`lib/engine.js`) built on
[webgpu-kit](https://github.com/oaustegard/webgpu-kit)'s kernels. skimmer-vs-provence is an experiment in the
[experiments](https://github.com/oaustegard/experiments) repo.

## Evidence

Measured in skimmer-vs-provence. For each question, AUC is the chance that a sentence needed to answer it scores above
one that is not; the table averages it over 500 questions.

| | HotpotQA | 2WikiMultihopQA (not trained on) |
|---|---|---|
| This model (PyTorch, full precision) | 0.906 | 0.776 |
| [Provence](https://huggingface.co/naver/provence-reranker-debertav3-v1) (430M-parameter sentence pruner from Naver) | 0.861 | 0.836 |
| BM25 | 0.881 | 0.738 |

Packing to int8 costs little: on the first 100 HotpotQA questions, full precision scores 0.909 and the packed model 0.903.
The scores the extension computes in the browser agree to four decimal places with a NumPy implementation reading the
same packed weights (`Ref` in the experiments repo's `tool-output-skimmer/run/pack_web.py`).

Those benchmarks ask one factual question per passage. The
[abstract-coverage](https://github.com/oaustegard/experiments/tree/main/abstract-coverage) benchmark asks whether
the research-paper questions pick the sentences a summary needs, on 100 arXiv papers with the abstract held out, by
how much of the abstract an extract covers (ROUGE-2 recall). They do not: at 500 words this model's extract
covers 0.248 of the abstract's bigrams and the paper's opening 0.278; only Provence (a 430M pruner) edged past the
opening, at 250 words. Starting the extract with the opening and filling the rest by question gained nothing either.

The same benchmark chose the summary check's method. With each abstract sentence as the query, a blind model judge
rated BM25's best sentence as full support 61% of the time and this model's 31% (120 sentences); the model was trained
on questions, and a claim shares its words with the passage that supports it.

## Tests

Run from this folder:

    node --test test/select.test.mjs test/sentences.test.mjs   # selection, BM25 against bm25s, PDF sentence splitting; Node 18+
    node test/e2e.mjs PAGE.html --out result.json          # the whole extension in headless Chromium

The end-to-end test needs Playwright and its Chromium in this folder (`npm install playwright && npx playwright install chromium`)
and network access, since it downloads the model like the extension does. `PAGE.html` is any saved web page
(Save page as… in Chrome). The test serves it locally, loads the unpacked extension with WebGPU running on SwiftShader (the CPU),
waits for the automatic skim, and fails unless sentences are picked and highlighted. It then summarizes with a stand-in for
Chrome's Summarizer and checks that the extract and summary survive switching tabs, reloading the page, and closing
and reopening the panel, that Esc and the Highlight checkbox hide and show the highlights, and that closing the panel clears them. Then it prints the page to PDF, opens that in a tab, and checks that the panel reads and skims it. Last, it opens a
small paper page and a news page of its own, checks that each sentence of the abstract and of the headline and
standfirst gets support from elsewhere on the page and never from the summary itself, and finds the abstract in the
paper page printed to PDF. `result.json` gets the sentences, the picks,
the per-sentence scores for the question given with `--question` (default "What is this page about?"), timings and the
panel's log. SwiftShader is slow: a 48-sentence page took three minutes to skim. Chrome's real Summarizer is not covered, because headless Chromium does not have its on-device model.

## Speed

Time to score every sentence of a page against four questions (the number most page types have), on a Mac with an Apple GPU
in Chrome 159, median of three runs. It covers tokenizing and the model; reading the page and drawing highlights take a few
milliseconds more. The papers are from the arXiv test set used by the abstract-coverage benchmark.

| Page | Sentences | Words | 512-token windows, all four questions | Skim |
|---|---|---|---|---|
| Wikipedia excerpt | 48 | 1,226 | 12 | 40 ms |
| Median-length paper of 100 | 196 | 3,882 | 44 | 132 ms |
| Longest paper of 100 | 331 | 7,030 | 76 | 237 ms |

That is about 3 ms per window. On first open the 13 MB model download dominates; later opens read it from the cache, and
setting it up on the GPU took 90 ms. On the Wikipedia excerpt, the Mac GPU's per-sentence scores matched the SwiftShader
test run's to within 0.000003.

## Privacy

Page text, titles and addresses stay in the browser. Each tab's extract, search results and summary are kept in
`chrome.storage.session`, which Chrome holds in memory and never writes to disk or syncs. The one piece of your data
that can leave the device is the questions you save: they are stored with `chrome.storage.sync`, so if
Chrome Sync is on, they and the hostnames you saved them for sync to your Google account. The panel keeps a log of steps, timings and errors (never
page text) that **Log → Copy log** copies for a bug report. The model is downloaded from
`model-packs.austegard.workers.dev`, a Cloudflare Worker in front of a public R2 bucket. That request carries no page data.
For a PDF, the panel fetches the PDF's address again, with your cookies for that site, as Chrome did to show it; the
file goes only to the panel.
