# Order fulfillment simulator

The warehouse demo runs a multi-agent pathfinding (MAPF) simulation in a
browser worker. A local inference service evaluates DMM or TMM for each
simulation tick. The worker uses WebAssembly to build observations and
resolve movement conflicts, and Babylon.js renders the resulting warehouse.

## Build and launch

For the GitHub Pages build, set `VITE_STATIC_RUNTIME=1` and
`VITE_BASE_PATH=/AAMAS-Demo/demo/` before running `bash app/build.sh`. This
packages DMM and TMM as ONNX Runtime Web/WASM policies and needs no local
inference server. The Pages deployment is assembled by
`.github/workflows/pages.yml`.

Follow the [repository setup guide](../../README.md) for platform and Python
requirements. From the **repository root**, install the frontend dependencies
and build the app.

```sh
(cd app/demo-src && pnpm install --frozen-lockfile)
bash app/build.sh
```

On a Mac configured for MLX, launch the local service and open
[the warehouse](http://127.0.0.1:4191/).

```sh
bash app/start.command
```

The build compiles `assembly/mapf-core.ts` into WebAssembly and prepares
`app/site`. The launcher serves the frontend and answers inference requests
at the same origin. A plain Vite server or static host supplies only the
frontend. For a CPU run with up to 100 robots, follow the
[CPU instructions](scripts/sim/CPU_POLICY.md).

## Follow an order

1. Select **Order**, enter `A×2 B×1` and click **Add**. In **Events**, expand
   **Detailed lookup and diagnostics** and then **Order queue and lookup**.
   The dispatcher selects a packing station, pallets and robots.
2. Select a robot or its load to see its current trip. An empty robot can
   drive under parked pallets. A loaded robot needs a clear path to its
   destination.
3. Watch the packing arm move items into the order's box. The order becomes
   **Packed** once packing finishes. It counts as **Shipped** when the box
   leaves the outbound conveyor. One order can require several trips.
4. Use **Layout** to change the floor, storage locations and starting
   inventory. Apply the layout to restart. In dense storage, a robot may
   first need to move other pallets to clear a route.

The worker starts with 100 robots, 32 product types and seed 7. The default
44 × 33 floor has 31 packing bays and 31 reloading bays. The layout and
available starting cells constrain the fleet size, up to 1,000 robots.
The policy service evaluates batches of 100, 150, 200, 300 or 1,000 slots,
padding unused slots in the smallest batch that fits the fleet.

To test recovery, select a robot and use **Break & tow**. A failure during
pickup, parking, service or reloading takes effect after that operation.
A loaded robot leaves its pallet at the failure cell. A free robot can take
over the interrupted trip. If none is available, the repaired robot can
resume the work. The tow vehicle spends three ticks lifting the robot.
Repairs take eight ticks.

## Source map

| Component | Role |
| --- | --- |
| [Simulator](src/sim/world.ts) | Advances orders, inventory, trips, stations, boxes and the conveyor. |
| [Orders worker](src/orders-runtime.worker.ts) | Sequences simulation ticks, inference, movement and the [renderer protocol](docs/protocol.md). |
| [Policy client](src/local-mlx.ts) | Sends observation and neighbor tensors and receives action probabilities. |
| [WebAssembly core](assembly/mapf-core.ts) | Computes breadth-first distances, builds observation tokens and runs Priority Inheritance with Backtracking (PIBT). |
| [Renderer](src/main.ts) and [dashboard](src/orders-dashboard.ts) | Display the warehouse and let users inspect, adjust and compare runs. |
| [Simulation checks](scripts/sim/run.ts) | Exercises the simulator, worker, dispatch rules and recovery. |

## Development checks

After building, run these from `app/demo-src` with a Node.js release that
supports running TypeScript directly (22.18 or later).

```sh
pnpm run test:sim s01 messages recovery
pnpm run test:sim
```

The first command runs a small subset. The second runs the default suite,
including a worker check with simulated inference responses. For a live
end-to-end check, leave the regular service running on port 4191 and run
`pnpm run test:sim mlx`. The [CPU harness](scripts/sim/CPU_POLICY.md)
runs that same order check with its own local service.

## Additional research components

The [runtime directory](runtime/README.md) includes FastDMM exporters, a
standalone C++ runner, and a WebSocket bridge for the original lifelong
pallet scenario. Setting `VITE_MAPF_RUNTIME=server` selects that scenario.
Keep it unset for Orders.

The communication maze and [EPIBT warehouse](runtime/epibt/README.md)
remain available as source examples. The `maze.html` and `epibt.html` entry
pages redirect to Order fulfillment. The maze worker records votes and
intent scores over four communication rounds. The EPIBT worker plans motion
for robots that must turn in place before moving forward.
