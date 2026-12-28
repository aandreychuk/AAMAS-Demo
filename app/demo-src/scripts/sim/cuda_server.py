"""Local Windows/Linux warehouse demo. Serve the built site and both FP32 policies on CUDA."""
import argparse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import re
from threading import Lock
from time import perf_counter
from urllib.parse import parse_qs, unquote, urlsplit

import numpy as np
import torch

from stage18_neural import Batch
from torch_policy import APP, Policy


SITE = (APP / "site").resolve()
MIME = {".html": "text/html; charset=utf-8", ".css": "text/css", ".js": "text/javascript",
        ".wasm": "application/wasm", ".json": "application/json", ".svg": "image/svg+xml",
        ".png": "image/png", ".ico": "image/x-icon", ".woff2": "font/woff2", ".mjs": "text/javascript"}


class Runtime:
    def __init__(self):
        torch.set_num_threads(1)
        torch.backends.cudnn.allow_tf32 = False
        torch.backends.cuda.matmul.allow_tf32 = False
        self.device = torch.cuda.get_device_name()
        self.lock = Lock()
        self.policies = {}
        self.plans = {}

    def run(self, name, slots, payload):
        # HTTP threads share GPU state. Keep at most one captured shape per model.
        with self.lock, torch.inference_mode():
            if name not in self.policies:
                self.policies[name] = Policy(name, 'cuda')
            if name not in self.plans or self.plans[name].agents != slots:
                self.plans.pop(name, None)
                self.plans[name] = Batch(self.policies[name], 1, "cuda", slots)
            if payload is None:
                return None
            started = perf_counter()
            scores = self.plans[name].score(payload)
            elapsed = max(.001, 1000 * (perf_counter() - started))
            if not np.isfinite(scores).all() or not np.allclose(scores.sum(-1), 1, atol=.0001):
                raise ValueError("Invalid action distribution")
            return scores.tobytes(), elapsed


class Warehouse(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    timeout = 30

    def log_message(self, *_):
        pass

    def reply(self, data, content_type, ms=None):
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        if ms is not None:
            self.send_header("X-MLX-Inference-Ms", f"{ms:.3f}")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(data)

    def do_GET(self):
        host = f"127.0.0.1:{self.server.server_port}"
        if self.headers.get("Host") != host or self.headers.get("Origin", "http://" + host) != "http://" + host:
            return self.send_error(403)
        url = urlsplit(self.path)
        if not url.path.startswith("/__mlx/"):
            if self.command == "POST":
                return self.send_error(405)
            raw = unquote(url.path).lstrip("/") or "index.html"
            if ":" in raw or "\\" in raw or "\x00" in raw:
                return self.send_error(400)
            path = (SITE / raw).resolve()
            if SITE not in path.parents or path.suffix not in MIME or not path.is_file():
                return self.send_error(404)
            return self.reply(path.read_bytes(), MIME[path.suffix])

        model = parse_qs(url.query).get("model", ["dmm"])[0]
        shape = re.fullmatch(r"/__mlx/warehouse/(100|150|200|300|1000)", url.path)
        if not shape or model not in ("dmm", "tmm"):
            return self.send_error(404)
        slots = int(shape[1])
        payload = None
        if self.command == "POST":
            size = slots * 269 * 4
            if self.headers.get('Content-Length') != str(size) or self.headers.get('Transfer-Encoding'):
                return self.send_error(400)
            payload = bytearray(self.rfile.read(size))
            if len(payload) != size:
                return self.send_error(400)
            values = np.frombuffer(payload, dtype="<i4")
            obs, ids = values[:slots*256], values[slots*256:]
            if obs.min() < 0 or obs.max() > 66 or ids.min() < -1 or ids.max() >= slots:
                return self.send_error(400)
        try:
            response = self.server.runtime.run(model, slots, payload)
        except (RuntimeError, ValueError) as exc:
            print(f"{model}: {exc}", flush=True)
            return self.send_error(500, "CUDA policy inference failed")
        if response is None:
            return self.reply(json.dumps(dict(backend="PyTorch CUDA FP32", device=self.server.runtime.device,
                                              slots=slots)).encode(), "application/json")
        scores, ms = response
        self.reply(scores, "application/octet-stream", ms)

    do_HEAD = do_POST = do_GET


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=4193)
    args = parser.parse_args()
    if not (SITE / 'index.html').is_file():
        parser.error("Build app/site first")
    if not torch.cuda.is_available():
        parser.error("Install CUDA-enabled PyTorch or run the CPU companion")
    with ThreadingHTTPServer(("127.0.0.1", args.port), Warehouse) as server:
        server.runtime = Runtime()
        print(f"{server.runtime.device} ready on http://127.0.0.1:{server.server_port}/", flush=True)
        server.serve_forever()
