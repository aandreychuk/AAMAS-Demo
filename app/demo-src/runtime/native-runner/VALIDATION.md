# Historical native validation

The original three-agent [smoke test](run_smoke.sh) ran on September 21,
2026 with an NVIDIA H100 80 GB, PyTorch `2.13.0+cu126`, GCC/G++ 11.4 and a
CMake Release build using C++20. It used the DMM-7M GRPO-500 AOTI package
with SHA-256 digest
`7814a770824dda213fb4b0a3e2936a275e44e68ebd6d7dad7051bb0d8118b280`.
This package is external to the demo.

| Metric | Result |
| --- | ---: |
| Status | Solved |
| Agents at goal | 3 / 3 |
| Episode steps | 3 |
| Sum of costs | 8 |
| Makespan | 3 |
| Trajectory rows | 12 |
| Vertex collisions | 0 |
| Edge swaps | 0 |

The script independently checks trajectory shape, vertex conflicts and
edge swaps. The figures above describe that single native scenario with
the specified policy. See the [runner instructions](README.md) to check a
compatible local package.
