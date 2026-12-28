# Model provenance and third-party notices

## Movement policies

The simulator includes two inference policies from MAPF Operations Deck.
The DMM option uses FastDMM-0.8M. The TMM option uses the Agent13DMM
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

## Included components

The following notices cover their respective components.

- [FastDMM](app/demo-src/runtime/vendor/fastdmm/LICENSE) — MIT, Alexey Skrynnik.
- [LaGAT](app/demo-src/runtime/native-runner/licenses/LICENSE-LAGAT) — MIT, Prorok Lab. See the [native source map](app/demo-src/runtime/native-runner/SOURCE_MAP.md).
- [EPIBT](app/demo-src/runtime/epibt/vendor/LICENSE) — MIT, straple. See the [adapter notes](app/demo-src/runtime/epibt/README.md).

The release preserves these component licenses. It does not declare a
project-wide license or a separate license for the bundled model weights.

## Film

The demonstration features the warehouse simulator running with the
original policies. The camera work and playback timing were edited for the
film. English narration was synthesized locally with Kokoro using the
`bm_george` voice.
