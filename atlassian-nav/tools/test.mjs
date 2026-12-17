// node tools/test.mjs: checks context parsing, URL filling and the nav graph's integrity.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseContext, fillUrl, normalizeBase, appOf, target } from "../lib/rank.js";

const bases = { jira: "https://tools.example.com/jira", confluence: "https://tools.example.com/confluence", bitbucket: "https://git.example.com" };
assert.equal(normalizeBase(" https://tools.example.com/jira/ "), "https://tools.example.com/jira");
assert.equal(normalizeBase("ftp://x"), null);
assert.equal(appOf("https://tools.example.com/jiraX/browse", bases), null);
assert.equal(appOf("https://tools.example.com/confluence/display/X", bases), "confluence");

let c = parseContext("https://tools.example.com/jira/browse/ABC-123", bases);
assert.deepEqual([c.app, c.project], ["jira", "ABC"]);
c = parseContext("https://tools.example.com/jira/plugins/servlet/project-config/ABC/roles", bases);
assert.equal(c.project, "ABC");
c = parseContext("https://tools.example.com/jira/secure/RapidBoard.jspa?rapidView=42&projectKey=ABC", bases);
assert.deepEqual([c.board, c.project], ["42", "ABC"]);
c = parseContext("https://tools.example.com/confluence/pages/viewpage.action?pageId=99", bases, { "space-key": "DOC", "page-id": "99", "remote-user": "pat" });
assert.deepEqual([c.app, c.space, c.pageId, c.user], ["confluence", "DOC", "99", "pat"]);
c = parseContext("https://tools.example.com/confluence/display/DOC/Home", bases);
assert.equal(c.space, "DOC");
c = parseContext("https://git.example.com/projects/PRJ/repos/api/browse", bases);
assert.deepEqual([c.app, c.bbproject, c.repo], ["bitbucket", "PRJ", "api"]);
c = parseContext("https://git.example.com/users/pat/repos/dots/browse", bases);
assert.deepEqual([c.bbproject, c.repo], ["~PAT", "dots"]);

const node = { app: "jira", url: "/plugins/servlet/project-config/{project}/roles" };
assert.deepEqual(fillUrl(node, { bases, project: "ABC" }), { url: "https://tools.example.com/jira/plugins/servlet/project-config/ABC/roles", missing: [] });
assert.deepEqual(fillUrl(node, { bases }).missing, ["project"]);
assert.deepEqual(fillUrl(node, { bases: {} }).missing, ["base", "project"]);

const g = JSON.parse(readFileSync(new URL("../data/navgraph.json", import.meta.url)));
const VARS = new Set(["project", "board", "space", "pageId", "bbproject", "repo", "user"]);
const byId = {};
for (const n of g.nodes) {
  assert.ok(!byId[n.id], "duplicate id " + n.id);
  byId[n.id] = n;
  assert.ok(["jira", "confluence", "bitbucket"].includes(n.app), n.id);
  assert.ok(n.url.startsWith("/"), n.id + ": url must be a path relative to the app's base");
  for (const [, v] of n.url.matchAll(/\{(\w+)\}/g)) assert.ok(VARS.has(v), `${n.id}: unknown {${v}}`);
}
for (const w of g.workflows) {
  for (const s of w.steps) assert.ok(byId[s.node], `${w.id}: step ${s.node} missing`);
  assert.ok(target(w, byId));
}
const ev = JSON.parse(readFileSync(new URL("../data/eval.json", import.meta.url)));
const all = new Set([...Object.keys(byId), ...g.workflows.map((w) => w.id)]);
for (const e of ev) for (const x of e.expect) assert.ok(all.has(x), `eval "${e.q}": unknown ${x}`);
console.log(`ok: ${g.nodes.length} nodes, ${g.workflows.length} workflows, ${ev.length} eval queries`);
