#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

cargo build --release --target wasm32-unknown-unknown

mkdir -p web/pkg web/assets
cp target/wasm32-unknown-unknown/release/h3_preview.wasm web/assets/preview_widget.wasm
cp target/wasm32-unknown-unknown/release/h3_sim.wasm web/pkg/h3_sim.wasm

WASM_OPT="${WASM_OPT:-$(command -v wasm-opt || true)}"
if [ -x "$WASM_OPT" ] || [ -f "$WASM_OPT" ]; then
    TMP_OPT="web/pkg/h3_sim.opt.wasm"
    if "$WASM_OPT" -O3 \
        --enable-bulk-memory \
        --enable-nontrapping-float-to-int \
        --enable-sign-ext \
        web/pkg/h3_sim.wasm -o "$TMP_OPT" 2>/dev/null; then
        mv "$TMP_OPT" web/pkg/h3_sim.wasm
        echo "wasm-opt applied successfully."
    else
        rm -f "$TMP_OPT"
        echo "Notice: wasm-opt could not optimize this wasm (newer proposal); keeping cargo release wasm."
    fi
fi

SIZE=$(wc -c < web/pkg/h3_sim.wasm)
echo "Built web/pkg/h3_sim.wasm (${SIZE} bytes)"
node scripts/build_network_lobby.mjs
cp LICENSE web/pkg/LICENSE
