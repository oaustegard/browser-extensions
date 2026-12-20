# Page Skimmer

A side panel that picks out the sentences on a web page that answer a set of questions, highlights them on the
page, and can hand them to Chrome's on-device Summarizer. The scoring model is a 17M-parameter encoder that runs
on your GPU. Page text is never sent anywhere. The extension's only network request is a one-time 13 MB model download (Chrome's own Summarizer model, if you use it, is downloaded by Chrome).

This is a prototype. It has not been shown that picking sentences by question beats taking the page's first few hundred words; the benchmark that tests it is in progress (see "Evidence" below).

## Install

Needs Chrome 116 or later on a machine with WebGPU.

1. Clone or download this repository.
2. Open `chrome://extensions`, turn on Developer mode, choose Load unpacked, and select the `page-skimmer` folder.
3. Click the toolbar icon or press Alt+Shift+S (change it at `chrome://extensions/shortcuts`).

On first open the panel downloads the model and caches it. Skimming stays disabled until the model has loaded.

## Use

- **Skim this page** scores every sentence against each question and builds an extract. The **Extract** menu sets its length, from 150 to 1,200 words.
  The questions take turns, each adding its best sentence not yet picked, so every question gets a share of the extract.
  The picks are highlighted on the page in their question's colour and listed in page order. Click one to scroll to it.
- **Questions** come from the page type, which the panel guesses from the address and the page's schema.org data:
  general, news, research paper, documentation, recipe, product or discussion. Change the type in the menu.
  Under **Edit questions** you can rewrite them, one per line, then:
  - **Save for this site**: these questions replace the defaults on this hostname from now on.
  - **Save as default for this type**: they become the defaults for every page of that type.
  - **Forget this site** and **Restore built-in defaults** undo either.
  Saved questions sync through your Chrome profile (`chrome.storage.sync`).
- **Ask this page a question** is a one-off search. The six best sentences are highlighted and listed best first,
  with the model's score (a logit; above 0 means the model judged the sentence relevant). **Add to this site's questions**
  keeps the question for this hostname.
- **Summarize the extract** passes the extract to Chrome's built-in Summarizer (Gemini Nano, on the device). It needs Chrome
  138 or later on hardware Chrome supports; Chrome downloads its model the first time. If the extract is longer than the
  Summarizer's input limit, the panel drops the sentences picked last until it fits. Without the Summarizer, **Copy extract** gives you
  the text to paste anywhere.

The panel cannot read browser pages, the Chrome Web Store, or PDFs. For arXiv, open the HTML version of a paper.

## How it works

`content.js` takes the page's `<article>` or `<main>` (or `<body>`), skips navigation, headers, footers, forms and
hidden elements, and splits each block of text into sentences, keeping a DOM `Range` for each. Highlights use the
CSS Custom Highlight API, so the page's DOM is not changed.

`lib/skimmer.js` runs the model in the panel with WebGPU. The input is
`[CLS] question [SEP] title\n sentence\n sentence\n ... [SEP]`, packed into windows of up to 512 tokens. Each
sentence is cut to 48 tokens. A sentence's score is the mean of its tokens' logits. The page is tokenized once
and reused for every question.

The model is `mix_squad_hotpot` from
[skimmer-vs-provence](https://github.com/oaustegard/experiments/tree/main/skimmer-vs-provence): the
[tool-output skimmer](https://github.com/oaustegard/experiments/tree/main/tool-output-skimmer) retrained on tool output plus
SQuAD and HotpotQA questions, packed to int8 for the WGSL engine from
[webgpu-kit](https://github.com/oaustegard/webgpu-kit).

## Evidence

Measured in skimmer-vs-provence, AUC per question, averaged over 500 questions:

| | HotpotQA | 2WikiMultihopQA (not trained on) |
|---|---|---|
| This model (PyTorch, full precision) | 0.906 | 0.776 |
| Provence (430M, the published sentence pruner) | 0.861 | 0.836 |
| BM25 | 0.881 | 0.738 |

Packing to int8 lowers HotpotQA AUC by 0.006 (0.903 vs 0.909 on the first 100 questions). In the extension, the browser's scores match
a NumPy reference that reads the packed weights to four decimal places (`test/e2e.mjs` output against
`tool-output-skimmer/run/pack_web.py`'s `Ref`).

Those benchmarks ask one factual question per passage. Whether a fixed set of questions picks the sentences a
summary needs is the question the arXiv abstract-coverage benchmark in the experiments repo is testing. So far, BM25 with the paper
questions covers less of the abstract than the paper's opening 500 words do. The model's numbers there are not in yet.

## Tests

    node --test test/select.test.mjs                       # sentence selection
    node test/e2e.mjs PAGE.html --out result.json          # the whole extension in headless Chromium

The end-to-end test loads the unpacked extension in headless Chromium with WebGPU on SwiftShader (the CPU), opens
the panel against a local copy of a page, skims it, and checks that highlights appear on the page. SwiftShader is slow:
a 48-sentence page took three minutes to skim (about 15 seconds per 512-token window). On a real GPU each window should take
milliseconds, but that hasn't been measured. The Summarizer step is not covered, because headless Chromium does not have Chrome's on-device model.

## Privacy

Page text, titles and addresses stay in the browser. The panel keeps a log of steps, timings and errors (never
page text) that **Log → Copy log** copies for a bug report. The model is downloaded from
`pub-38421218e82c4d4ba2bc53974c28b55d.r2.dev`, a public Cloudflare R2 bucket. That request carries no page data.
