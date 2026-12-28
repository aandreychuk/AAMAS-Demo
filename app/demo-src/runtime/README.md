# Warehouse runtime and model tools

The [Orders app](../README.md) reads the starting layout and robot positions
from [scenarios](scenarios). The exporters, native C++ runner, WebSocket
bridge and [EPIBT adapter](epibt/README.md) are separate research tools.
Building or launching Orders does not require the original PyTorch training
checkpoint, CUDA, or a compiled AOTInductor package.

Run the commands below from `app/demo-src`. Export examples assume that you
have a compatible FastDMM training checkpoint and have set `CHECKPOINT` to
its path. The checkpoint must contain the model arguments and state
dictionary. The supplied inference files cannot be passed directly as that
checkpoint.

## FastDMM ONNX export

The [CPU harness](../scripts/sim/CPU_POLICY.md) uses the supplied 100-slot
FP32 graph in `public/runtime`. To regenerate the graphs, use a Python
environment with PyTorch, NumPy, ONNX, ONNX Script, ONNX Runtime and
`onnxconverter-common`. The following commands overwrite the corresponding
exports.

```sh
python3 runtime/export_fastdmm_onnx.py \
  --checkpoint "$CHECKPOINT" \
  --output public/runtime/fastdmm-0.8m.onnx \
  --agents 100
python3 runtime/convert_fastdmm_fp16.py \
  --input public/runtime/fastdmm-0.8m.onnx \
  --output public/runtime/fastdmm-0.8m-fp16.onnx \
  --agents 100
python3 -m runtime.optimize_fastdmm_webgpu
python3 runtime/resize_fastdmm_onnx.py --agents 1000
```

The FP32 graph takes `observations`, `chat` and a Boolean
`neighbor_padding[1,N,13]` mask. Passing the mask as an input removes a
reduction from the graph. The export replaces the centered logarithm of
a one-hot vector with its two possible values to avoid infinities during
constant folding. It uses opset 20 by default and checks that ONNX Runtime
on CPU selects the same argmax actions as PyTorch for the validation input.

The FP16 conversion preserves FP32 outputs. Across nine deterministic
batches it requires at least 99.5% action agreement with the FP32 graph,
mean absolute error at most 0.01 and probability-sum error at most 0.001.
The WebGPU optimizer fuses normalization and attention blocks. The resize
script constructs 1,000-slot FP32, FP16 and WebGPU FP16 graphs from the
100-slot versions, updating shape constants and expanded empty messages
while retaining the learned weights.

## Agent13DMM browser export

The TMM option uses the checked-in Agent13DMM arrays. To regenerate the fixed
browser graphs, run `python3 runtime/export_agent13_tmm_onnx.py` from this
directory with PyTorch and ONNX installed. The resulting
`agent13-tmm-100.onnx` and `agent13-tmm-1000.onnx` files use the same
`[agents, 256]` / `[agents, 13]` observation contract as the CPU adapter.

### Communication trace

The maze example uses four communication rounds to show how votes change
intent scores. The trace exporter writes cumulative scores and votes for
each round. It checks every round against PyTorch, then compares the last
round with the standard policy output.

```sh
python3 runtime/export_comm_trace_onnx.py \
  --checkpoint "$CHECKPOINT" \
  --output public/runtime/fastdmm-0.8m-comm-trace.onnx \
  --agents 16
```

## Native CUDA package

To run the native simulator, provide a compatible `.pt2` package with its
adjacent `.pt2.json` file or export one locally. Packages depend on the
target GPU architecture and PyTorch/CUDA versions. The exporter requires
PyTorch 2.13 with CUDA, Ninja and matching CUDA development headers. The
original build used `torch==2.13.0+cu126`. For that CUDA 12.6 environment,
the extra compiler and header wheels were installed with the following
command.

```sh
python3 -m pip install nvidia-cuda-nvcc-cu12==12.6.85 nvidia-cuda-cccl-cu12==12.6.77
```

With `CHECKPOINT` set, export the package for the current GPU.

```sh
python3 runtime/export_fastdmm_aoti.py \
  --checkpoint "$CHECKPOINT" \
  --output artifacts/fastdmm.pt2 \
  --validate-agents 2,64,1000,2500
```

The `obs-chat-v1` contract takes `int64[1,N,256]` observations and
`int64[1,N,13]` neighbor IDs. It returns `float32[N,5]` action probabilities.
The default dynamic range is 2 to 2,580 agents. The [native
runner](native-runner/README.md) reads the contract from the package's
JSON sidecar. Keep the two files together.

The FastDMM model definition comes from POGEMA-GPU revision
`60f6801af18273f3fba387258987b27c68e15b10`. See the [MIT license](vendor/fastdmm/LICENSE).
The deterministic return omits a redundant `.float()` call to avoid
inconsistent autocast metadata during AOTI lowering in Torch 2.13.
The first centered-log update already puts the consensus tensor in FP32.

## Original lifelong scenario

This mode runs a continuous sequence of pallet deliveries using FastDMM
and PIBT. The native process advances one step for each request from the
[WebSocket bridge](bridge.py). The frontend receives protocol 5 frames over
`ws://127.0.0.1:18765`. See the [protocol guide](../docs/protocol.md).

Use a Linux or WSL environment with the [native build
requirements](native-runner/README.md). Place the compatible package and
sidecar in `artifacts` as shown above. The wrapper regenerates the
`warehouse-lifelong-44x33` files in `runtime/scenarios` at startup. Save
any custom edits before running it.

```sh
python3 -m pip install -r runtime/requirements.txt
bash runtime/build_native.sh
bash runtime/run_demo.sh artifacts/fastdmm.pt2 --agents 100
```

In a second terminal, start the frontend from `app/demo-src` after installing
the [frontend dependencies](../README.md). Open the URL printed by Vite.

```sh
VITE_MAPF_RUNTIME=server pnpm run dev --host 127.0.0.1 --port 4173
```

The generator writes a 44 × 33 map, 100 start positions, a layout file
and 4,000 task templates by default. Choose a fleet size supported by
both the scenario and the model. The bridge accepts up to 1,000 agents,
subject to the available starts. A positive `--max-steps` sets a finite
horizon. By default the simulator continues until stopped.

### Pallet handling and recovery

A robot collects a pallet, takes it to an unloading bay and returns it
to its original cell. The arm removes one of 12 items per visit. If the
pallet is empty, the robot first takes it to a loading bay on the opposite
edge for a full batch of 12 items. Unloading and reloading each add five
stationary ticks. Pickup and parking each add two. Completed task templates
return to the randomized queue with new assignment IDs.

Empty robots can drive under parked pallets. Loaded robots treat them as
obstacles. The distance tables and PIBT planner permit entry only to a
robot's assigned service bay through its aisle-side edge. Each change of
goal updates the robot's distance table.

The tow vehicle follows a shortest path to a failed robot and has priority
over active robots. The planner reserves the tow vehicle's current and
previous cells. The tow vehicle and failed robot stay outside relational
observations and `agent_chat_ids`. Lifting takes three ticks and repairs
take eight. The repaired robot resumes its assignment after collecting
any pallet left at the failure cell.

### Historical native run

A previous 100-agent FastDMM 0.8M run completed 233 tasks in 600 steps.
It reported 4.88 seconds of native runtime, 4.66 ms mean AOTI inference,
and zero vertex, edge-swap or obstacle collisions. This record describes
the original lifelong task scenario. Orders uses a separate simulation
and counts shipped orders.
