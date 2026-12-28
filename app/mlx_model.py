"""FastDMM model for the local MLX inference service."""

import json
from pathlib import Path
from types import SimpleNamespace

import mlx.core as mx
import numpy as np

root = Path(__file__).resolve().parent
mx.set_default_device(mx.gpu)
dtype = mx.float16

def load_model(config_file, weights_file, precision):
    config = SimpleNamespace(**json.loads(config_file.read_text()))
    weights = {}
    with np.load(weights_file) as archive:
        for name, value in archive.items():
            weight = mx.array(value).astype(precision)
            if weight.ndim == 4:
                weight = weight.transpose(0, 2, 3, 1)
            elif weight.ndim == 2 and name.endswith('.weight') and name != 'representation_encoder.token_embedding.weight':
                weight = weight.T
            weights[name] = weight
    mx.eval(*weights.values())
    return config, weights


cfg, params = load_model(root / 'config.json', root / 'weights.npz', dtype)
width,heads=cfg.width,cfg.heads
head_width = width//heads
encoder='representation_encoder.'
comm='communication.'
scale=head_width**-0.5

def lin(x,k): return x@params[k+'.weight']
def norm(x,k): return mx.fast.rms_norm(x,params[k+'.weight'],eps=1.1920928955078125e-7)
def silu(x): return x*mx.sigmoid(x)
def memory(x,k,b):
    count = x.shape[0]
    qkv=lin(norm(x,k+'.memory_norm'),k+'.'+b+'_key_value')
    k,v=mx.split(qkv,2,axis=-1)
    return k.reshape(count,-1,heads,head_width).transpose(0,2,1,3),v.reshape(count,-1,heads,head_width).transpose(0,2,1,3)

def encode_observations(obs, config, weights, eps):
    def linear(x, key):
        return x @ weights[key + '.weight']

    def normalize(x, key):
        return mx.fast.rms_norm(x, weights[key + '.weight'], eps=eps)

    width, heads = config.width, config.heads
    head_width = width // heads
    count = obs.shape[0]
    emb=weights[encoder+'token_embedding.weight']
    grid=emb[obs[:, :121]].reshape(count,11,11,width)
    grid=mx.conv2d(grid,weights[encoder+'grid_stem.weight'],padding=1)
    for i in range(config.conv_blocks):
        k=encoder+f'grid_blocks.{i}.'
        x=mx.conv2d(grid,weights[k+'depthwise.weight'],padding=1,groups=width)
        val,gate=mx.split(linear(normalize(x,k+'norm'),k+'expand'),2,axis=-1)
        grid=grid+linear(val*silu(gate),k+'project')
    # The 11 to 5 adaptive pooling windows are 3 cells wide with stride 2.
    grid=sum(grid[:,dy:dy+10:2,dx:dx+10:2,:] for dy in range(3) for dx in range(3))*(1/9)
    grid=grid.reshape(count,25,width)+weights[encoder+'spatial_positions']+weights[encoder+'token_types'][0]
    nids=obs[:,121:251].reshape(count,13,10)
    padding=mx.concatenate((mx.zeros((count,25),dtype=mx.bool_),mx.all(nids==config.empty_token_code,axis=-1)),axis=1)
    neighbors=linear(silu(linear(emb[nids].reshape(count,13,10*width),encoder+'neighbor_mlp.0')),encoder+'neighbor_mlp.2')
    neighbors=neighbors+weights[encoder+'neighbor_slots']+weights[encoder+'token_types'][1]
    tokens=mx.concatenate((grid,neighbors),axis=-2)
    for i in range(config.mixer_blocks):
        k=encoder+f'mixer.{i}.'
        qkv=linear(normalize(tokens,k+'attention_norm'),k+'attention.qkv').reshape(count,38,3,heads,head_width).transpose(2,0,3,1,4)
        q,key,v=qkv[0],qkv[1],qkv[2]
        att=mx.fast.scaled_dot_product_attention(q,key,v,scale=head_width**-0.5,mask=(~padding)[:,None,None,:])
        tokens=tokens+linear(att.transpose(0,2,1,3).reshape(count,38,width),k+'attention.output')
        tokens=tokens+linear(silu(linear(normalize(tokens,k+'ff_norm'),k+'ff.0')),k+'ff.2')
        tokens=mx.where(padding[:,:,None],0,tokens)
    return mx.where(padding[:,:,None],0,normalize(tokens,encoder+'output_norm')), padding


def policy(obs, chat, trace=False, vote_noise=None):
    count = obs.shape[0]
    tokens, padding = encode_observations(obs, cfg, params, 1.1920928955078125e-7)
    blocks=[comm+f'blocks.{i}' for i in range(cfg.communication_query_blocks)]
    static=[memory(tokens,k,'static') for k in blocks]
    allow=(~mx.concatenate((padding,chat<0),axis=1))[:,None,None,:]
    empty=params[comm+'empty_message'][None,:]
    h=mx.broadcast_to(empty,(count,width))
    z=mx.zeros((count,5),dtype=dtype)
    rounds = []
    round_votes = []
    for round_index in range(cfg.n_comm_rounds):
        sender=h+lin(z,'z_proj')
        messages=mx.concatenate((empty,sender),axis=0)[chat+1]+params[comm+'slot_embedding']
        feature=mx.broadcast_to(params[comm+'query_token'],(count,1,width))
        for k,(static_key,static_value) in zip(blocks,static):
            key,v=memory(messages,k,'message')
            key=mx.concatenate((static_key,key),axis=2)
            v=mx.concatenate((static_value,v),axis=2)
            query=lin(norm(feature,k+'.query_norm'),k+'.query').reshape(count,1,heads,head_width).transpose(0,2,1,3)
            att=mx.fast.scaled_dot_product_attention(query,key,v,scale=scale,mask=allow)
            feature=feature+lin(att.reshape(count,1,width),k+'.output')
            val,gate=mx.split(lin(norm(feature,k+'.attention_output_norm'),k+'.ff_expand'),2,axis=-1)
            feature=norm(feature+lin(val*silu(gate),k+'.ff_project'),k+'.output_norm')
        feature=feature[:,0,:]
        logits=lin(feature,'pi_head')
        h=lin(feature,'msg_head')
        logits=mx.where(mx.isnan(logits),0,logits)
        if vote_noise is not None:
            logits=logits+vote_noise[round_index]
        votes=mx.argmax(logits,axis=-1)
        target=((votes[:,None]==mx.arange(5)).astype(mx.float32)-0.2)*18.420680743952367
        z=(z+cfg.dt*(target-z)).astype(dtype)
        if trace:
            rounds.append(z.astype(mx.float32))
            round_votes.append(votes.astype(mx.float32))
    if trace:
        return mx.concatenate((mx.stack(rounds).reshape(-1), mx.stack(round_votes).reshape(-1)))
    return mx.softmax(z.astype(mx.float32),axis=-1)
