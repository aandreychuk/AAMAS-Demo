# Warehouse protocols

The [Orders worker](../src/orders-runtime.worker.ts) exchanges structured
messages with the renderer (protocol 6). It sends tensors to a local policy
service over HTTP. The optional [native bridge](../runtime/bridge.py)
streams the original lifelong scenario over a loopback WebSocket (protocol 5).
The two simulators share a binary robot record. Only Orders sends complete
order, inventory and conveyor state.

## Orders startup and updates

The renderer sends `activity` with `active: true` for an active view and
`start` with `model: "dmm"` or `"tmm"`. The worker loads the WebAssembly
core and prepares the selected model. It reports progress through
`initialization` and `status` messages. The following fields are a subset
of a typical `hello` response.

```json
{
  "type": "hello",
  "protocol": 6,
  "mode": "orders",
  "generation": 1,
  "tick": 0,
  "map": { "width": 44, "height": 33, "cellSize": 1 },
  "agents": 100,
  "tickRate": 5,
  "model": "dmm",
  "browserRuntime": true
}
```

The full message also identifies the backend and device, layout, playback
state and inference timing. Each simulation reset creates a new generation.

- `sim-snapshot` replaces the current world, including configuration,
  products, demand, inventory, orders, locations, trips, robots, stations,
  boxes and statistics.
- `sim-delta` updates entities by ID and lists removed orders, boxes and
  trips. Apply deltas only within the same generation and in consecutive
  tick order. If a tick is missing, request a `snapshot`.
- `orders-frame` carries a transferable `ArrayBuffer` in `frame`. The
  renderer uses it only with matching `generation` and `tick` values.
  `boxes` supplies the conveyor positions for that tick.
- `metrics` reports inference time, simulation statistics and dashboard
  telemetry. Debug mode also sends `sim-journal` events.

