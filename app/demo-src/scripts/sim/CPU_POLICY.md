# Check order fulfillment on CPU

The CPU harness runs both policies with the same Orders worker and WebAssembly
PIBT planner used by the demo. It starts a temporary HTTP service on loopback.
It leaves the normal MLX server and the worker's request format unchanged.

## Run the checks

Use a current Node.js 22 release with built-in TypeScript support (22.18 or
later), pnpm, and Python 3 with NumPy. Follow the
[build instructions](../../../../README.md) first. Run these commands from
the repository root.

```sh
cd app/demo-src
OPENBLAS_NUM_THREADS=2 python3 -B scripts/sim/verify_agent13_cpu.py
node scripts/sim/cpu-policy.mjs
```

1. The Python check compares the NumPy implementation of Agent13DMM (TMM)
   with the functions in `app/mlx_model.py` and `app/mlx_agent13.py`,
   evaluated with independent CPU operations. It checks encoder tensors,
   votes for all four rounds, consensus scores and probabilities on the
   warehouse fixture and a case with two active and two padded slots.
2. The Node.js check compares DMM actions with
   `app/warehouse-fp32-reference-100.json`. It requires agreement on at
   least 95 of 100 actions. It then runs each model with one manual order
   for one unit of product A. The check fails if the simulator reports an
   error or the unit has not shipped by tick 1,000.

Each tick, the worker receives five action probabilities per slot. DMM uses
`public/runtime/fastdmm-0.8m.onnx` through ONNX Runtime Web with the WASM
provider. The CPU harness evaluates TMM from `app/agent13-weights.npz` through
NumPy. The Pages build uses the checked-in `agent13-tmm-*.onnx` graphs instead.
Both paths use FP32 on CPU. These checks measure numerical agreement and
exercise order fulfillment. They provide no timing data for Metal or WebGPU.

## Try it in the browser

From `app/demo-src`, start the CPU service and leave the terminal open.

```sh
node scripts/sim/cpu-policy.mjs --serve
```

Open [the CPU demo](http://127.0.0.1:4192/) and keep the fleet at 100 robots
or fewer. Select **Order**, enter `A×1` and click **Add**. In **Setup**,
switch the model from DMM to TMM and repeat.
The service serves the frontend built in `app/site` and supports only the
100-slot batch. The interface displays the backend and device reported by
`GET /__mlx/warehouse/100?model=dmm` or `?model=tmm`. Stop the service with
Ctrl+C. For larger batches, use the [regular launcher](../../../../README.md).

## Optional settings

| Variable | Purpose |
| --- | --- |
| `FASTDMM_MLX_PORT` | Override the port. The automated test selects a free port by default. The browser service defaults to 4192. |
| `PYTHON` | Choose the Python executable for the Node.js TMM subprocess. |
| `DEMO_CPU_BLAS_THREADS` | Set the TMM subprocess's OpenBLAS thread count. Defaults to 2. |
| `DEMO_CPU_ASSETS_DIR` | Load all five files listed below from one directory. |
| `DEMO_CPU_REFERENCE_SOURCE_DIR` | Read `mlx_model.py` and `mlx_agent13.py` from this directory for the Python comparison. |

An alternate assets directory must contain `fastdmm-0.8m.onnx`,
`agent13-weights.npz`, `agent13-config.json`, `warehouse-input-100.json`
and `warehouse-fp32-reference-100.json`.

## Recorded CPU result

A previous Linux x86-64 run used seed 7, the default map, 100 robots and
one trip per station (K = 1). DMM matched all 100 reference actions with
zero maximum absolute probability error. TMM matched 400 of 400 votes on
the warehouse input and 16 of 16 on the padded case. Its maximum absolute
probability error was 2.39 × 10⁻⁷.

Both models shipped the order at tick 39, 38 ticks after creation. Each
completed one trip, assembled and shipped one order, and reported
`firstError=null`.
