#!/bin/bash
# Build all browser assets into app/site for the local policy servers.
set -euo pipefail
cd "$(dirname "$0")/demo-src"
node_modules/.bin/asc assembly/mapf-core.ts --config asconfig.json --target release
node_modules/.bin/tsc
node_modules/.bin/vite build --outDir ../site --emptyOutDir
