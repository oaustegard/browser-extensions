// BM25 over a page's sentences, in plain JS, matching the bm25s library the experiments used (Lucene variant,
// k1 1.5, b 0.75, the Lucene English stop words, tokens of two or more word characters, no stemming).
// Used to find where a page supports its own summary: on arXiv abstracts a blind judge rated BM25's best sentence as
// full support for an abstract sentence 61% of the time, the skimmer's 31% (oaustegard/experiments, abstract-coverage).

const STOP = new Set(["a", "an", "and", "are", "as", "at", "be", "but", "by", "for", "if", "in", "into", "is", "it", "no", "not", "of", "on", "or", "such", "that", "the", "their", "then", "there", "these", "they", "this", "to", "was", "will", "with"]);
const WORD = /\w\w+/gu;

export const tokens = (s) => (s.toLowerCase().match(WORD) || []).filter((t) => !STOP.has(t));

// Index the sentences once; score(query) returns one score per sentence (0 where it shares no term).
export function bm25(sentences, k1 = 1.5, b = 0.75) {
  const docs = sentences.map((s) => {
    const tf = new Map();
    for (const t of tokens(s)) tf.set(t, (tf.get(t) || 0) + 1);
    return tf;
  });
  const len = docs.map((d) => [...d.values()].reduce((a, x) => a + x, 0));
  const avg = len.reduce((a, x) => a + x, 0) / (len.length || 1) || 1;
  const df = new Map();
  for (const d of docs) for (const t of d.keys()) df.set(t, (df.get(t) || 0) + 1);
  const N = docs.length;
  return {
    score(query) {
      const out = new Float64Array(N);
      for (const t of tokens(query)) {
        const n = df.get(t);
        if (!n) continue;
        const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5));
        for (let i = 0; i < N; i++) {
          const tf = docs[i].get(t);
          if (tf) out[i] += idf * tf / (tf + k1 * (1 - b + b * len[i] / avg));
        }
      }
      return out;
    },
  };
}
