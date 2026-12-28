"""Check the Agent13DMM CPU translation against the original model source.

Only the original MLX model functions run through this alternate primitive
adapter during the comparison. The production CPU helper does not import it.
The adapter is an independent CPU calculation, not a Metal/MLX result.
"""

import ast
import json
import os
from pathlib import Path
from types import SimpleNamespace

import numpy as np

from cpu_agent13 import Agent13, ACTIONS


def rms(x, weight, eps):
    scale = np.linalg.norm(x.astype(np.float64), axis=-1, keepdims=True) ** 2 / x.shape[-1]
    return (x * weight / np.sqrt(scale + eps)).astype(np.float32)


def probability(x, axis):
    y = np.exp(x.astype(np.float64) - np.max(x, axis=axis, keepdims=True))
    return (y / y.sum(axis=axis, keepdims=True)).astype(np.float32)


def attend(q, k, v, scale, mask):
    logits = np.einsum("...ik,...jk->...ij", q.astype(np.float64), k.astype(np.float64)) * scale
    p = probability(np.where(mask, logits, -np.inf), axis=-1)
    return np.einsum("...ij,...jk->...ik", p, v, dtype=np.float64).astype(np.float32)


def convolve(x, kernel, padding, groups=1):
    """Spatially offset images and sum nine contractions; kernel is OHWI."""
    n, h, w, c = x.shape
    x = np.pad(x, ((0, 0), (padding, padding), (padding, padding), (0, 0)))
    if groups not in (1, c):
        raise ValueError(f"Unexpected groups: {groups}")
    values = np.zeros((n, h, w, kernel.shape[0]), np.float32)
    for dy in range(3):
        for dx in range(3):
            piece = x[:, dy:dy+h, dx:dx+w, :]
            if groups == 1:
                values += np.einsum("nhwi,oi->nhwo", piece, kernel[:, dy, dx, :])
            else:
                values += piece * kernel[:, dy, dx, 0]
    return values


def run_definitions(path, names, scope):
    # The MLX module's eager import creates a Metal device and loads FastDMM.
    # Compile only the named, checked-in function definitions for this test.
    ast_module = ast.parse(path.read_text())
    body = [node for node in ast_module.body if isinstance(node, ast.FunctionDef) and node.name in names]
    assert len(body) == len(names)
    exec(compile(ast.Module(body=body, type_ignores=[]), path, "exec"), scope)


def compare():
    app = Path(__file__).resolve().parents[3]
    assets = Path(os.environ.get("DEMO_CPU_ASSETS_DIR", app))
    sources = Path(os.environ.get("DEMO_CPU_REFERENCE_SOURCE_DIR", app))
    config = assets / "agent13-config.json"
    weights = assets / "agent13-weights.npz"
    fixture = json.loads((assets / "warehouse-input-100.json").read_text())
    obs = np.asarray(fixture["observations"], dtype=np.int32).reshape(-1, 256)
    chat = np.asarray(fixture["chat"], dtype=np.int32).reshape(-1, 13)

    adapter = SimpleNamespace(
        array=np.asarray, eval=lambda *values: None, float32=np.float32, bool_=np.bool_,
        conv2d=convolve, fast=SimpleNamespace(rms_norm=rms, scaled_dot_product_attention=attend),
        sigmoid=lambda x: (1 / (1 + np.exp(-x.astype(np.float64)))).astype(np.float32),
        softmax=probability,
        split=np.split, concatenate=np.concatenate, where=np.where, all=np.all,
        zeros=np.zeros, arange=np.arange, argmax=np.argmax, stack=np.stack,
    )
    scope = dict(mx=adapter, np=np, Path=Path, SimpleNamespace=SimpleNamespace, json=json,
                 encoder="representation_encoder.", __file__=str(assets / "mlx_agent13.py"))
    run_definitions(sources / "mlx_model.py", {"load_model", "silu", "encode_observations"}, scope)
    run_definitions(sources / "mlx_agent13.py", {"load_agent13"}, scope)
    baseline = scope["load_agent13"]()
    cfg, ref_weights = scope["load_model"](config, weights, np.float32)
    cpu = Agent13(config, weights)

    cases = {
        "warehouse-reference": (obs, chat),
        "two-live-two-padding": (
            np.concatenate((obs[:2], np.full((2, 256), 66, dtype=np.int32))),
            np.asarray([([0, 1] + [-1] * 11), ([1, 0] + [-1] * 11), [-1] * 13, [-1] * 13], dtype=np.int32),
        ),
    }
    for case, (observations, neighbors) in cases.items():
        ref_tokens, ref_mask = scope["encode_observations"](observations, cfg, ref_weights, cfg.norm_eps)
        tokens, mask = cpu.encode(observations)
        np.testing.assert_array_equal(mask, ref_mask)
        np.testing.assert_allclose(tokens, ref_tokens, rtol=2e-5, atol=3e-5)
        count = observations.shape[0]
        rounds = cfg.n_comm_rounds
        ref = baseline(observations, neighbors, trace=True)
        reference_consensus = ref[:rounds * count * ACTIONS].reshape(rounds, count, ACTIONS)
        reference_votes = ref[rounds * count * ACTIONS:].reshape(rounds, count)
        consensus, votes = cpu.predict(observations, neighbors, trace=True)
        np.testing.assert_array_equal(votes, reference_votes)
        np.testing.assert_allclose(consensus, reference_consensus, atol=1e-6, rtol=0)
        ref_probabilities = baseline(observations, neighbors)
        probabilities = cpu.predict(observations, neighbors)
        np.testing.assert_allclose(probabilities, ref_probabilities, atol=1e-6, rtol=0)
        print(json.dumps({
            "case": case, "roundVotesMatch": int(votes.size),
            "maxEncoderError": float(np.abs(tokens - ref_tokens).max()),
            "maxProbabilityError": float(np.abs(probabilities - ref_probabilities).max()),
        }))


if __name__ == "__main__":
    compare()
