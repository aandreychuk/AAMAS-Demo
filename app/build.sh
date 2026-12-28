#!/bin/bash
# Build all browser assets into app/site. Set VITE_STATIC_RUNTIME=1 for the
# GitHub Pages build, which runs DMM directly in the browser.
set -euo pipefail
cd "$(dirname "$0")/demo-src"
node scripts/copy-ort-wasm.mjs
node_modules/.bin/asc assembly/mapf-core.ts --config asconfig.json --target release
node_modules/.bin/tsc
node_modules/.bin/vite build --outDir ../site --emptyOutDir
