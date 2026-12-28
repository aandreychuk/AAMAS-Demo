# Fulfillment Flow simulator

This directory contains the active warehouse simulator used by the demo. The
Orders worker advances customer orders, inventory, packing stations, conveyors,
robots and recovery. A WebAssembly core builds local observations and applies
PIBT conflict shielding. Babylon.js renders the warehouse and its dashboard.

The Pages build runs DMM or TMM entirely in the browser with ONNX Runtime Web.
It tries WebGPU first and falls back to WebAssembly when WebGPU is unavailable
or cannot load the selected graph. Local development can use the same worker
with the MLX service or the CPU test service.

## Build and launch

The public browser build is produced by
`.github/workflows/pages.yml`. To reproduce it locally, run these commands from
the repository root.

```sh
(cd app/demo-src && pnpm install --frozen-lockfile)
VITE_STATIC_RUNTIME=1 \
VITE_BASE_PATH=/AAMAS-Demo/demo/ \
bash app/build.sh
```

The output is written to `app/site`. The static build includes the WebAssembly
movement core, the DMM and TMM ONNX graphs, and the ONNX Runtime Web loader.
It does not contact an inference server.

For the local MLX path, use the launcher after building the frontend.

```sh
bash app/start.command
```

The launcher serves the frontend and the policy endpoint on port 4191. The
[CPU instructions](scripts/sim/CPU_POLICY.md) describe a portable local path
for up to 100 robots.

## Active simulator model

The default run starts with 100 robots, 32 product types and seed 7. The
standard floor is 44 × 33 cells with packing and reload stations defined by the
selected layout. The fleet control can use up to 1,000 robots when the layout
has enough valid start cells.

Each tick follows the same order. The dispatcher assigns orders, pallets and
robots. The selected DMM or TMM policy ranks local movements and communicates
with nearby robots. The WebAssembly core applies PIBT shielding and executes a
conflict-free movement. Packing arms place items in boxes, the conveyor ships
completed boxes, and the supply planner schedules replenishment.

To demonstrate recovery, select a robot and choose **Break & tow**. The tow
vehicle has priority while it approaches the failed robot, loads it, takes it to
the repair station and returns to its depot. A pallet left at the failure cell
remains part of the original assignment. A repaired robot resumes that
assignment after collecting the pallet when necessary.

## Source map

| Component | Role |
| --- | --- |
| [Simulator](src/sim/world.ts) | Advances orders, inventory, trips, stations, boxes and the conveyor. |
| [Orders worker](src/orders-runtime.worker.ts) | Sequences ticks, inference, movement and the [renderer protocol](docs/protocol.md). |
| [Policy client](src/local-mlx.ts) and [browser policy](src/browser-policy.ts) | Select the local service or the browser ONNX adapter for DMM/TMM. |
| [WebAssembly core](assembly/mapf-core.ts) | Builds observations, computes distances and applies PIBT shielding. |
| [Renderer](src/main.ts) and [dashboard](src/orders-dashboard.ts) | Display the warehouse and expose controls, telemetry and layout editing. |
| [Simulation checks](scripts/sim/run.ts) | Exercise dispatch, service, inventory and recovery. |

## Development checks

Use Node.js 22.18 or later from `app/demo-src`.

```sh
pnpm run test:browser-core
pnpm run test:browser-model
pnpm run test:sim s01 messages recovery
pnpm run test:sim
```

For an end-to-end local policy check, keep the MLX service running and use
`pnpm run test:sim mlx`. The [CPU harness](scripts/sim/CPU_POLICY.md) runs the
same lifecycle with its own DMM/TMM service.

Model assets and export commands are documented in
[runtime/README.md](runtime/README.md). The binary messages exchanged by the
renderer and worker are documented in [docs/protocol.md](docs/protocol.md).
