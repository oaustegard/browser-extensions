// Which model package to download, and the decision thresholds tools/eval.py chose for it.
// leaf-ir (BERT, 23M) distilled in oaustegard/experiments ettin-native, int8 with a 4-bit token table.
// On data/eval.json it beat the Ettin-17m (e17c) build on top-1: 0.827 vs 0.722.
export const MODEL = {
  id: "leafirc-t4-w8L63",
  base: "https://model-packs.austegard.workers.dev/ettin-native/leafirc-t4-w8L63/",
  bytes: 19507578,
};

// Blended cosine (lib/rank.js decide()). navigate 0.55 + margin 0.06 fires on 46 of 141 eval queries
// and is right on 44 of them (95.7%); no-answer queries top out at 0.53.
export const THRESHOLDS = { none: 0.40, navigate: 0.55, margin: 0.06 };
