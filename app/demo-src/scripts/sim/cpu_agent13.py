"""The Agent13DMM FP32 computation for the local CPU acceptance harness.

The tensor layout, masking and four-round vote recurrence match mlx_agent13.py
and its shared encoder in mlx_model.py. This is inference from the original
weights, not a simulator heuristic or an MLX/Metal benchmark.
"""

import json
import sys
from pathlib import Path
from types import SimpleNamespace

import numpy as np
from numpy.lib.stride_tricks import sliding_window_view

OBS_WIDTH = 256
NEIGHBORS = 13
SPATIAL = 25
TOKENS = SPATIAL + NEIGHBORS
ACTIONS = 5
TARGET_SCALE = np.float32(18.420680743952367)
ENCODER = "representation_encoder."


def softmax(x):
    exp = np.exp(x - np.max(x, axis=-1, keepdims=True))
    return exp / exp.sum(axis=-1, keepdims=True)


def sigmoid(x):
    z = np.exp(-np.abs(x))
    return np.where(x < 0, z, 1) / (1 + z)


def silu(x):
    return x * sigmoid(x)


def conv3(x, kernel, depthwise=False):
    """NHWC cross-correlation with the checkpoint's OIHW kernel."""
    padded = np.pad(x, ((0, 0), (1, 1), (1, 1), (0, 0)))
    windows = sliding_window_view(padded, (3, 3), axis=(1, 2))  # N,H,W,C,3,3
    if depthwise:
        return np.einsum("nhwcij,cij->nhwc", windows, kernel[:, 0], optimize=False)
    return windows.reshape(*x.shape[:3], -1) @ kernel.reshape(kernel.shape[0], -1).T


