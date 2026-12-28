#!/bin/bash
# Serve the built app and MLX inference on the same loopback port.
set -euo pipefail
cd "$(dirname "$0")"
export PATH="/opt/homebrew/bin:$PATH"
if [[ ! -f site/index.html ]]; then
  printf 'Build the browser app first. Run bash app/build.sh from the repository root.\n' >&2
  exit 1
fi
if [[ ! -x controller-light || controller_light.swift -nt controller-light ]]; then
  if xcrun swiftc controller_light.swift -o controller-light.build; then
    mv -f controller-light.build controller-light
  else
    printf 'DualSense light control is unavailable. Starting the demo.\n' >&2
  fi
fi
exec uv run --python 3.12 --with 'mlx==0.32.4' --with 'aiohttp==3.14.5' --with numpy python mlx_server.py --port "${FASTDMM_MLX_PORT:-4191}"
