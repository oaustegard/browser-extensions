// Which model package to download, and the decision thresholds.
// Same model as github-nav: leaf-ir (BERT, 23M) distilled in oaustegard/experiments ettin-native, int8.
export const MODEL = {
  id: "leafirc-t4-w8L63",
  base: "https://model-packs.austegard.workers.dev/ettin-native/leafirc-t4-w8L63/",
  bytes: 19507578,
};

// Blended cosine (lib/rank.js decide()). Copied from github-nav and NOT yet calibrated for Atlassian:
// re-run tools/eval.py once data/eval.json is complete and replace these with what it reports.
export const THRESHOLDS = { none: 0.40, navigate: 0.55, margin: 0.06 };

// Added to the score of pages in the app the current tab is in, so "permissions" in Confluence ranks
// space permissions above Jira's project permissions. tools/eval.py applies the same boost.
export const APP_BOOST = 0.03;

export const APPS = ["jira", "confluence", "bitbucket"];
export const APP_NAMES = { jira: "Jira", confluence: "Confluence", bitbucket: "Bitbucket" };
