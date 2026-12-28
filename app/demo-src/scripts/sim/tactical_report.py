"""Require matched inputs and complete windows, then export metrics with scenario and seed."""
import argparse
import csv
import json
from pathlib import Path
from statistics import mean

from stage18_evidence import verify_samples

MODELS = ("bfs", "dmm", "tmm")


def load(path):
    return json.loads(path.read_text(encoding="utf-8"))


def require(ok, source):
    if not ok:
        raise ValueError(f"Inconsistent or incomplete evidence: {source}")


def collect(root, spec):
    common = load(root / "dmm.json")
    seeds = common["seeds"]
    window = spec["window"]
    ticks = window["warmup"] + window["measure"] + window["deadline"]
    common_stock, common_trace, rows = {}, {}, []
    for name in MODELS:
        if name != "bfs" or (root / "bfs.json").exists():
            meta = load(root / f"{name}.json")
            require(meta["model"] == name and meta["mode"] == "tactical" and meta["horizon"] == ticks
                    and meta["seeds"] == seeds and meta["window"] == window and meta["agents"] == spec["robots"]
                    and meta["revisions"] == common["revisions"], name)
            if name == "bfs":
                require(meta["cases"] == spec["cases"] and meta["common"] == spec["common"], name)
        for seed in seeds:
            path = root / f"{name}-after-{seed}.json"
            data = load(path)
            require(data["complete"] and data["seed"] == seed and data["model"] == name
                    and len(data["runs"]) == len(spec["cases"])
                    and all(data[k] == v for k, v in spec.items()), path)
            for scenario, trial in zip(spec["cases"], data["runs"]):
                result = trial["result"]
                opts = {**spec["common"], **scenario}
                require(trial["name"] == scenario["name"] and trial["seed"] == seed and not trial["error"]
                        and trial["tick"] == ticks and result["initialOpen"] + result["arrivals"] - result["exits"]
                        == result["finalOpen"], path)
                # Only compare arrivals with the same generation parameters.
                demand = {k: v for k, v in opts.items() if k.startswith(("order", "demand", "product")) or k == "flow"}
                key = (seed, json.dumps(demand, sort_keys=True))
                require(common_trace.setdefault(key, trial["fingerprint"]) == trial["fingerprint"]
                        and common_stock.setdefault((seed, opts["productCount"]), trial["stock"]) == trial["stock"], path)
                rows.append(dict(model=name, scenario=scenario["name"], seed=seed, rate=opts["orderRate"],
                                 revision=common["revisions"]["after"][:8], fingerprint=trial["fingerprint"],
                                 stock=trial["stock"], **window, **result))
    return rows


def aggregate(rows):
    result = []
    for model, case in dict.fromkeys((r["model"], r["scenario"]) for r in rows):
        group = [r for r in rows if r["model"] == model and r["scenario"] == case]
        averages = {key: round(mean(r[key] for r in group), 3) for key in (
            "inRate", "outRate", "drift", "queue", "peakQueue", "robots", "arms", "robotLoad",
            "armLoad", "blocked", "emptyMoves", "loadedMoves", "deliveriesPerTrip")
            if all(r[key] is not None for r in group)}
        arrivals = sum(r["arrivals"] for r in group)
        on_time = 1 - sum(r["overdue"] for r in group) / arrivals if arrivals else None
        recovery = [r["recovery"] for r in group if r["recovery"] is not None]
        result.append(dict(model=model, scenario=case, seeds=len(group), passed=sum(r["stable"] for r in group),
                           arrivals=arrivals, onTime=round(on_time, 4) if on_time is not None else None,
                           worstP95=max(r["p95"] for r in group) if all(r["p95"] is not None for r in group) else None,
                           maxStop=max(r["maxStop"] for r in group), recovered=len(recovery),
                           meanRecovery=round(mean(recovery), 1) if recovery else None, **averages))
    return result


def export(path, rows):
    with path.open("w", encoding="utf-8", newline="") as stream:
        writer = csv.DictWriter(stream, fieldnames=list(dict.fromkeys(k for r in rows for k in r)), lineterminator="\n")
        writer.writeheader()
        writer.writerows(rows)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", type=Path)
    parser.add_argument("--matrix", type=Path, required=True)
    parser.add_argument("--csv", type=Path, required=True)
    parser.add_argument("--summary", type=Path, required=True)
    parser.add_argument("--verify-port", type=int)
    args = parser.parse_args()
    spec = load(args.matrix)
    rows = collect(args.root, spec)
    if args.verify_port:
        for model in MODELS[1:]:
            print(model, verify_samples(args.root, model, args.verify_port, range(len(spec["cases"]))))
    export(args.csv, rows)
    export(args.summary, aggregate(rows))
    print(f"{len(rows)} matched trials, {len(spec['cases'])} configurations")
