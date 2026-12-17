"""Retrieval eval for atlassian-nav: which embedder, and which way of embedding a node, finds the right page.

    python3 tools/eval.py MODEL_DIR [MODEL_DIR ...]      # each dir holds model.onnx, tokenizer.json, meta.json

A node (or workflow) is embedded as several texts: its "card" (title, breadcrumb, description) and each alias.
Three scorers are compared:
  card   cosine to the card only
  max    the best cosine over card and aliases
  blend  0.5 * card + 0.5 * max
Reported per model and scorer: top-1 and top-3 hit rate on answerable queries, and how well the top score
separates answerable queries from the ones with no answer (AUC), which is what an abstain/auto-navigate
threshold needs.
Each query names the app the user is in ("app"); items of that app get APP_BOOST, as in lib/rank.js rank().
"""
import json
import sys
from pathlib import Path

import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer

ROOT = Path(__file__).resolve().parent.parent
MAX_TOKENS = 128
APP_BOOST = 0.03   # must match lib/config.js


class Embedder:
    def __init__(self, d):
        d = Path(d)
        self.name = d.name
        self.meta = json.loads((d / "meta.json").read_text())
        self.tok = Tokenizer.from_file(str(d / "tokenizer.json"))
        self.sess = ort.InferenceSession(str(d / "model.onnx"))

    def __call__(self, texts, kind="document"):
        prompt = self.meta["prompts"].get(kind, "")
        out = []
        for i in range(0, len(texts), 32):
            enc = [self.tok.encode(prompt + t).ids for t in texts[i:i + 32]]
            enc = [e if len(e) <= MAX_TOKENS else e[:MAX_TOKENS - 1] + [e[-1]] for e in enc]
            n = max(map(len, enc))
            ids = np.zeros((len(enc), n), np.int64)
            mask = np.zeros((len(enc), n), np.int64)
            for j, e in enumerate(enc):
                ids[j, :len(e)] = e
                mask[j, :len(e)] = 1
            v = self.sess.run(None, {"input_ids": ids, "attention_mask": mask})[0]
            out.append(v / np.linalg.norm(v, axis=1, keepdims=True))
        return np.concatenate(out)


def card(item):
    # Must match cardText() in lib/rank.js.
    path = " > ".join(item.get("path", []))
    return ". ".join(x for x in [item["title"], path, item.get("desc", "")] if x)


def load():
    g = json.loads((ROOT / "data/navgraph.json").read_text())
    items = g["nodes"] + g["workflows"]
    ev = json.loads((ROOT / "data/eval.json").read_text())
    return items, ev


def auc(pos, neg):
    if not len(pos) or not len(neg):
        return None
    pos, neg = np.asarray(pos), np.asarray(neg)
    return float((pos[:, None] > neg[None, :]).mean() + 0.5 * (pos[:, None] == neg[None, :]).mean())


def run(emb, items, ev):
    cards = emb([card(it) for it in items])
    alias_txt, alias_of = [], []
    for k, it in enumerate(items):
        for a in it.get("aliases", []):
            alias_txt.append(a)
            alias_of.append(k)
    aliases = emb(alias_txt) if alias_txt else np.zeros((0, cards.shape[1]))
    alias_of = np.asarray(alias_of)
    q = emb([e["q"] for e in ev], "query")

    s_card = q @ cards.T
    s_alias = np.full_like(s_card, -1.0)
    sa = q @ aliases.T
    for k in range(len(items)):
        m = alias_of == k
        if m.any():
            s_alias[:, k] = sa[:, m].max(1)
    s_max = np.maximum(s_card, s_alias)
    ids = [it["id"] for it in items]
    apps = np.array([it.get("app") for it in items])
    boost = np.stack([(apps == e.get("app")) * APP_BOOST if e.get("app") else np.zeros(len(items)) for e in ev])
    res = {}
    for name, s in [("card", s_card), ("max", s_max), ("blend", 0.5 * s_card + 0.5 * s_max)]:
        s = s + boost
        top1 = top3 = n = 0
        pos, neg, wrong = [], [], []
        for i, e in enumerate(ev):
            order = np.argsort(-s[i])
            best = float(s[i, order[0]])
            if not e["expect"]:
                neg.append(best)
                continue
            n += 1
            hit1 = ids[order[0]] in e["expect"]
            top1 += hit1
            top3 += any(ids[j] in e["expect"] for j in order[:3])
            pos.append(best)
            if not hit1:
                wrong.append((e["q"], ids[order[0]], e["expect"][0]))
        res[name] = dict(top1=top1 / n, top3=top3 / n, n=n, auc_answerable=auc(pos, neg), wrong=wrong)
    return res


def main():
    items, ev = load()
    for d in sys.argv[1:]:
        emb = Embedder(d)
        r = run(emb, items, ev)
        for name, m in r.items():
            print(f"{emb.name:22s} {name:6s} top1 {m['top1']:.3f} top3 {m['top3']:.3f} "
                  f"n={m['n']} answerable-vs-none AUC {m['auc_answerable']}")
        for w in r["blend"]["wrong"][:15]:
                print("   miss:", w)


if __name__ == "__main__":
    main()
