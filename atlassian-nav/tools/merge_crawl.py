"""Apply a crawl patch (see CRAWL.md) to data/navgraph.json and data/eval.json.

    python3 tools/merge_crawl.py patch1.json [patch2.json ...]

Patches apply in order. A node named in "verified" or "fix", and every node in "add", is marked verified.
"notes" is printed, not applied. Exits non-zero, writing nothing, if a patch names an unknown id, adds a
duplicate, or leaves a workflow step or an eval expectation pointing at a removed node.
"""
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
NODE_FIELDS = {"id", "app", "title", "path", "url", "desc", "aliases", "tip", "verified"}


def main():
    gp, ep = ROOT / "data/navgraph.json", ROOT / "data/eval.json"
    g, ev = json.loads(gp.read_text()), json.loads(ep.read_text())
    errors = []
    for f in sys.argv[1:]:
        p = json.loads(Path(f).read_text())
        nodes = {n["id"]: n for n in g["nodes"]}
        g.setdefault("verified_on", {}).update(p.get("verified_on", {}))
        for i in p.get("verified", []):
            if i in nodes: nodes[i]["verified"] = True
            else: errors.append(f"{f}: verified: unknown id {i}")
        for i, ch in p.get("fix", {}).items():
            if i not in nodes: errors.append(f"{f}: fix: unknown id {i}"); continue
            bad = set(ch) - NODE_FIELDS - {"id"}
            if bad: errors.append(f"{f}: fix {i}: unknown fields {sorted(bad)}")
            nodes[i].update({k: v for k, v in ch.items() if k != "id"}, verified=True)
        for n in p.get("add", []):
            if n.get("id") in nodes: errors.append(f"{f}: add: duplicate id {n.get('id')}"); continue
            missing = {"id", "app", "title", "path", "url", "desc", "aliases"} - set(n)
            if missing: errors.append(f"{f}: add {n.get('id')}: missing {sorted(missing)}"); continue
            g["nodes"].append({**n, "verified": True}); nodes[n["id"]] = g["nodes"][-1]
        gone = set(p.get("remove", {}))
        for i in gone - set(nodes): errors.append(f"{f}: remove: unknown id {i}")
        g["nodes"] = [n for n in g["nodes"] if n["id"] not in gone]
        wids = {w["id"] for w in g["workflows"]}
        for w in p.get("workflows_add", []):
            if w["id"] in wids: errors.append(f"{f}: workflows_add: duplicate id {w['id']}")
            else: g["workflows"].append(w)
        ev += p.get("eval_add", [])
        if p.get("notes"): print(f"--- notes from {f}\n" + json.dumps(p["notes"], indent=1, ensure_ascii=False))
    ids = {n["id"] for n in g["nodes"]} | {w["id"] for w in g["workflows"]}
    for w in g["workflows"]:
        for s in w["steps"]:
            if s["node"] not in ids: errors.append(f"workflow {w['id']}: step {s['node']} no longer exists")
    for e in ev:
        for x in e["expect"]:
            if x not in ids: errors.append(f"eval {e['q']!r}: expects {x}, which does not exist")
    if errors:
        print("\n".join(errors), file=sys.stderr); sys.exit(1)
    gp.write_text(json.dumps(g, indent=1, ensure_ascii=False) + "\n")
    ep.write_text(json.dumps(ev, indent=1, ensure_ascii=False) + "\n")
    n = len(g["nodes"]); v = sum(x.get("verified") is True for x in g["nodes"])
    print(f"{n} nodes ({v} verified, {n - v} not), {len(g['workflows'])} workflows, {len(ev)} eval queries")


if __name__ == "__main__":
    main()
