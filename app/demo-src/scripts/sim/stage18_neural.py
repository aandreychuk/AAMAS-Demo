"""Run paired stage-18 matrices on the same FP32 model using isolated warehouses."""
import argparse
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
import hashlib
import io
import json
from pathlib import Path
import shutil
import subprocess
import tempfile
import time
import zipfile

import numpy as np
import torch

from torch_policy import APP, Policy

SEEDS = [7, 19, 37, 71, 113]
OBS, CHAT, ACTIONS = 256, 13, 5
ROOT = APP.parent
SCRIPTS = Path(__file__).resolve().parent


def snapshot(ref, target):
    """Use the exact simulation sources at ref, with the same harness for both."""
    commit = subprocess.check_output(["git", "rev-parse", "--verify", ref + "^{commit}"], cwd=ROOT, text=True).strip()
    archive = subprocess.check_output(["git", "archive", "--format=zip", commit,
        "app/demo-src/src", "app/demo-src/runtime/scenarios", "app/demo-src/public/runtime/mapf-core.wasm",
        "app/demo-src/package.json"], cwd=ROOT)
    with zipfile.ZipFile(io.BytesIO(archive)) as files:
        files.extractall(target)
    src = target / "app/demo-src"
    (src / "scripts/sim").mkdir(parents=True)
    # Historical revisions had the same WASM adapter inside release-core.
    mover = src / "src/sim/planning-mover.ts"
    if not mover.exists():
        shutil.copyfile(SCRIPTS.parent.parent / "src/sim/planning-mover.ts", mover)
    for script in ("release-core.ts", "policy-pipe.ts", "stage18-dispatch.ts", "stage18-load.json", "tactical.ts"):
        shutil.copyfile(SCRIPTS / script, src / "scripts/sim" / script)
    return commit, src


class Batch:
    def __init__(self, policy, worlds, device, agents):
        self.policy = policy
        self.agents = agents
        self.frame = agents * (OBS + CHAT)
        self.frames = torch.zeros((worlds, self.frame), device=device, dtype=torch.int32)
        self.offsets = torch.arange(worlds, device=device)[:, None, None] * self.agents
        self.graph = None
        if device == "cuda":
            stream = torch.cuda.Stream()
            stream.wait_stream(torch.cuda.current_stream())
            with torch.cuda.stream(stream):
                for _ in range(3):
                    self.forward()
            torch.cuda.current_stream().wait_stream(stream)
            self.graph = torch.cuda.CUDAGraph()
            with torch.cuda.graph(self.graph):
                self.output = self.forward()

    def forward(self):
        obs = self.frames[:, :self.agents * OBS].reshape(-1, OBS).long()
        chat = self.frames[:, self.agents * OBS:].reshape(-1, self.agents, CHAT)
        # Only real links are offset. Missing neighbors must remain -1.
        ids = torch.where(chat < 0, -1, self.offsets + chat)
        return self.policy.forward(obs, ids.reshape(-1, CHAT))

    def score(self, data):
        frames = np.frombuffer(data, dtype="<i4").reshape(-1, self.frame)
        chat = frames[:, self.agents * OBS:]
        if chat.min() < -1 or chat.max() >= self.agents:
            raise ValueError("Out-of-world chat ID")
        self.frames.copy_(torch.from_numpy(frames))
        if self.graph is None:
            output = self.forward()
        else:
            self.graph.replay()
            output = self.output
        return output.cpu().numpy().reshape(len(frames), self.agents, ACTIONS)


def checkpoint(args, metadata, spec):
    """Only skip the common complete prefix. Recompute any interrupted batch."""
    model = metadata["model"]
    path = args.out / f"{model}.json"
    if not args.resume or not path.exists():
        return 0
    if json.loads(path.read_text()) != metadata:
        raise ValueError(f"Different run metadata in {path}")
    prefix = len(spec["cases"])
    for seed in args.seed:
        report = args.out / f"{model}-after-{seed}.json"
        if not report.exists():
            return 0
        saved = json.loads(report.read_text())
        if (saved["common"] != spec["common"] or saved["robots"] != spec["robots"]
                or saved["cases"] != spec["cases"][:len(saved["cases"])]):
            raise ValueError(f"Incompatible experiment in {report}")
        count = 0
        for trial in saved["runs"]:
            if trial["error"] or trial["tick"] != args.horizon:
                break
            count += 1
        prefix = min(prefix, count)
    return next((i for i in range(prefix) if not (args.out / f"{model}-sample-{i}.npz").exists()), prefix)


def run_reference(version, args):
    """Use the same immutable simulation snapshot for BFS and both neural policies."""
    revision, src = version
    spec = json.loads(args.matrix.read_text())
    header = dict(model="bfs", mode="tactical", agents=spec["robots"], revisions={"after": revision},
                  seeds=args.seed, horizon=args.horizon, window=spec["window"], cases=spec["cases"], common=spec["common"])
    manifest = args.out / "bfs.json"
    if manifest.exists():
        if not args.resume or json.loads(manifest.read_text()) != header:
            raise ValueError("Different or already started BFS matrix. Use a new output directory.")
    elif any(args.out.glob("bfs-after-*.json")):
        raise ValueError("Cannot resume a BFS run with no version manifest")
    else:
        manifest.write_text(json.dumps(header, indent=2))

    def run_seed(seed):
        path = args.out / f"bfs-after-{seed}.json"
        offset = len(json.loads(path.read_text())["runs"]) if path.exists() else 0
        subprocess.run(["node", "scripts/sim/tactical.ts", "--model", "bfs", "--seed", str(seed),
                        "--matrix", str(args.matrix), "--output", str(path), "--resume-from", str(offset)],
                       cwd=src, check=True)

    with ThreadPoolExecutor(max_workers=min(5, len(args.seed))) as pool:
        list(pool.map(run_seed, args.seed))
    print("bfs complete", flush=True)


