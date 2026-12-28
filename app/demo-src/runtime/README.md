# Policy assets and exports

The active Fulfillment Flow build keeps all browser policy assets in
`public/runtime`. The simulator currently ships two selectable policies.

| Policy | Browser graph | Inputs | Output |
| --- | --- | --- | --- |
| DMM | `fastdmm-0.8m.onnx`, `fastdmm-0.8m-1000.onnx` | `int64[1,N,256]`, `int64[1,N,13]`, `bool[1,N,13]` | `float32[N,5]` |
| TMM | `agent13-tmm-100.onnx`, `agent13-tmm-1000.onnx` | `int64[N,256]`, `int64[N,13]` | `float32[N,5]` |

`N` is 100 for a fleet of up to 100 robots and 1,000 for larger fleets. The
browser adapter tries ONNX Runtime Web's WebGPU provider first, then falls back
to WASM. It passes the probabilities to the WebAssembly movement core.
`mapf-core.wasm` contains the observation builder, distance calculations and
PIBT shielding. The 100-slot DMM WebGPU path uses the fused FP16 graph
`fastdmm-0.8m-webgpu-fp16.onnx`.

## Browser build

From the repository root, install the frontend dependencies and run:

```sh
(cd app/demo-src && pnpm install --frozen-lockfile)
VITE_STATIC_RUNTIME=1 \
VITE_BASE_PATH=/AAMAS-Demo/demo/ \
bash app/build.sh
```

`app/build.sh` also copies the ONNX Runtime Web loader modules and WASM
binaries into `public/ort`. The Pages workflow performs the same build and
publishes `app/site` below `/AAMAS-Demo/demo/`.

## Regenerating policy graphs

The DMM exporter requires the compatible training checkpoint and the PyTorch,
NumPy, ONNX, ONNX Runtime and ONNX Script packages used by the exporter.
`CHECKPOINT` must point to the checkpoint file.

```sh
python3 runtime/export_fastdmm_onnx.py \
  --checkpoint "$CHECKPOINT" \
  --output public/runtime/fastdmm-0.8m.onnx \
  --agents 100
python3 runtime/resize_fastdmm_onnx.py --agents 1000
```

The exporter writes a JSON sidecar with the graph contract and validation
metadata. The FP16 and WebGPU optimization scripts are available for local
experiments. The public build keeps the regular FP32 graphs for the fallback
path and the checked-in fused FP16 graph for WebGPU.

TMM graphs are regenerated from the checked-in Agent13DMM arrays.

```sh
python3 runtime/export_agent13_tmm_onnx.py
```

That command writes the fixed 100- and 1,000-slot graphs listed above. The
export wrapper uses the same observation and communication contract as the CPU
adapter.

## Adding a browser policy

Register the policy in `src/browser-policy.ts`, provide a graph for each
supported slot count, add the model to the `PolicyModel` type and expose it in
the setup selector. Keep the graph's input and output contract explicit in the
policy registry and add a numerical validation fixture before publishing it.

The local MLX service and CPU harness are documented in the repository
[README](../../../README.md) and [CPU policy guide](../scripts/sim/CPU_POLICY.md).
The worker message contract is in [docs/protocol.md](../docs/protocol.md).
