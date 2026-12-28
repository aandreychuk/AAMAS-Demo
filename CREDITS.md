# Model provenance and third-party notices

## Movement policies

The simulator includes two inference policies from MAPF Operations Deck.
The DMM option uses the DMM-0.8M model. The TMM option uses the Agent13DMM
implementation. The configurations and weights are paired as follows.

| Policy | Model definition | Configuration | Weight file |
| --- | --- | --- | --- |
| DMM | [MLX implementation](app/mlx_model.py) | [config.json](app/config.json) | [weights.npz](app/weights.npz) |
| TMM | [MLX implementation](app/mlx_agent13.py) | [agent13-config.json](app/agent13-config.json) | [agent13-weights.npz](app/agent13-weights.npz) |

For the DMM method, see [Vyaltsev et al., Decentralized Master-Mind (2026)](https://arxiv.org/abs/2609.32019)
and the [DMM reference implementation](https://github.com/CognitiveAISystems/DMM).
The demo supplies its own inference exports. The [ONNX metadata](app/demo-src/public/runtime/fastdmm-0.8m.onnx.json)
records the source checkpoint, model shape and validation details.
Local build traces were removed from the ONNX metadata for distribution.

The TMM policy is described in Anton Andreychuk, Valeriy Vyaltsev, Aleksandr
Panov, Konstantin Yakovlev, and Alexey Skrynnik, *Tiny Master-Mind for
Decentralized Multi-Agent Pathfinding via Online Distillation and Optimal
Transport*, accepted to the AAMAS 2027 Main Track and the Findings
proceedings. No preprint is available yet.

## Licensing

The active demo uses the DMM and TMM inference policies described above.
The DMM reference and implementation links are provided in the movement-policy
section. This release does not declare a project-wide license or a separate
license for the bundled model weights.

## Film

The demonstration features the warehouse simulator running with the
original policies. The camera work and playback timing were edited for the
film. English narration was synthesized locally with Kokoro using the
`bm_george` voice.