class Agent13:
    def __init__(self, config, weights):
        self.cfg = SimpleNamespace(**json.loads(Path(config).read_text()))
        if (self.cfg.architecture != "dmm_agent13" or self.cfg.vocab_size != 67
                or self.cfg.max_num_neighbors != NEIGHBORS or self.cfg.width % self.cfg.heads):
            raise ValueError("Unsupported Agent13DMM checkpoint configuration")
        with np.load(weights, allow_pickle=False) as archive:
            self.w = {name: np.asarray(value, dtype=np.float32) for name, value in archive.items()}
        self.head_width = self.cfg.width // self.cfg.heads
        self.scale = np.float32(self.head_width ** -0.5)

    def linear(self, x, key):
        return x @ self.w[key + ".weight"].T

    def norm(self, x, key):
        return x * (1 / np.sqrt(np.mean(x * x, axis=-1, keepdims=True) + self.cfg.norm_eps)) * self.w[key + ".weight"]

    def split_heads(self, x, pieces):
        count, length, _ = x.shape
        return x.reshape(count, length, pieces, self.cfg.heads, self.head_width).transpose(2, 0, 3, 1, 4)

    def attention(self, query, key, value, allowed):
        scores = (query @ key.swapaxes(-1, -2)) * self.scale
        scores = np.where(allowed[:, None, None, :], scores, -np.inf)
        values = softmax(scores) @ value
        return values.transpose(0, 2, 1, 3).reshape(query.shape[0], query.shape[2], self.cfg.width)

    def encode(self, obs):
        count = obs.shape[0]
        width = self.cfg.width
        emb = self.w[ENCODER + "token_embedding.weight"]
        grid = emb[obs[:, :121]].reshape(count, 11, 11, width)
        grid = conv3(grid, self.w[ENCODER + "grid_stem.weight"])
        for i in range(self.cfg.conv_blocks):
            k = f"{ENCODER}grid_blocks.{i}."
            x = conv3(grid, self.w[k + "depthwise.weight"], depthwise=True)
            value, gate = np.split(self.linear(self.norm(x, k + "norm"), k + "expand"), 2, axis=-1)
            grid = grid + self.linear(value * silu(gate), k + "project")
        # 11 to 5 adaptive pooling: each window is 3x3 with a stride of 2.
        grid = sum(grid[:, dy:dy+10:2, dx:dx+10:2, :] for dy in range(3) for dx in range(3)) * np.float32(1 / 9)
        grid = grid.reshape(count, SPATIAL, width) + self.w[ENCODER + "spatial_positions"] + self.w[ENCODER + "token_types"][0]
        ids = obs[:, 121:251].reshape(count, NEIGHBORS, 10)
        padding = np.concatenate((np.zeros((count, SPATIAL), dtype=bool), (ids == self.cfg.empty_token_code).all(axis=-1)), axis=1)
        neighbors = silu(self.linear(emb[ids].reshape(count, NEIGHBORS, 10 * width), ENCODER + "neighbor_mlp.0"))
        neighbors = self.linear(neighbors, ENCODER + "neighbor_mlp.2") + self.w[ENCODER + "neighbor_slots"] + self.w[ENCODER + "token_types"][1]
        tokens = np.concatenate((grid, neighbors), axis=1)
        for i in range(self.cfg.mixer_blocks):
            k = f"{ENCODER}mixer.{i}."
            query, key, value = self.split_heads(self.linear(self.norm(tokens, k + "attention_norm"), k + "attention.qkv"), 3)
            tokens = tokens + self.linear(self.attention(query, key, value, ~padding), k + "attention.output")
            x = silu(self.linear(self.norm(tokens, k + "ff_norm"), k + "ff.0"))
            tokens = np.where(padding[:, :, None], 0, tokens + self.linear(x, k + "ff.2"))
        return np.where(padding[:, :, None], 0, self.norm(tokens, ENCODER + "output_norm")), padding

    def predict(self, obs, chat, trace=False):
        tokens, padding = self.encode(obs)
        count = obs.shape[0]
        context = tokens[:, SPATIAL:]
        valid = (chat >= 0) & ~padding[:, SPATIAL:]
        state = context.copy()
        state[:, 0] += self.w["self_marker"]
        state = np.where(padding[:, SPATIAL:, None], 0, state)
        allowed = np.concatenate((~padding, valid), axis=1)
        blocks = [f"blocks.{i}." for i in range(self.cfg.communication_query_blocks)]
        static = [self.split_heads(self.linear(self.norm(tokens, k + "memory_norm"), k + "static_key_value"), 2) for k in blocks]
        message = self.linear(self.norm(state[:, 0], "output_norm"), "msg_head")
        consensus = np.zeros((count, ACTIONS), dtype=np.float32)
        empty = np.zeros((1, self.cfg.width), dtype=np.float32)
        fusion = "neighbor_fusion."
        rounds, round_votes = [], []
        for _ in range(self.cfg.n_comm_rounds):
            outgoing = message + self.linear(consensus, "z_proj")
            inbox = np.concatenate((empty, outgoing), axis=0)[chat + 1]
            features = np.concatenate((
                self.norm(state, fusion + "state_norm"),
                self.norm(context, fusion + "context_norm"),
                self.norm(np.where(valid[:, :, None], inbox, 0), fusion + "message_norm"),
            ), axis=-1)
            value, gate = np.split(self.linear(features, fusion + "update"), 2, axis=-1)
            state = np.where(valid[:, :, None], state + sigmoid(gate) * self.linear(silu(value), fusion + "project"), state)
            for k, (static_key, static_value) in zip(blocks, static):
                query, key, value = self.split_heads(self.linear(self.norm(state, k + "attention_norm"), k + "dynamic_qkv"), 3)
                key = np.concatenate((static_key, key), axis=2)
                value = np.concatenate((static_value, value), axis=2)
                state = state + self.linear(self.attention(query, key, value, allowed), k + "attention_output")
                value, gate = np.split(self.linear(self.norm(state, k + "ff_norm"), k + "ff_expand"), 2, axis=-1)
                state = np.where(valid[:, :, None], state + self.linear(value * silu(gate), k + "ff_project"), 0)
            own = self.norm(state[:, 0], "output_norm")
            logits = self.linear(own, "pi_head")
            message = self.linear(own, "msg_head")
            votes = np.argmax(logits, axis=-1)
            target = ((votes[:, None] == np.arange(ACTIONS)).astype(np.float32) - np.float32(0.2)) * TARGET_SCALE
            consensus = consensus + np.float32(self.cfg.dt) * (target - consensus)
            if trace:
                rounds.append(consensus)
                round_votes.append(votes)
        if trace:
            return np.stack(rounds), np.stack(round_votes)
        return softmax(consensus)


def main():
    config, weights, slots_arg = sys.argv[1:]
    slots = int(slots_arg)
    model = Agent13(config, weights)
    tokens = slots * (OBS_WIDTH + NEIGHBORS)
    while payload := sys.stdin.buffer.read(tokens * 4):
        if len(payload) != tokens * 4:
            raise ValueError("Truncated Agent13 input frame")
        data = np.frombuffer(payload, dtype="<i4")
        obs, chat = np.split(data, [slots * OBS_WIDTH])
        output = model.predict(obs.reshape(slots, OBS_WIDTH), chat.reshape(slots, NEIGHBORS))
        sys.stdout.buffer.write(np.asarray(output, dtype="<f4").tobytes())
        sys.stdout.buffer.flush()


if __name__ == "__main__":
    main()
