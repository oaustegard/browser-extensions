// Picking sentences from per-question scores. Pure functions, so test/select.test.mjs can run them in Node.

export const wordCount = (s) => s.split(/\s+/).filter(Boolean).length;

// scores: one array of per-sentence logits per question. Questions take turns, each adding its best sentence
// not yet picked, until the extract reaches `budget` words. Returns [{ i, q, r }] in page order (q = the question
// that picked sentence i, r = the turn it was picked on). Equal shares per question, so a question the page barely answers still gets its
// best few sentences, and one that dominates cannot crowd the others out.
export function roundRobin(scores, sentences, budget) {
  const order = scores.map((s) => [...s.keys()].sort((a, b) => s[b] - s[a]));
  const pos = scores.map(() => 0);
  const taken = new Set(), picks = [];
  let words = 0;
  for (let live = true; live && words < budget;) {
    live = false;
    for (let q = 0; q < scores.length && words < budget; q++) {
      while (pos[q] < order[q].length && taken.has(order[q][pos[q]])) pos[q]++;
      if (pos[q] >= order[q].length) continue;
      const i = order[q][pos[q]++];
      taken.add(i); picks.push({ i, q, r: picks.length }); live = true;
      words += wordCount(sentences[i]);
    }
  }
  return picks.sort((a, b) => a.i - b.i);
}

// The n best sentences for one question, best first: [{ i, score }].
export function topK(scores, n) {
  return [...scores.keys()].sort((a, b) => scores[b] - scores[a]).slice(0, n).map((i) => ({ i, score: scores[i] }));
}

// Support for a summary: for each claim (one array of per-sentence logits per claim), its n best sentences, best
// first, leaving out the sentences in `skip` (the summary itself, and headings). Returns [[{ i, score }]] per claim.
export function supportFor(scores, skip, n) {
  return scores.map((s) => [...s.keys()].filter((i) => !skip.has(i)).sort((a, b) => s[b] - s[a]).slice(0, n)
    .map((i) => ({ i, score: s[i] })));
}
