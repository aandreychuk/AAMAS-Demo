"""FP32 inference for stage 18, using the original MLX checkpoint arrays.

Same encoder and four deterministic vote rounds as app/mlx_model.py and
app/mlx_agent13.py. Only the real agents in each warehouse are evaluated.
"""
import json
from pathlib import Path
from types import SimpleNamespace

import numpy as np
import torch
import torch.nn.functional as F

APP = Path(__file__).resolve().parents[3]
ENC = "representation_encoder."


class Policy:
    def __init__(self, name, device):
        prefix = "agent13-" if name == "tmm" else ""
        self.cfg = c = SimpleNamespace(**json.loads((APP / (prefix + "config.json")).read_text()))
        self.weights = APP / (prefix + "weights.npz")
        with np.load(self.weights, allow_pickle=False) as archive:
            self.w = {k: torch.tensor(a, device=device, dtype=torch.float32) for k, a in archive.items()}
        self.eps = getattr(c, "norm_eps", 2 ** -23)
        self.head = c.width // c.heads
        self.actions = torch.arange(5, device=device)
        self.forward = self.tmm if name == "tmm" else self.dmm

    def linear(self, x, key):
        return F.linear(x, self.w[key + ".weight"])

    def norm(self, x, key):
        return x * torch.rsqrt(x.square().mean(-1, keepdim=True) + self.eps) * self.w[key + ".weight"]

    def heads(self, x, pieces):
        return x.reshape(len(x), -1, pieces, self.cfg.heads, self.head).permute(2, 0, 3, 1, 4).unbind()

    def attend(self, q, k, v, mask):
        scores = (q @ k.transpose(-1, -2)) * self.head ** -0.5
        values = scores.masked_fill(mask[:, None, None, :], -torch.inf).softmax(-1) @ v
        return values.transpose(1, 2).reshape(len(q), -1, self.cfg.width)

    def encode(self, obs):
        c, w, linear, norm = self.cfg, self.w, self.linear, self.norm
        emb = w[ENC + "token_embedding.weight"]
        grid = emb[obs[:, :121]].reshape(len(obs), 11, 11, c.width).permute(0, 3, 1, 2)
        grid = F.conv2d(grid, w[ENC + "grid_stem.weight"], padding=1)
        for i in range(c.conv_blocks):
            k = f"{ENC}grid_blocks.{i}."
            x = F.conv2d(grid, w[k + "depthwise.weight"], padding=1, groups=c.width).permute(0, 2, 3, 1)
            val, gate = linear(norm(x, k + "norm"), k + "expand").chunk(2, -1)
            grid = grid + linear(val * F.silu(gate), k + "project").permute(0, 3, 1, 2)
        grid = F.avg_pool2d(grid, 3, stride=2).flatten(2).transpose(1, 2)
        grid = grid + w[ENC + "spatial_positions"] + w[ENC + "token_types"][0]
        ids = obs[:, 121:251].reshape(len(obs), 13, 10)
        # Concatenation keeps the boolean padding path exportable on the
        # older PyTorch version used by the checked-in CPU harness.
        pad = torch.cat((torch.zeros((len(obs), 25), dtype=torch.bool, device=obs.device),
                         (ids == c.empty_token_code).all(-1)), 1)
        x = F.silu(linear(emb[ids].flatten(2), ENC + "neighbor_mlp.0"))
        x = linear(x, ENC + "neighbor_mlp.2") + w[ENC + "neighbor_slots"] + w[ENC + "token_types"][1]
        tokens = torch.cat((grid, x), 1)
        for i in range(c.mixer_blocks):
            k = f"{ENC}mixer.{i}."
            q, key, v = self.heads(linear(norm(tokens, k + "attention_norm"), k + "attention.qkv"), 3)
            tokens = tokens + linear(self.attend(q, key, v, pad), k + "attention.output")
            x = F.silu(linear(norm(tokens, k + "ff_norm"), k + "ff.0"))
            tokens = (tokens + linear(x, k + "ff.2")).masked_fill(pad[..., None], 0)
        return norm(tokens, ENC + "output_norm").masked_fill(pad[..., None], 0), pad

    def vote(self, z, own):
        choice = self.linear(own, "pi_head").argmax(-1, keepdim=True)
        target = ((choice == self.actions).float() - 0.2) * 18.420680743952367
        return z + self.cfg.dt * (target - z)

    def dmm(self, obs, chat):
        w, linear, norm = self.w, self.linear, self.norm
        tokens, pad = self.encode(obs)
        mask = torch.cat((pad, chat < 0), 1)
        blocks = [f"communication.blocks.{i}." for i in range(self.cfg.communication_query_blocks)]

        def memory(x, k, source):
            return self.heads(linear(norm(x, k + "memory_norm"), k + source + "_key_value"), 2)

        static = [memory(tokens, k, "static") for k in blocks]
        empty = w["communication.empty_message"][None]
        message = empty.expand(len(obs), -1)
        z = tokens.new_zeros((len(obs), 5))
        for _ in range(self.cfg.n_comm_rounds):
            outgoing = message + linear(z, "z_proj")
            inbox = torch.cat((empty, outgoing))[chat + 1] + w["communication.slot_embedding"]
            x = w["communication.query_token"].expand(len(obs), 1, -1)
            for k, (sk, sv) in zip(blocks, static):
                key, v = memory(inbox, k, "message")
                q, = self.heads(linear(norm(x, k + "query_norm"), k + "query"), 1)
                a = self.attend(q, torch.cat((sk, key), 2), torch.cat((sv, v), 2), mask)
                x = x + linear(a, k + "output")
                val, gate = linear(norm(x, k + "attention_output_norm"), k + "ff_expand").chunk(2, -1)
                x = norm(x + linear(val * F.silu(gate), k + "ff_project"), k + "output_norm")
            z = self.vote(z, x[:, 0])
            message = linear(x[:, 0], "msg_head")
        return z.softmax(-1)

    def tmm(self, obs, chat):
        linear, norm = self.linear, self.norm
        tokens, pad = self.encode(obs)
        context = tokens[:, 25:]
        valid = (chat >= 0) & ~pad[:, 25:]
        mask = torch.cat((pad, ~valid), 1)
        state = context.clone()
        state[:, 0] += self.w["self_marker"]
        state = state.masked_fill(pad[:, 25:, None], 0)
        blocks = [f"blocks.{i}." for i in range(self.cfg.communication_query_blocks)]
        static = [self.heads(linear(norm(tokens, k + "memory_norm"), k + "static_key_value"), 2) for k in blocks]
        message = linear(norm(state[:, 0], "output_norm"), "msg_head")
        z = tokens.new_zeros((len(obs), 5))
        empty = tokens.new_zeros((1, self.cfg.width))
        f = "neighbor_fusion."
        ctx = norm(context, f + "context_norm")
        for _ in range(self.cfg.n_comm_rounds):
            outgoing = message + linear(z, "z_proj")
            inbox = torch.cat((empty, outgoing))[chat + 1].masked_fill(~valid[..., None], 0)
            features = torch.cat((norm(state, f + "state_norm"), ctx, norm(inbox, f + "message_norm")), -1)
            val, gate = linear(features, f + "update").chunk(2, -1)
            update = gate.sigmoid() * linear(F.silu(val), f + "project")
            state = torch.where(valid[..., None], state + update, state)
            for k, (sk, sv) in zip(blocks, static):
                q, key, v = self.heads(linear(norm(state, k + "attention_norm"), k + "dynamic_qkv"), 3)
                a = self.attend(q, torch.cat((sk, key), 2), torch.cat((sv, v), 2), mask)
                state = state + linear(a, k + "attention_output")
                val, gate = linear(norm(state, k + "ff_norm"), k + "ff_expand").chunk(2, -1)
                state = (state + linear(val * F.silu(gate), k + "ff_project")).masked_fill(~valid[..., None], 0)
            own = norm(state[:, 0], "output_norm")
            z = self.vote(z, own)
            message = linear(own, "msg_head")
        return z.softmax(-1)