def run(name, versions, args):
    jobs = [(side, seed, src) for seed in args.seed for side, (_, src) in versions.items()]
    policy = Policy(name, args.device)
    spec = json.loads((args.matrix or (SCRIPTS / "stage18-load.json")).read_text()) if args.load else None
    batch = Batch(policy, len(jobs), args.device, spec["robots"] if spec else 16)
    mode = "tactical" if args.matrix else "load" if spec else "matched"
    steps = (len(spec["cases"]) if spec else 18) * args.horizon
    metadata = dict(model=name, weights=hashlib.sha256(policy.weights.read_bytes()).hexdigest(),
                    mode=mode, agents=batch.agents, revisions={key: value[0] for key, value in versions.items()}, seeds=args.seed,
                    horizon=args.horizon, torch=torch.__version__, precision="FP32", cuda=torch.version.cuda,
                    hardware=torch.cuda.get_device_name() if args.device == "cuda" else "CPU")
    if args.matrix:
        metadata["window"] = spec["window"]
    offset = checkpoint(args, metadata, spec)
    manifest = args.out / f"{name}.json"
    if not manifest.exists():
        manifest.write_text(json.dumps(metadata, indent=2))
    print(metadata, flush=True)
    print(f"{name}: keeping {offset} complete batches", flush=True)
    start = time.monotonic()
    with ExitStack() as stack:
        workers = []
        for side, seed, src in jobs:
            output = args.out / f"{name}-{side}-{seed}.json"
            command = ["node", "scripts/sim/stage18-dispatch.ts", "--mode", mode, "--include-planned",
                       "--model", name, "--seed", str(seed), "--horizon", str(args.horizon), "--output", str(output)]
            if args.matrix:
                command = ["node", "scripts/sim/tactical.ts", "--model", name, "--seed", str(seed),
                           "--output", str(output), "--matrix", str(args.matrix)]
            if offset:
                command.extend(["--resume-from", str(offset)])
            p = stack.enter_context(subprocess.Popen(command, cwd=src, stdin=subprocess.PIPE, stdout=subprocess.PIPE))
            stack.callback(lambda child=p: child.kill() if child.poll() is None else None)
            workers.append(p)
        size = batch.frame * 4
        data = bytearray(len(workers) * size)
        buffers = [memoryview(data)[i*size:(i+1)*size] for i in range(len(workers))]
        for step in range(offset * args.horizon, steps):
            for p, buf in zip(workers, buffers):
                if p.stdout.readinto(buf) != len(buf):
                    raise RuntimeError(f"Warehouse process {p.pid} stopped at step {step}")
            scores = batch.score(data)
            if step % args.horizon == args.horizon // 2:
                np.savez(args.out / f"{name}-sample-{step // args.horizon}.npz",
                         inputs=np.frombuffer(data, dtype="<i4").reshape(-1, batch.frame), scores=scores)
            for p, row in zip(workers, scores):
                p.stdin.write(row.tobytes())
                p.stdin.flush()
            if (step + 1) % args.horizon == 0 or step == 49:
                print(f"{name} {step+1}/{steps} batches in {time.monotonic()-start:.1f}s", flush=True)
        for p in workers:
            if p.wait() != 0:
                raise RuntimeError(f"Warehouse process {p.pid} failed")
    print(f"{name} complete", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--before", default="52ec35f")
    parser.add_argument("--after", default="5b1d25c")
    parser.add_argument("--device", choices=["cuda", "cpu"], default="cuda")
    parser.add_argument("--seed", action="append", type=int)
    parser.add_argument("--load", action="store_true", help="Continuous High demand trials on --after only")
    parser.add_argument("--matrix", type=Path, help="Tactical cases with warmup, measurement and SLA follow-up")
    parser.add_argument("--with-bfs", action="store_true", help="Run the BFS control on the same tactical revision")
    parser.add_argument("--resume", action="store_true", help="Continue completed load cases from --out")
    parser.add_argument("--horizon", type=int)
    parser.add_argument("--model", choices=["dmm", "tmm"], action="append")
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    if args.with_bfs and not args.matrix:
        parser.error("--with-bfs requires --matrix")
    if args.matrix:
        args.load = True
        args.matrix = args.matrix.resolve()
        window = json.loads(args.matrix.read_text())["window"]
        args.horizon = window["warmup"] + window["measure"] + window["deadline"]
        if args.after == "5b1d25c":
            args.after = "HEAD"
    if args.horizon is None:
        args.horizon = 1000 if args.load else 600
    if not 30 <= args.horizon <= 10000:
        parser.error("Horizon must be between 30 and 10000 ticks")
    args.seed = args.seed or SEEDS
    if len(set(args.seed)) != len(args.seed):
        parser.error("Duplicate seed")
    args.out = args.out.resolve()
    args.out.mkdir(parents=True, exist_ok=True)
    models = args.model or ["dmm", "tmm"]
    if args.resume and not args.load:
        parser.error("--resume requires --load")
    if len(set(models)) != len(models) or (not args.resume and any((args.out / f"{m}.json").exists() for m in models)):
        parser.error("Use a fresh output directory for each model to avoid mixing experiments")
    torch.set_num_threads(1)
    torch.backends.cudnn.allow_tf32 = False
    torch.backends.cuda.matmul.allow_tf32 = False
    with tempfile.TemporaryDirectory() as temp, torch.inference_mode():
        sides = ("after",) if args.load else ("before", "after")
        versions = {side: snapshot(getattr(args, side), Path(temp) / side) for side in sides}
        if args.with_bfs:
            run_reference(versions["after"], args)
        for name in models:
            run(name, versions, args)


if __name__ == "__main__":
    main()
