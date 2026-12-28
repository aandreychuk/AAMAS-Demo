"""Check paired stage-18 runs and export per-horizon measurements."""
import argparse
import csv
from http.client import HTTPConnection
import json
import math
from pathlib import Path

import numpy as np

MODES = ("single", "planned", "adaptive")
STORAGE = ("original", "nearest")
PROFILES = ("overlap-high", "overlap-mid", "overlap-low")
MODELS = ("dmm", "tmm")


def verify_samples(root, model, port, indices=range(18)):
    """Check each world in isolation with the demo's 100-slot CPU endpoint."""
    obs = np.full((100, 256), 66, dtype="<i4")
    chat = np.full((100, 13), -1, dtype="<i4")
    same = total = 0
    error = 0.
    conn = HTTPConnection("127.0.0.1", port, timeout=60)
    try:
        for index in indices:
            with np.load(root / f"{model}-sample-{index}.npz", allow_pickle=False) as sample:
                frames, scores = sample["inputs"], sample["scores"]
            agents = scores.shape[1]
            if (agents not in (16, 100) or scores.shape != (len(frames), agents, 5)
                    or frames.shape != (len(frames), agents * 269)):
                raise ValueError("Invalid sample dimensions")
            for frame, actual in zip(frames, scores):
                obs[:agents] = frame[:agents*256].reshape(agents, 256)
                chat[:agents] = frame[agents*256:].reshape(agents, 13)
                conn.request("POST", f"/__mlx/warehouse/100?model={model}", obs.tobytes() + chat.tobytes(),
                             {"Content-Type": "application/octet-stream"})
                reply = conn.getresponse()
                payload = reply.read()
                if reply.status != 200:
                    raise RuntimeError(payload)
                ref = np.frombuffer(payload, dtype="<f4").reshape(100, 5)[:agents]
                same += int((actual.argmax(-1) == ref.argmax(-1)).sum())
                total += len(ref)
                error = max(error, float(np.abs(ref - actual).max()))
    finally:
        conn.close()
    return dict(matching=same, total=total, maxProbabilityError=error)


def load_matrix(root, models=MODELS):
    matrices, inputs = {}, {}
    spec = None
    for model in models:
        meta = json.loads((root / f"{model}.json").read_text())
        if meta.get("mode") == "load":
            raise ValueError("Use stage18_load.py for continuous demand reports")
        current = (meta["seeds"], meta["revisions"], meta["horizon"])
        if meta["model"] != model or spec is not None and current != spec:
            raise ValueError("Inconsistent matrix metadata")
        spec = current
        for seed in meta["seeds"]:
            for side in ("before", "after"):
                path = root / f"{model}-{side}-{seed}.json"
                report = json.loads(path.read_text())
                if (not report["complete"] or report["compute"]["model"] != model
                        or report["horizon"] != meta["horizon"] or report["robots"] != 16):
                    raise ValueError(f"Incomplete or mislabeled report {path}")
                expected = {(profile, storage, policy) for profile in PROFILES for storage in STORAGE for policy in MODES}
                for run in report["runs"]:
                    key = run["profile"], run["storagePolicy"], run["policy"]
                    expected.remove(key)
                    row = model, side, seed, *key
                    if run["error"] or run["seed"] != seed or run["tick"] != meta["horizon"]:
                        raise ValueError(f"Invalid horizon {row}")
                    orders = run["shipped"] + run["tails"]
                    if (run["originalInput"] != run["acceptedInput"] or run["accepted"] != len(orders)
                            or len({o["id"] for o in orders}) != len(orders)
                            or run["counts"]["shipped"] != len(run["shipped"])):
                        raise ValueError(f"Invalid replay {row}")
                    fingerprint = tuple(run[k] for k in ("initialLayout", "initialStock", "originalInput", "accepted"))
                    if inputs.setdefault((seed, run["profile"]), fingerprint) != fingerprint:
                        raise ValueError(f"Unmatched warehouse or demand {row}")
                    matrices[row] = run
                if expected:
                    raise ValueError(f"Missing horizons in {path}")
    return matrices


def summarize(runs):
    ages = [r["tick"] - o["original"] for r in runs for o in r["tails"]]
    latency = sorted(o["shipped"] - o["original"] for r in runs for o in r["shipped"])
    return dict(accepted=len(latency) + len(ages), shipped=len(latency), remaining=len(ages),
                p95=latency[math.ceil(len(latency) * .95) - 1] if latency else None,
                oldest=max(ages, default=0), moves=sum(r["movement"]["total"] for r in runs),
                lifts=sum(r["counts"]["lifts"] for r in runs),
                visits=sum(r["counts"]["stationVisits"] for r in runs),
                longestStop=max(r["movement"]["longestStop"] for r in runs))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", type=Path)
    parser.add_argument("--model", choices=MODELS, action="append")
    parser.add_argument("--csv", type=Path)
    parser.add_argument("--verify-port", type=int, help="Running cpu-policy.mjs --serve on loopback")
    args = parser.parse_args()
    models = args.model or MODELS
    matrix = load_matrix(args.root, models)
    if args.csv:
        with args.csv.open("w", encoding="utf8", newline="") as file:
            writer = csv.writer(file, lineterminator="\n")
            fields = summarize([next(iter(matrix.values()))]).keys()
            writer.writerow(["model", "dispatcher", "seed", "profile", "storage", "trip", *fields])
            for key, run in sorted(matrix.items()):
                writer.writerow([*key, *summarize([run]).values()])
    for model in models:
        if args.verify_port:
            print(model, "batched vs isolated", verify_samples(args.root, model, args.verify_port))
        for storage, policy in [(s, p) for s in STORAGE for p in MODES] + [(None, None)]:
            pairs = [(run, matrix[m, "after", seed, profile, s, p])
                     for (m, side, seed, profile, s, p), run in matrix.items()
                     if model == m and side == "before" and (not storage or (storage, policy) == (s, p))]
            delta = [b["counts"]["shipped"] - a["counts"]["shipped"] for a, b in pairs]
            print(model, storage, policy, "win/tie/loss", sum(d > 0 for d in delta), delta.count(0),
                  sum(d < 0 for d in delta), "range", min(delta), max(delta))
            for rows in zip(*pairs):
                print(summarize(rows))


if __name__ == "__main__":
    main()
