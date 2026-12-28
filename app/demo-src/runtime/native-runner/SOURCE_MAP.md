# Source provenance

The [standalone runner](README.md) extracts the native DMM evaluation path
used in the MAPF-GPU experiments.

| Packaged component | Source component | Purpose |
| --- | --- | --- |
| `src/main.cpp` | native runner adapter | CLI, execution loop, trajectory and metrics output |
| `src/dmm_standalone.cpp` | `lagat/dmm_standalone.cpp` | DMM tokenization, AOTI loading, and action logits |
| `src/lc_mapf_standalone.cpp` | `lagat/lc_mapf_standalone.cpp` | local observation construction |
| `src/mapf_gpt_standalone.cpp` | `lagat/mapf_gpt_standalone.cpp` | shared observation wrapper required by the policy interface |
| `src/policy.cpp` | `lagat/policy.cpp` | policy integration and optional RSE state |
| `src/pibt.cpp` | `lagat/pibt.cpp` | PIBT collision shielding |
| `src/graph.cpp`, `src/instance.cpp`, `src/dist_table.cpp` | `lagat/` graph/instance sources | MovingAI input and exact BFS goal distances |
| remaining `src/` and `include/` files | matching `lagat/` sources | collision tables, metrics, RNG, and utilities |

The bundled files retain the [LaGAT license](licenses/LICENSE-LAGAT).
The runner accepts external model packages. The [AOTI exporter](../export_fastdmm_aoti.py)
writes a JSON sidecar beside each package with the model contract, source
checkpoint digest and compilation settings.

This runner targets one MAPF task at a time. POGEMA-GPU also supports
dynamic multi-environment batching, refill and CUDA-based breadth-first
search.
