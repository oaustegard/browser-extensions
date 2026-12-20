// node --test test/select.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { roundRobin, topK, wordCount } from "../lib/select.js";

const S = ["one two three", "four five", "six seven eight nine", "ten", "eleven twelve"];

test("questions take turns and picks come back in page order", () => {
  const scores = [[5, 1, 0, 0, 4], [0, 9, 8, 0, 0]];
  const p = roundRobin(scores, S, 100);
  assert.deepEqual(p.map((x) => x.i), [0, 1, 2, 3, 4]);
  assert.deepEqual(p.filter((x) => x.r < 2).map((x) => [x.i, x.q]), [[0, 0], [1, 1]]);
});

test("stops once the word budget is reached", () => {
  const p = roundRobin([[5, 1, 0, 0, 4], [0, 9, 8, 0, 0]], S, 4);
  assert.deepEqual(p.map((x) => x.i), [0, 1]);   // 3 + 2 words reach 4
});

test("a sentence two questions both want is taken once", () => {
  const p = roundRobin([[9, 0, 0, 0, 0], [9, 0, 0, 0, 1]], S, 5);
  assert.deepEqual(p.map((x) => [x.i, x.q]), [[0, 0], [4, 1]]);
});

test("typed arrays work, and topK is best first", () => {
  const s = new Float64Array([0.1, 3, -1, 2]);
  assert.deepEqual(topK(s, 2).map((x) => x.i), [1, 3]);
  assert.equal(roundRobin([s], ["a b", "c", "d", "e f g"], 1)[0].i, 1);
  assert.equal(wordCount("  a  b c "), 3);
});