See [the message types](../src/sim/world.ts) and
[the renderer's state store](../src/sim/store.ts) for field definitions and
synchronization. Interpolation affects rendering only.

## Policy HTTP requests

The [policy client](../src/local-mlx.ts) sends requests to
`/__mlx/warehouse/N?model=dmm` or `/__mlx/warehouse/N?model=tmm` on the same
origin. Replace `N` with the smallest supported slot count that accommodates
the fleet, one of 100, 150, 200, 300 or 1,000. The [CPU test service](../scripts/sim/CPU_POLICY.md)
supports 100 slots only.

| Request | Payload | Response |
| --- | --- | --- |
| `GET` | Empty | Prepare the model. The JSON fields `backend` and `device` identify the provider. |
| `POST` | `int32[N,256]` observations followed by `int32[N,13]` neighbor IDs | `float32[N,5]` action probabilities and a positive `X-MLX-Inference-Ms` header. |

The binary request uses `application/octet-stream`. Each row orders actions
as wait, up, down, left and right. The worker applies movement guidance
and any manual controls, then runs the WebAssembly PIBT planner to select
conflict-free moves. A late response from a previous generation is discarded.

## Binary frame

Both formats use little-endian fields. The native bridge sends each buffer
directly as a WebSocket binary message. A buffer for `N` robots occupies
`16 + 36 × N + 16` bytes.

| Header offset | Type | Meaning |
| ---: | --- | --- |
| 0 | `uint32` | Magic value `0x4d415046` |
| 4 | `uint16` | Protocol version (6 for Orders, 5 for native) |
| 6 | `uint16` | Shipped orders (6) or completed tasks (5), capped at 65,535 |
| 8 | `uint32` | Simulation tick |
| 12 | `uint32` | Robot count |

Each robot record starts at byte `16 + 36 × id`.

| Record offset | Type | Meaning |
| ---: | --- | --- |
| 0 | `uint32` | Robot ID |
| 4 | `float32` | Grid X |
| 8 | `float32` | Grid Y |
| 12 | `uint8` | Status bits |
| 13 | `uint8` | Stage |
| 14 | `uint16` | Pallet ID |
| 16 | `uint32` | Trip ID (6) or task ID (5) |
| 20, 22 | `int16` each | Packing or unloading station X, Y |
| 24, 26 | `int16` each | Reloading station X, Y |
| 28 | `uint8` | Items remaining on the pallet |
| 29 | `uint8` | Pallet capacity (12) |
| 30 | `uint8` | Recovery state |
| 31 | `uint8` | Reserved |
| 32, 34 | `int16` each | Physical pallet X, Y when available |

IDs `0xffff` (pallet) and `0xffffffff` (trip or task) indicate an absent
assignment. In Orders, a relocation can have a pallet ID without a trip ID.
Missing coordinates use `-1`. The compact stage codes are 0 for pickup,
1 for packing or unloading, 2 for reloading and 3 for return to storage.
Orders also uses 0 when idle. Consult the snapshot or delta for the precise
trip stage.

| Status bit | Orders (6) | Native (5) |
| ---: | --- | --- |
| 0 | Position unchanged since last tick | Position unchanged since last frame |
| 1 | Carrying a pallet | Carrying a pallet |
| 2 | Stage or trip changed | Stage or pallet changed |
| 3 | Waiting for, traveling to or performing a reload | Task requires a reload |
| 4 | Robot in recovery | Robot failed |
| 5 | Unused | Repaired robot recovering a dropped pallet |

Recovery codes are 0 for normal operation, 1 for waiting for a tow, 2 for
transport and 3 for repair. Code 4 marks a stranded pallet in Orders or
pallet recovery in the native scenario.

A single 16-byte tow record follows the robot records.

| Record offset | Type | Meaning |
| ---: | --- | --- |
| 0, 4 | `float32` each | Grid X, Y |
| 8 | `uint8` | Vehicle state |
| 9 | `uint8` | Reserved |
| 10 | `uint16` | Target robot or `0xffff` |
| 12 | `uint16` | Queued failures |
| 14 | `uint16` | Reserved |

The vehicle states are 0 for idle, 1 for driving to a robot, 2 for
transport to repair, 3 for returning to the depot and 4 for lifting a robot.
The renderer also accepts older protocol 1–4 frames with version-specific
record lengths.

## Controls

Each line below represents a separate message. The renderer sends an object
to the Orders worker or JSON text to the native WebSocket.

```jsonl
{ "type": "control", "action": "pause" }
{ "type": "control", "action": "step" }
{ "type": "control", "action": "run" }
{ "type": "control", "action": "speed", "value": 2.0 }
{ "type": "control", "action": "control-agent", "agent": 21 }
{ "type": "control", "action": "drive-agent", "agent": 21, "value": 4 }
{ "type": "control", "action": "control-agent", "agent": -1 }
{ "type": "control", "action": "fail", "agent": 21 }
{ "type": "control", "action": "load", "agents": 100 }
{ "type": "control", "action": "stop" }
```

`pause` preserves state. `step` advances one tick while paused and active.
`run` resumes stepping. `stop` starts a fresh simulation paused at tick
zero. `fail` requests a tow. Choosing robot `-1` releases manual control.

Examples specific to Orders follow.

```jsonl
{ "type": "control", "action": "order", "lines": [{ "code": "A", "quantity": 1 }] }
{ "type": "control", "action": "model", "model": "tmm" }
{ "type": "control", "action": "snapshot" }
```

The Orders `layout` control accepts `storageLocations`, `agents` and optional
`floorSpec`, `initialStock` and `denseStorage` fields. The worker validates
the replacement before restarting. The native bridge's `layout` control takes
`pallets` and an optional agent count. It checks access to the service aisles,
writes the revised layout, regenerates 1,000 starts and 4,000 task templates,
and restarts the native process. The default WebSocket address is
`ws://127.0.0.1:18765`.
