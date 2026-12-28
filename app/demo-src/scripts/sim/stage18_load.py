"""Validate continuous demand replays. Export one CSV row per warehouse and a pooled summary."""
import argparse
import csv
import json
from pathlib import Path
from statistics import mean

from stage18_evidence import summarize, verify_samples

SPEC = json.loads(Path(__file__).with_name("stage18-load.json").read_text())
MODELS = ("bfs", "dmm", "tmm")


def load_runs(root, models, partial=False):
    """Pair by actual trace within a catalog, and arrival times and sizes across catalogs."""
    manifest = {m: json.loads((root / f"{m}.json").read_text()) for m in models if m != "bfs"}
    if not manifest:
        raise ValueError("Include at least one neural model to specify the seed set and horizon")
    first = next(iter(manifest.values()))
    seeds, horizon = first["seeds"], first["horizon"]
    for name, meta in manifest.items():
        if (meta["model"] != name or meta["mode"] != "load" or meta["agents"] != SPEC["robots"]
                or meta["horizon"] != horizon or meta["seeds"] != seeds or meta["revisions"] != first["revisions"]):
            raise ValueError("Mismatched run manifests")

    checked = {}
    groups = {}
    for model in models:
        for seed in seeds:
            path = root / f"{model}-after-{seed}.json"
            if partial and not path.exists():
                continue
            report = json.loads(path.read_text())
            runs = report["runs"]
            if (report["schema"] != "demo-aamas/stage18-load-v1" or report["horizon"] != horizon
                    or (report["compute"]["model"] or "bfs") != model
                    or any(report[key] != value for key, value in SPEC.items())):
                raise ValueError(f"Incorrect setup in {path}")
            if not partial and (not report["complete"] or len(runs) != len(SPEC["cases"])):
                raise ValueError(f"Incomplete run in {path}")
            for i, run in enumerate(runs):
                case = SPEC["cases"][i]
                if (run["error"] or run["tick"] != horizon or run["seed"] != seed
                        or any(run[key] != value for key, value in case.items())
                        or run["policy"] != case["tripPolicy"] or run["storagePolicy"] != SPEC["common"]["storagePolicy"]):
                    raise ValueError(f"Invalid run in {path} at case {i}")
                orders = run["shipped"] + run["tails"]
                trace = run["inputTrace"]
                count = len(trace)
                if (count != run["accepted"] or run["acceptedInput"] != run["originalInput"]
                        or len(orders) != count or {o["id"] for o in orders} != set(range(count))
                        or any(o["original"] != trace[o["id"]]["tick"] for o in orders)
                        or len(run["shipped"]) != run["counts"]["shipped"]):
                    raise ValueError(f"Order accounting mismatch in {path} at case {i}")
                for key, fingerprint in [
                    ((seed,), run["initialLayout"]),
                    ((seed, run["productCount"]), run["initialStock"]),
                    ((seed, run["orderRate"]), run["shape"]),
                    ((seed, run["orderRate"], run["productCount"], run["demandPreset"]), run["originalInput"]),
                ]:
                    if checked.setdefault(key, fingerprint) != fingerprint:
                        raise ValueError(f"Unmatched input {key} in {path}")
                groups.setdefault((model, i), []).append(run)
    return {key: group for key, group in groups.items() if len(group) == len(seeds)}


def measure(runs):
    """All intervals are half-open. Assignments and departures on the midpoint belong to the second half."""
    first = runs[0]
    horizon = first["tick"]
    mid = horizon // 2
    duration = (horizon - mid) * len(runs)
    orders = [o for r in runs for o in r["shipped"] + r["tails"]]
    lines = [line for r in runs for row in r["inputTrace"] for line in row["lines"]]
    arrived = sum(o["original"] >= mid for o in orders)
    departed = sum(o["shipped"] >= mid for o in orders)
    queue_mid = sum(o["original"] < mid and (o["assigned"] < 0 or o["assigned"] >= mid) for o in orders)
    queue_end = sum(o["assigned"] < 0 for o in orders)
    pending_mid = sum(o["original"] < mid and (o["shipped"] < 0 or o["shipped"] >= mid) for o in orders)
    totals = summarize(runs)
    if pending_mid + arrived - departed != totals["remaining"]:
        raise ValueError("Inconsistent backlog across windows")

    def avg(key):
        return round(sum(r["secondHalf"][key] for r in runs) / duration, 2)

    products = [len({line["code"] for row in r["inputTrace"] for line in row["lines"]}) for r in runs]
    return dict(**totals, productsUsed=round(mean(products), 2),
                shareLinesABCD=round(sum(line["code"] in ("A", "B", "C", "D") for line in lines) / max(1, len(lines)), 4),
                arrivalsSecondHalf=arrived, shippedSecondHalf=departed,
                inflowPer1000=round(arrived * 1000 / duration, 2), outflowPer1000=round(departed * 1000 / duration, 2),
                pendingMid=pending_mid, pendingChange=arrived-departed, queuedMid=queue_mid, queuedEnd=queue_end,
                unshippedFirstHalf=sum(o["original"] < mid and o["shipped"] < 0 for o in orders),
                idleRobots=avg("idleRobots"), activeArms=avg("activeArms"), waitingStations=avg("waitingForPallet"))


def export(groups, dest, pooled=False):
    with dest.open("w", encoding="utf8", newline="") as file:
        writer = None
        for (model, i), runs in groups.items():
            for subset in ([runs] if pooled else [[run] for run in runs]):
                seeds = " ".join(str(run["seed"]) for run in subset)
                row = dict(model=model, seed=seeds, horizon=subset[0]["tick"], **SPEC["cases"][i], **measure(subset))
                if writer is None:
                    writer = csv.DictWriter(file, fieldnames=row.keys(), lineterminator="\n")
                    writer.writeheader()
                writer.writerow(row)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", type=Path)
    parser.add_argument("--csv", type=Path)
    parser.add_argument("--summary", type=Path, help="Pool orders over all seeds for each case")
    parser.add_argument("--model", action="append", choices=MODELS)
    parser.add_argument("--verify-port", type=int)
    args = parser.parse_args()
    models = args.model or ("dmm", "tmm")
    groups = load_runs(args.root, models)
    if args.csv:
        export(groups, args.csv)
    if args.summary:
        export(groups, args.summary, pooled=True)
    for model in models:
        if args.verify_port and model != "bfs":
            print(model, verify_samples(args.root, model, args.verify_port, range(len(SPEC["cases"]))))
        for i, case in enumerate(SPEC["cases"]):
            print(model, *case.values(), measure(groups[model, i]))


if __name__ == "__main__":
    main()
