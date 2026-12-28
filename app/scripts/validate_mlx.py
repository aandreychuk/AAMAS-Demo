"""Validate the local MLX server against the stored FP32 reference vectors.

Usage: python3 scripts/validate_mlx.py [port] [model]
  port  - mlx_server.py port (default 4191)
  model - dmm (default) or tmm; the reference file only covers dmm.

Posts warehouse-input-100.json to /__mlx/warehouse/100 and compares the
per-agent argmax with warehouse-fp32-reference-100.json.
"""

import json
import sys
import time
import urllib.request
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parent.parent
PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 4191
MODEL = sys.argv[2] if len(sys.argv) > 2 else "dmm"
SLOTS = 100

inputs = json.loads((ROOT / "warehouse-input-100.json").read_text())
reference = np.asarray(json.loads((ROOT / "warehouse-fp32-reference-100.json").read_text()), dtype="<f4")
obs = np.asarray(inputs["observations"], dtype="<i4").reshape(SLOTS, 256)
chat = np.asarray(inputs["chat"], dtype="<i4").reshape(SLOTS, 13)
if np.any(obs < 0) or np.any(obs > 66):
    raise SystemExit("observation token out of range in input vector")
if np.any(chat < -1) or np.any(chat >= SLOTS):
    raise SystemExit("chat id out of range in input vector")
payload = np.concatenate((obs.ravel(), chat.ravel())).tobytes()

url = f"http://127.0.0.1:{PORT}/__mlx/warehouse/{SLOTS}?model={MODEL}"
round_trip_ms = []
server_ms = []
values = None
for attempt in range(6):
    request = urllib.request.Request(url, data=payload, headers={"Content-Type": "application/octet-stream"})
    started = time.perf_counter()
    with urllib.request.urlopen(request, timeout=30) as response:
        server_ms.append(float(response.headers["X-MLX-Inference-Ms"]))
        values = np.frombuffer(response.read(), dtype="<f4").reshape(SLOTS, 5)
    round_trip_ms.append((time.perf_counter() - started) * 1000)

if values.shape != (SLOTS, 5) or not np.isfinite(values).all():
    raise SystemExit(f"unexpected output shape or non-finite values: {values.shape}")
sums = values.sum(axis=1)
if np.any(np.abs(sums - 1) > 1e-3):
    raise SystemExit(f"probabilities do not sum to one (max deviation {np.abs(sums - 1).max():.4f})")

print(f"warm-up call: server {server_ms[0]:.2f} ms, round-trip {round_trip_ms[0]:.1f} ms")
steady_rt, steady_srv = round_trip_ms[1:], server_ms[1:]
print(
    f"steady-state ({len(steady_rt)} calls): round-trip median {np.median(steady_rt):.1f} ms "
    f"(min {min(steady_rt):.1f}, max {max(steady_rt):.1f}); server-side median {np.median(steady_srv):.2f} ms"
)

if reference.size == SLOTS * 5 and MODEL == "dmm":
    reference = reference.reshape(SLOTS, 5)
    agree = int((values.argmax(axis=1) == reference.argmax(axis=1)).sum())
    max_abs = float(np.abs(values - reference).max())
    print(f"argmax agreement with FP32 reference: {agree}/{SLOTS} agents; max |delta| {max_abs:.4f}")
    if agree < 95:
        raise SystemExit("MLX output disagrees with the FP32 reference on more than 5 agents")
else:
    print("reference check skipped (shape or model mismatch)")
print(f"MLX validation OK: model={MODEL}, slots={SLOTS}, port={PORT}")
