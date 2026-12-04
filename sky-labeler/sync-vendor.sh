#!/bin/sh
# Refreshes vendor/ from the published experiments site and npm. A Chrome extension cannot
# import code from the web, so the engine, trainer and tokenizer ship inside it; the model
# weights are data and still download from austegard.com on first use.
set -e
cd "$(dirname "$0")/vendor"
EXP=https://austegard.com/experiments
for f in decider-lora-creator/web/creator.js decider-lora-creator/web/backends.js \
         adapter-library/web/engine.js ettin-wgsl-train/web/train.js \
         _lib/wgsl/kernels.js _lib/wgsl/runtime.js \
         _lib/wgsl/train/kernels.js _lib/wgsl/train/nce.js _lib/wgsl/train/spec.js; do
  mkdir -p "$(dirname "$f")"
  curl -fsSL "$EXP/$f" -o "$f"
done
TOK=https://cdn.jsdelivr.net/npm/@huggingface/tokenizers@0.2.0
mkdir -p tokenizers
curl -fsSL "$TOK/dist/tokenizers.mjs" -o tokenizers/tokenizers.mjs
curl -fsSL "$TOK/LICENSE" -o tokenizers/LICENSE
date -u +"fetched %Y-%m-%d from $EXP and $TOK" > SOURCE.txt
