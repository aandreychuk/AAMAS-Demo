# Orders worker protocol

The active warehouse simulator runs in a browser worker. The renderer sends
control messages to `orders-runtime.worker.ts`, and the worker publishes
snapshots, deltas, compact robot frames and telemetry. The current protocol
version is 6.

## Startup

The renderer sends `activity` and then `start`.

```jsonl
{ "type": "control", "action": "activity", "active": true }
{ "type": "control", "action": "start", "model": "dmm" }
```

The model is `dmm` or `tmm`. The worker loads the WebAssembly movement core and
prepares the selected policy. In the Pages build, policy inference stays in the
browser through ONNX Runtime Web. In local development, the same client can
send the tensors to the MLX or CPU service at `/__mlx/warehouse/N?model=...`.

A `hello` message identifies the world and the selected backend.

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

`generation` changes whenever the simulation is restarted or reconfigured.
Messages from an older generation must be discarded.

## State messages

- `initialization` reports startup stages and progress.
- `status` reports `planning`, `running`, `paused` or `stopped`.
- `sim-snapshot` replaces the complete world state. It includes configuration,
  products, demand, inventory, orders, locations, trips, robots, stations,
  boxes and statistics.
- `sim-delta` updates entities by ID and lists removed orders, boxes and trips.
  Apply a delta only when its generation matches and its tick follows the
  previous tick. Request a snapshot after a gap.
- `orders-frame` contains a transferable `ArrayBuffer` with compact robot and
  tow-vehicle records. The renderer uses it only for the matching generation
  and tick.
- `metrics` reports inference timing, simulation statistics and dashboard
  telemetry.
- `sim-journal` contains debug events when debug mode is enabled.

The renderer may interpolate positions between frames. Interpolation never
changes the simulation state.

## Policy inference

The worker builds 256 observation tokens and 13 neighbor IDs per robot. The
policy returns five probabilities in this action order.

| Action | ID |
| --- | ---: |
| Wait | 0 |
| Up | 1 |
| Down | 2 |
| Left | 3 |
| Right | 4 |

For the local HTTP adapter, a `POST` to `/__mlx/warehouse/N?model=dmm` or
`/__mlx/warehouse/N?model=tmm` contains an `application/octet-stream` payload.
It stores `int32[N,256]` observations followed by `int32[N,13]` neighbor IDs.
The response is `float32[N,5]` and includes a positive
`X-MLX-Inference-Ms` header. `N` is 100, 150, 200, 300 or 1,000 in the local
service. The Pages adapter uses the same policy result shape and selects the
fixed 100- or 1,000-slot ONNX graph locally.

The WebAssembly core applies manual-control overrides and PIBT shielding after
inference. A late inference response is ignored when the generation changed.

## Compact robot frame

`orders-frame.frame` is a little-endian `ArrayBuffer` with this layout.

- Header: 16 bytes.
- Robot records: 36 bytes per robot.
- Tow-vehicle record: 16 bytes.

| Header offset | Type | Meaning |
| ---: | --- | --- |
| 0 | `uint32` | Magic value `0x4d415046` |
| 4 | `uint16` | Protocol version 6 |
| 6 | `uint16` | Shipped-order count, capped at 65,535 |
| 8 | `uint32` | Simulation tick |
| 12 | `uint32` | Robot count |

Each robot record starts at `16 + 36 × id`.

| Record offset | Type | Meaning |
| ---: | --- | --- |
| 0 | `uint32` | Robot ID |
| 4 | `float32` | Grid X |
| 8 | `float32` | Grid Y |
| 12 | `uint8` | Status bits |
| 13 | `uint8` | Stage |
| 14 | `uint16` | Pallet ID, or `0xffff` |
| 16 | `uint32` | Trip ID, or `0xffffffff` |
| 20, 22 | `int16` each | Packing station X, Y |
| 24, 26 | `int16` each | Reload station X, Y |
| 28 | `uint8` | Items remaining on the pallet |
| 29 | `uint8` | Pallet capacity, normally 12 |
| 30 | `uint8` | Recovery state |
| 31 | `uint8` | Reserved |
| 32, 34 | `int16` each | Physical pallet X, Y, or `-1` |

Status bits are position unchanged, carrying a pallet, stage changed, waiting
or reloading, and recovery. Recovery codes are 0 normal, 1 waiting for tow,
2 being transported, 3 being repaired and 4 recovering a stranded pallet.

The tow record contains vehicle X/Y coordinates, state, target robot and queued
failure count. Vehicle states are idle, driving to a robot, transporting to the
repair station, returning to the depot and lifting.

## Controls

Each control message has `type: "control"`.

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

`pause` preserves state. `step` advances one tick while paused. `run` resumes
stepping. `stop` starts a fresh simulation paused at tick zero. `fail` requests
recovery for a selected robot. Choosing agent `-1` releases manual control.

Orders and policy changes use these additional messages.

```jsonl
{ "type": "control", "action": "order", "lines": [{ "code": "A", "quantity": 1 }] }
{ "type": "control", "action": "model", "model": "tmm" }
{ "type": "control", "action": "snapshot" }
```

The `layout` control accepts `floorSpec`, `storageLocations`, `agents`,
`initialStock` and `denseStorage`. The worker validates the replacement before
restarting the world.
