"""Serve MAPF Operations Deck and run DMM or TMM inference on Apple silicon."""

import argparse
import asyncio
import logging
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from time import perf_counter

from aiohttp import web
import mlx.core as mx
import numpy as np

from mlx_model import policy
from mlx_agent13 import load_agent13

ROOT = Path(__file__).resolve().parent
INPUT_WIDTH = 256 + 13
MAZE_ROUNDS = 4
ACTION_COUNT = 5
SUPPORTED_MODELS = {"warehouse": {100, 150, 200, 300, 1000}, "maze": {16}}


def compute(function, data, slots, vote_noise=None):
    mx.set_default_device(mx.gpu)
    obs = mx.array(data[:slots * 256].reshape(slots, 256))
    chat = mx.array(data[slots * 256:].reshape(slots, 13))
    started = perf_counter()
    result = function(obs, chat) if vote_noise is None else function(obs, chat, mx.array(vote_noise))
    mx.eval(result)
    output = np.asarray(result, dtype="<f4")
    elapsed = (perf_counter() - started) * 1000
    return output.tobytes(), elapsed


def application(port):
    host = f"127.0.0.1:{port}"
    site = ROOT / "site"
    executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="mlx")
    functions = {}
    for name, model in (("dmm", policy), ("tmm", load_agent13())):
        def communication_trace(observations, neighbors, vote_noise, model=model):
            return model(observations, neighbors, trace=True, vote_noise=vote_noise)

        functions[name] = {"warehouse": mx.compile(model), "maze": mx.compile(communication_trace)}
    precision = {"dmm": "FP16", "tmm": "FP32"}
    ready = set()
    initializing = asyncio.Lock()
    light_process = None

    @web.middleware
    async def loopback_only(request, handler):
        if request.host != host:
            raise web.HTTPForbidden()
        origin = request.headers.get("Origin")
        if origin is not None and origin != f"http://{host}":
            raise web.HTTPForbidden()
        return await handler(request)

    async def initialize(model, kind, slots):
        key = (model, kind, slots)
        async with initializing:
            if key in ready:
                return
            inputs = np.empty(slots * INPUT_WIDTH, dtype="<i4")
            inputs[:slots * 256] = 66
            inputs[slots * 256:] = -1
            vote_noise = np.zeros((MAZE_ROUNDS, slots, ACTION_COUNT), dtype=np.float32) if kind == "maze" else None
            await asyncio.get_running_loop().run_in_executor(executor, compute, functions[model][kind], inputs, slots, vote_noise)
            ready.add(key)

    async def model_route(request):
        kind = request.match_info["kind"]
        slots = int(request.match_info["slots"])
        model = request.query.get("model", "dmm")
        if model not in functions or slots not in SUPPORTED_MODELS.get(kind, ()):
            raise web.HTTPNotFound()
        if request.method == "GET":
            await initialize(model, kind, slots)
            return web.json_response({"backend": f"MLX {precision[model]}", "device": "Metal", "slots": slots})
        payload = await request.read()
        token_count = slots * INPUT_WIDTH
        token_bytes = token_count * 4
        noise_shape = (MAZE_ROUNDS, slots, ACTION_COUNT)
        noise_bytes = MAZE_ROUNDS * slots * ACTION_COUNT * 4
        vote_noise = None
        if kind == "maze" and len(payload) == token_bytes + noise_bytes:
            vote_noise = np.frombuffer(payload, dtype="<f4", offset=token_bytes).reshape(noise_shape)
            if not np.isfinite(vote_noise).all():
                raise web.HTTPBadRequest(text="Invalid vote noise")
        elif len(payload) != token_bytes:
            raise web.HTTPBadRequest(text="Unexpected inference input size")
        elif kind == "maze":
            vote_noise = np.zeros(noise_shape, dtype=np.float32)
        data = np.frombuffer(payload, dtype="<i4", count=token_count)
        if np.any(data[:slots * 256] < 0) or np.any(data[:slots * 256] > 66):
            raise web.HTTPBadRequest(text="Invalid observation tokens")
        if np.any(data[slots * 256:] < -1) or np.any(data[slots * 256:] >= slots):
            raise web.HTTPBadRequest(text="Invalid neighbor IDs")
        output, elapsed = await asyncio.get_running_loop().run_in_executor(
            executor, compute, functions[model][kind], data, slots, vote_noise
        )
        return web.Response(
            body=output,
            content_type="application/octet-stream",
            headers={"X-MLX-Inference-Ms": f"{elapsed:.3f}", "Cache-Control": "no-store"},
        )

    async def start(app):
        nonlocal light_process
        await initialize("dmm", "warehouse", 100)
        await initialize("dmm", "maze", 16)
        try:
            light_process = await asyncio.create_subprocess_exec(
                ROOT / "controller-light", stdin=asyncio.subprocess.PIPE,
            )
        except OSError as error:
            logging.warning("DualSense light control is unavailable: %s", error)

    async def stop(app):
        if light_process is not None:
            light_process.stdin.close()
            await light_process.wait()
        executor.shutdown(wait=True)

    async def controller_light(request):
        state = await request.read()
        if state not in (b"0", b"1"):
            raise web.HTTPBadRequest(text="Expected a warehouse failure state of 0 or 1")
        if light_process is None or light_process.returncode is not None:
            raise web.HTTPServiceUnavailable(text="DualSense light control is unavailable")
        try:
            light_process.stdin.write(state + b"\n")
            await light_process.stdin.drain()
        except (BrokenPipeError, ConnectionResetError) as error:
            raise web.HTTPServiceUnavailable(text="DualSense light control is unavailable") from error
        return web.Response(status=204)

    async def index(request):
        return web.FileResponse(site / "index.html")

    app = web.Application(client_max_size=1_100_000, middlewares=[loopback_only])
    app.on_startup.append(start)
    app.on_cleanup.append(stop)
    pattern = r"/__mlx/{kind:warehouse|maze}/{slots:\d+}"
    app.router.add_get(pattern, model_route, allow_head=False)
    app.router.add_post(pattern, model_route)
    app.router.add_post("/__mlx/controller-light", controller_light)
    app.router.add_get("/", index)
    app.router.add_static("/", site)
    return app


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=4190)
    args = parser.parse_args()
    web.run_app(application(args.port), host="127.0.0.1", port=args.port, access_log=None)
