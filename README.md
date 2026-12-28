# Fulfillment Flow

**An Interactive Testbed for Adaptive Multi-Agent Warehouse Operations.**

[Open the interactive browser demo](https://aandreychuk.github.io/AAMAS-Demo/demo/index.html) · [Watch the 4:56 demonstration](https://aandreychuk.github.io/AAMAS-Demo/) · [Download MOV](https://raw.githubusercontent.com/aandreychuk/AAMAS-Demo/main/docs/demo.mov) · [English captions](docs/demo.en.vtt) · [Run locally](#run-locally)

[![Warehouse with mobile robots, storage racks and packing arms along a central conveyor](docs/warehouse.jpg)](https://aandreychuk.github.io/AAMAS-Demo/)

What happens to an order when a robot carrying one of its pallets breaks down?
Follow the tow vehicle, find out which robot takes over, and track the order
until its box leaves the conveyor. The rest of the warehouse keeps running.

English narration generated with [ElevenLabs](https://elevenlabs.io/).

The default simulation starts with **100 robots, 31 packing stations and 32
product types**. New orders arrive throughout the run. A single order can
require several robots, pallets and trips.

## How it works

1. **Dispatch.** A customer requests products. The dispatcher selects a
   packing station, reserves stock, assigns pallets and robots, and chooses
   where to return pallets after picking.
2. **Movement.** On each tick, the selected neural policy (DMM or TMM)
   uses local observations and communication to rank moves, including
   waiting. The WebAssembly planner uses priority inheritance with
   backtracking (PIBT) to resolve conflicts before the robots move.
3. **Fulfillment.** Packing arms transfer goods to boxes. A box counts as
   shipped when it exits the conveyor. The supply planner orders additional
   inventory, reserves inbound buffer space and accounts for delivery time.
   Robots bring pallets to refill docks.

GitHub Pages hosts the video and a browser build of the interactive simulator.
The Pages build runs DMM and TMM inference locally in the browser with ONNX
Runtime Web. It tries WebGPU first and falls back to WebAssembly when the
browser does not expose a compatible GPU provider. The local setup additionally
provides the MLX backends.

The browser build is published by the `Deploy demo to GitHub Pages` workflow.
It does not send observations to a hosted inference service. The page downloads
the WebAssembly movement core and the checked-in policy graphs, then runs both
simulation and inference on the visitor's device. A new browser policy can be
added by registering its ONNX graph and adapter in the browser policy module.

## Run locally

Use a recent desktop browser with WebGL, Node.js 24 or newer, pnpm 11.25.0
and [uv](https://docs.astral.sh/uv/) for the Python dependencies. The first
setup downloads packages. Clone the repository and build the frontend in Bash.
For a Windows build, see the [PowerShell commands](#nvidia-gpu-on-windows-or-linux).

```sh
git clone https://github.com/aandreychuk/AAMAS-Demo.git
cd AAMAS-Demo
(cd app/demo-src && pnpm install --frozen-lockfile)
bash app/build.sh
```

Choose one server. Keep it running while using the browser. Stop it with
Ctrl+C. Each server serves both the built frontend and the policy endpoint.

### Apple silicon

```sh
bash app/start.command
```

Open [the simulation on port 4191](http://127.0.0.1:4191/).
MLX uses the integrated GPU through Metal. DMM runs in FP16 and TMM in FP32.
The optional controller light uses the Swift compiler from the Xcode
Command Line Tools. Set `FASTDMM_MLX_PORT` to change the port.

### CPU

```sh
cd app/demo-src
uv run --python 3.12 --with numpy node scripts/sim/cpu-policy.mjs --serve
```

Open [the simulation on port 4192](http://127.0.0.1:4192/).
This backend supports up to 100 robots. DMM uses ONNX Runtime Web with
WebAssembly and TMM uses NumPy. Both evaluate the policies in FP32.
See [CPU setup and validation](https://github.com/aandreychuk/AAMAS-Demo/blob/main/app/demo-src/scripts/sim/CPU_POLICY.md)
for instructions with an existing Python installation.

### NVIDIA GPU on Windows or Linux

Use Python with NumPy and a CUDA-enabled build of PyTorch. From the repository
root, the following commands also work in PowerShell without Bash. They use
the included WebAssembly core.

```powershell
cd app/demo-src
pnpm install --frozen-lockfile
pnpm exec tsc
pnpm exec vite build --outDir ../site --emptyOutDir
python -B scripts/sim/cuda_server.py
```

Open [the simulation on port 4193](http://127.0.0.1:4193/).

## Try a run

| Question | What to do | What to watch |
| --- | --- | --- |
| Who handles an order? | Choose **Order**, enter `A×2 B×1` and click **Add**. | Find the order in **Events** and follow its trips to packing and shipment. |
| Can another robot take over? | Select a loaded robot. Use **Take control**, move with WASD, then choose **Break & tow**. | Follow the pallet and the failed robot separately. A handoff depends on the availability of a replacement. |
| How does demand affect service? | Start **Uniform 350 · Central** in **Setup**. Raise the target to 600 orders per 1,000 ticks under **Incoming orders**. | Compare arrivals, shipments, open orders and shipping times in **Telemetry**. |
| What changes when the movement policy changes? | In **Setup → Live controls**, switch between DMM and TMM. | The order queue stays in place. The dispatcher continues to assign work. |
| Where does traffic build up? | Open **Layout**, edit racks or arms, review in 3D and restart. | Compare the busiest approaches to packing stations and refill docks. |

### Interpret the measurements

A tick is one simulation step. Speed controls and inference time affect
wall-clock playback. Shipping time counts ticks from order placement to
conveyor exit. Recently shipped orders and open orders describe different
populations. Read the shipping-time percentiles alongside the size and age of
the open queue.

For example, the edited central floor in the film received 595 orders and
shipped 323 in the 1,000 ticks after demand increased. The open queue grew
by 272, from 58 to 330. The two P95 readings use shipments in the final 100
ticks of each window. These observations describe a single recorded run.
For comparisons, start separate runs with the same layout, seed, incoming
orders and intervention times.

## Tests and research code

After the build, run these checks from the repository root.

```sh
cd app/demo-src
pnpm run test:browser-core
pnpm run test:browser-model
pnpm run test:sim
uv run --python 3.12 --with numpy node scripts/sim/cpu-policy.mjs
```

The simulator suite covers dispatch, service, inventory and fault recovery.
The final command checks DMM against reference actions and follows a manual
order to shipment with each CPU policy.

- [Simulator architecture, controls and source map](https://github.com/aandreychuk/AAMAS-Demo/blob/main/app/demo-src/README.md)
- [Worker protocol](https://github.com/aandreychuk/AAMAS-Demo/blob/main/app/demo-src/docs/protocol.md)
- [Policy assets and export](https://github.com/aandreychuk/AAMAS-Demo/blob/main/app/demo-src/runtime/README.md)
- [Model provenance and third-party notices](https://github.com/aandreychuk/AAMAS-Demo/blob/main/CREDITS.md)
