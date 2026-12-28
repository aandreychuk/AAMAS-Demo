# EPIBT warehouse planner

This directory contains a WebAssembly adapter for an orientation-aware
planner. The [TypeScript worker](../../src/epibt/warehouse.worker.ts) and
[example interface](../../src/epibt/warehouse.ts) are retained for reference.
The [Orders demo](../../README.md) has its own planner. The `epibt.html`
page redirects to Orders.

## Planning and playback

Each tick, EPIBT selects a sequence of three, four or five actions and
executes only the first one. A robot can move forward one cell, turn 90°
left or right in place, or wait. The planner can change the remaining
actions on the next tick. Changing the horizon loads a new planner while
preserving the current tick, robot poses, tasks and counters.

The example inspector shows the executed action, the full sequence and
the priority used on the last tick. The map draws the remaining moves
with a dashed line. Playback targets 1 to 1,000 ticks per second. At high
rates the worker batches several ticks between display updates. Throughput
is completed deliveries divided by elapsed ticks. The worker measures
planning time around the call to `epibt_step`.

## Planner source and adapter

The rotation model, operation enumeration, inheritance, reservations and
backtracking come from [Straple/EPIBT](https://github.com/Straple/EPIBT/tree/3808e832593c9fb46b3e119cbb36035cccd830e1)
at revision `3808e832593c9fb46b3e119cbb36035cccd830e1`. See the upstream
[MIT license](vendor/LICENSE). The vendored source uses a serial
implementation of `launch_threads` for WebAssembly. Comments in
[operations.cpp](vendor/src/planner/epibt/operations.cpp) have been
translated into English.

The [adapter](web.cpp) initializes the graph and heuristics and exposes
`epibt_init` and `epibt_step`. It enables rotation and operation inheritance
with a revisit limit of 10. For a two-stop task, priority is the sum of
the orientation-aware distance to the current target and the distance of
the remaining leg. Smaller values are planned first.

## Warehouse configuration

The [configuration parser](../../src/epibt/config.ts) accepts maps like
this one.

```json
{
  "schema": "epibt-warehouse/v2",
  "map": ["#####", "#...#", "#.SD#", "#...#", "#####"],
  "agentCount": 1
}
```

`#` marks an obstacle, `.` an aisle, `S` a pickup bay and `D` a delivery bay.
All three floor types are walkable. A valid map has 2–48 columns, 2–40 rows
and 1–200 robots. It needs at least one bay of each type, paths between
all bays and enough reachable cells for the robots. The same map and
robot count produce the same starts, orientations and task sequence.

The example editor can import and export a draft map and robot count.
It also reads v1 configurations, deriving the robot count from the agent
list and restoring missing bay markers from task coordinates. The
[presets](../../src/epibt/presets.ts) include rack rows, a central junction,
single-cell aisles, staggered gates, switchbacks and nested loops.

## Rebuild the planner

The compiled modules are included. To rebuild them with Emscripten
(the original build used 4.0.23), put `em++` on your path or set `EMXX`
to its location. From `app/demo-src`, run the following command.

```sh
bash runtime/epibt/build.sh
```

The script writes `epibt`, `epibt-4` and `epibt-5` loader and WebAssembly
pairs, plus `epibt-license.txt`, to `public/runtime`. Each pair corresponds
to one planning horizon.
