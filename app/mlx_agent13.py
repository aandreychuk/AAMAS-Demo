"""Native inference for the Agent13DMM policy."""

from pathlib import Path

import mlx.core as mx

from mlx_model import encode_observations, load_model, silu


def load_agent13():
    root = Path(__file__).resolve().parent
    cfg, weights = load_model(root / "agent13-config.json", root / "agent13-weights.npz", mx.float32)
    width, heads = cfg.width, cfg.heads
    head_width = width // heads
    scale = head_width ** -0.5
    blocks = [f"blocks.{index}." for index in range(cfg.communication_query_blocks)]
    fusion = "neighbor_fusion."

    def linear(value, name):
        return value @ weights[name + ".weight"]

    def norm(value, name):
        return mx.fast.rms_norm(value, weights[name + ".weight"], eps=cfg.norm_eps)

    def policy(obs, chat, trace=False, vote_noise=None):
        count = obs.shape[0]
        tokens, observation_padding = encode_observations(obs, cfg, weights, cfg.norm_eps)
        context = tokens[:, 25:]
        valid = (chat >= 0) & ~observation_padding[:, 25:]
        self_slot = (mx.arange(13) == 0)[None, :, None]
        state = mx.where(observation_padding[:, 25:, None], 0, context + self_slot * weights["self_marker"])
        allowed = mx.concatenate((~observation_padding, valid), axis=1)[:, None, None, :]
        static_memory = [
            linear(norm(tokens, block + "memory_norm"), block + "static_key_value")
            .reshape(count, 38, 2, heads, head_width).transpose(2, 0, 3, 1, 4)
            for block in blocks
        ]
        message = linear(norm(state[:, 0], "output_norm"), "msg_head")
        consensus = mx.zeros((count, 5), dtype=mx.float32)
        empty = mx.zeros((1, width), dtype=mx.float32)
        rounds, round_votes = [], []
        for round_index in range(cfg.n_comm_rounds):
            outgoing = message + linear(consensus, "z_proj")
            inbox = mx.concatenate((empty, outgoing), axis=0)[chat + 1]
            features = mx.concatenate((
                norm(state, fusion + "state_norm"),
                norm(context, fusion + "context_norm"),
                norm(mx.where(valid[:, :, None], inbox, 0), fusion + "message_norm"),
            ), axis=-1)
            value, gate = mx.split(linear(features, fusion + "update"), 2, axis=-1)
            update = mx.sigmoid(gate) * linear(silu(value), fusion + "project")
            state = mx.where(valid[:, :, None], state + update, state)

            for block, static in zip(blocks, static_memory):
                qkv = linear(norm(state, block + "attention_norm"), block + "dynamic_qkv")
                qkv = qkv.reshape(count, 13, 3, heads, head_width).transpose(2, 0, 3, 1, 4)
                key = mx.concatenate((static[0], qkv[1]), axis=2)
                value = mx.concatenate((static[1], qkv[2]), axis=2)
                attended = mx.fast.scaled_dot_product_attention(qkv[0], key, value, scale=scale, mask=allowed)
                attended = attended.transpose(0, 2, 1, 3).reshape(count, 13, width)
                state = state + linear(attended, block + "attention_output")
                value, gate = mx.split(linear(norm(state, block + "ff_norm"), block + "ff_expand"), 2, axis=-1)
                state = mx.where(valid[:, :, None], state + linear(value * silu(gate), block + "ff_project"), 0)

            own = norm(state[:, 0], "output_norm")
            logits = linear(own, "pi_head")
            message = linear(own, "msg_head")
            if vote_noise is not None:
                logits = logits + vote_noise[round_index]
            votes = mx.argmax(logits, axis=-1)
            target = ((votes[:, None] == mx.arange(5)).astype(mx.float32) - 0.2) * 18.420680743952367
            consensus = consensus + cfg.dt * (target - consensus)
            if trace:
                rounds.append(consensus)
                round_votes.append(votes.astype(mx.float32))

        if trace:
            return mx.concatenate((mx.stack(rounds).reshape(-1), mx.stack(round_votes).reshape(-1)))
        return mx.softmax(consensus, axis=-1)

    return policy
