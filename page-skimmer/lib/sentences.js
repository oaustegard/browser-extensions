// Sentence splitting for text the panel reads itself (PDFs). content.js, a classic script that cannot import
// modules, has its own copy of SPLIT and the length rules: change them together.

// A sentence ends at . ! ? (optionally followed by a closing quote or bracket) before whitespace and a capital,
// digit or opening quote. Abbreviations like "e.g." and "Dr." are not handled: a short fragment is the cost.
export const SPLIT = /[.!?][)"'\u201d\u2019\]]*\s+(?=[A-Z0-9"'\u201c\u2018(\[])/g;

// Fragments under 4 words or 20 characters are dropped; so is anything over 400 words (a table or a code dump).
export function splitSentences(text) {
  const out = [];
  const cuts = [0, ...[...text.matchAll(SPLIT)].map((m) => m.index + m[0].length), text.length];
  for (let k = 0; k + 1 < cuts.length; k++) {
    const t = text.slice(cuts[k], cuts[k + 1]).replace(/\s+/g, " ").trim();
    const words = t ? t.split(" ").length : 0;
    if (words < 4 || t.length < 20 || words > 400) continue;
    out.push(t);
  }
  return out;
}
