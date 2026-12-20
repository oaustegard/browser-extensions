// node --test test/sentences.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { splitSentences } from "../lib/sentences.js";

test("splits at sentence ends and drops fragments", () => {
  const s = splitSentences("We train a small model on tool output. It works well. Figure 3. Results improve by 4 points (see Table 2).");
  assert.deepEqual(s, ["We train a small model on tool output.", "Results improve by 4 points (see Table 2)."]);
});

test("does not split inside numbers or before lowercase", () => {
  assert.deepEqual(splitSentences("The score rose to 0.906 on the test set. e.g. this stays joined with the next words here."),
    ["The score rose to 0.906 on the test set. e.g. this stays joined with the next words here."]);
});
