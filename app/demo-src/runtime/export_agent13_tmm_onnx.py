"""Export the checked-in Agent13DMM (TMM) weights for browser inference.

The browser runtime uses fixed 100- and 1,000-slot graphs so it can keep the
same observation contract as DMM while avoiding a local Python/MLX service.
"""

import sys
from pathlib import Path

import torch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts" / "sim"))
from torch_policy import Policy  # noqa: E402


class Agent13TMM(torch.nn.Module):
    def __init__(self) -> None:
        super().__init__()
        self.policy = Policy("tmm", "cpu")

    def forward(self, observations: torch.Tensor, chat: torch.Tensor) -> torch.Tensor:
        return self.policy.tmm(observations, chat)


def main() -> None:
    model = Agent13TMM().eval()
    output_dir = ROOT / "public" / "runtime"
    for slots in (100, 1000):
        observations = torch.full((slots, 256), 66, dtype=torch.long)
        chat = torch.full((slots, 13), -1, dtype=torch.long)
        destination = output_dir / f"agent13-tmm-{slots}.onnx"
        torch.onnx.export(
            model,
            (observations, chat),
            str(destination),
            input_names=["observations", "chat"],
            output_names=["action_probabilities"],
            opset_version=13,
            do_constant_folding=True,
        )
        print(f"wrote {destination} ({destination.stat().st_size} bytes)")


if __name__ == "__main__":
    main()
