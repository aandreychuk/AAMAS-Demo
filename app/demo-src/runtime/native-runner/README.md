# Native DMM runner

This optional C++ program runs one MovingAI map and scenario using a
compatible DMM, FastDMM or iDMM AOTInductor (AOTI) policy. The [Orders
app](../../README.md) runs its own simulator in a browser worker.

The native runner parses `.map` and `.scen` files, computes exact goal
distances by breadth-first search, and builds 256 observation tokens and
13 neighbor IDs per agent. A policy supplies five action probabilities.
The runner supports soft collision handling, PIBT shielding and optional
repeat-state escape (RSE).

## Requirements

- Linux with a compatible NVIDIA GPU and CUDA environment.
- Python 3 with CUDA-enabled PyTorch 2.13. The smoke script specifically
  checks for `2.13.0+cu126`.
- CMake 3.20 or newer, Ninja, a C++20 compiler and OpenMP. The recorded
  build used GCC and G++ 11.
- A compatible `.pt2` package and its adjacent `.pt2.json` file. Supply
  these separately or follow the [CUDA export instructions](../README.md).
  Rebuild the package if the GPU architecture or runtime is incompatible.

## Build and run

Run all commands from `app/demo-src` in the Python environment described
above. The build wrapper configures CMake and selects the PyTorch ABI
reported by Python.

```sh
CC=gcc-11 CXX=g++-11 bash runtime/build_native.sh
```

The included [test scenario](examples/test01.scen) has three agents. This
example assumes that the model is at `artifacts/fastdmm.pt2`.

```sh
mkdir -p runtime/runs
runtime/native-runner/build/dmm_native_runner \
  --map runtime/native-runner/examples/test01.map \
  --scen runtime/native-runner/examples/test01.scen \
  --model artifacts/fastdmm.pt2 \
  --num-agents 3 \
  --max-steps 128 \
  --mode pibt \
  --sampling deterministic \
  --escape-repeated-states \
  --max-repeat-retries 16 \
  --output-prefix runtime/runs/result
```

| Output in `runtime/runs` | Contents |
| --- | --- |
| `result.summary.json` | Status, costs, runtime and collision diagnostics, also printed to stdout. |
| `result.trajectory.tsv` | Every agent's grid position at every step. |
| `result.decisions.tsv` | Preferred action ranking and executed action. |

Action IDs are `0` wait, `1` up, `2` down, `3` left and `4` right. A solved
run reports `status=solved`. For an unsolved run, the sum of costs (SoC)
and makespan are `-1`.

To stream steps, add `--stream` and use `--max-steps 0` for an unbounded
horizon. The process emits an initial `MAPF_FRAME` line and reads `step`
from standard input before each transition. Send `quit` to end the
session. Streaming keeps no trajectory history in memory. The [lifelong
scenario launcher](../README.md) supplies the warehouse task queue,
repair station and tow depot, and controls this stream through a WebSocket.

## Smoke check

The script rebuilds the executable and checks the three-agent trajectory
for row counts, vertex collisions and edge swaps. Set `DMM_MODEL` explicitly
because the model package is external.

```sh
CC=gcc-11 CXX=g++-11 DMM_MODEL="$PWD/artifacts/fastdmm.pt2" \
  bash runtime/native-runner/run_smoke.sh
```

The check accepts both `solved` and `no_solution` if the trajectory passes
validation. Read `runtime/native-runner/smoke.validation.json` for the status
and step count. The [historical run](VALIDATION.md) used a different policy,
DMM-7M GRPO-500.

## Model contracts and provenance

The loader reads `input_contract` from the sidecar. `obs-chat-v1` takes
observations and chat IDs. `explicit-random-v1` also takes initial
exponential samples and per-round Gumbel samples.

The MAPF graph, tokenizer, model wrapper, PIBT and RSE implementations
come from the native DMM evaluation path used in the MAPF-GPU experiments.
See the [source map](SOURCE_MAP.md) and [LaGAT license](licenses/LICENSE-LAGAT).
