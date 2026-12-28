"""Headless Chromium accepts two real adaptive orders through the test CPU endpoint."""
import argparse
import json
import os
import re
import subprocess
from pathlib import Path

from playwright.sync_api import sync_playwright


parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--chromium", help="Chromium executable; otherwise use Playwright Chromium")
parser.add_argument("--swiftshader", action="store_true")
parser.add_argument("--model", choices=("dmm", "tmm"), action="append")
parser.add_argument("--output", type=Path)
args = parser.parse_args()
app = Path(__file__).resolve().parents[3]
models = args.model or ("dmm", "tmm")
cells = [113, 93, 137, 225, 269, 357, 401, 489, 533, 621]
preset = {
    "schema": "demo-aamas/preset-v1", "width": 44, "height": 33, "agents": 3,
    "storage": cells,
    "stock": [{"cell": cell, "product": i, "remaining": 12} for i, cell in enumerate(cells[:8])],
    "run": {"seed": 1, "maxTripsPerStation": 1, "pickTicks": 3, "fillRatio": .8,
            "storagePolicy": "original", "tripPolicy": "adaptive", "productCount": 8},
    "demand": {"demandPreset": "manual", "orderRate": 0, "demandWeights": [0] * 8},
}
results = []
server = subprocess.Popen(
    ["node", "scripts/sim/cpu-policy.mjs", "--serve"], cwd=app/"demo-src",
    env=dict(os.environ, FASTDMM_MLX_PORT="0"), stdout=subprocess.PIPE, text=True,
)
try:
    line = server.stdout.readline()
    assert "CPU test endpoint ready" in line, line
    base = line.strip().rsplit(" ", 1)[-1]
    matches = re.compile(re.escape(base) + r"/__mlx/warehouse/100\?model=(dmm|tmm)")
    with sync_playwright() as pw:
        flags = ["--disable-dev-shm-usage"]
        if args.swiftshader:
            flags += ["--enable-unsafe-swiftshader", "--use-angle=swiftshader"]
        browser = pw.chromium.launch(executable_path=args.chromium, headless=True, args=flags)
        page = browser.new_page(viewport={"width": 1000, "height": 800}, device_scale_factor=0.6)
        page.route("**/*", lambda route: route.continue_() if route.request.url.startswith(base+"/") else route.abort())
        errors = []
        calls = dict(dmm=[], tmm=[])
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.on("response", lambda r: calls[m[1]].append((r.status, r.header_value("X-MLX-Inference-Ms")))
                if (m := matches.fullmatch(r.url)) and r.request.method == "POST" else None)
        page.goto(base+"/?mode=orders&lang=en", wait_until="domcontentloaded", timeout=60000)
        page.wait_for_function("window.demoOrders?.store.robots.size === 100 && document.querySelector('#step-value')?.textContent?.match(/^[0-9]/)", timeout=90000)
        try:
            for model in models:
                page.evaluate("(p) => { window.gen0 = demoOrders.store.generation; demoOrders.send('pause'); demoOrders.send('preset',{preset:p}); }", preset)
                page.wait_for_function("demoOrders.store.generation > gen0 && demoOrders.store.tick === 0", timeout=30000)
                assert page.evaluate("demoOrders.store.config.tripPolicy === 'adaptive' && demoOrders.store.robots.size === 3 && demoOrders.store.pallets.size === 8")
                page.evaluate("() => { window.gen0=demoOrders.store.generation; demoOrders.send('settings',{settings:{debug:true}}); }")
                page.wait_for_function("demoOrders.store.generation > gen0 && demoOrders.store.tick === 0", timeout=30000)
                if not page.evaluate("(m) => (localStorage.getItem('demo-orders-model') ?? 'dmm') === m", model):
                    with page.expect_response(lambda r: r.request.method == "GET" and r.url.endswith("?model="+model) and r.ok, timeout=30000):
                        page.locator('#warehouse-tab-setup').click()
                        page.select_option('#order-run-model', model)
                label = "ONNX Runtime Web/WASM FP32" if model == "dmm" else "NumPy FP32"
                page.wait_for_function("(name) => { const s = document.querySelector('#source-label')?.textContent ?? ''; return s.includes(name) && s.includes('CPU'); }", arg=label)
                since = len(calls[model])
                if not page.locator('#order-entry').is_visible():
                    page.locator('#new-order-button').click()
                page.locator("#order-text").fill("A×2")
                page.locator("#order-entry button").click()
                page.wait_for_function("document.querySelector('#order-feedback').textContent.includes('Queued')")
                for _ in range(100):
                    tick = page.evaluate("() => { const n = demoOrders.store.tick; demoOrders.send('step'); return n; }")
                    page.wait_for_function("n => demoOrders.store.tick === n + 1", arg=tick, timeout=35000, polling=100)
                    old = page.evaluate("""() => {
                      const s = demoOrders.store;
                      const t = [...s.trips.values()].find(x => x.stage === 'toStorage' && s.robots.get(x.robotId).palletId >= 0);
                      return t ? { id:t.id, pallet:t.palletId, robot:t.robotId, goal:t.goal, tick:s.tick, cell:s.robots.get(t.robotId).cell } : null;
                    }""")
                    if old:
                        break
                assert old, "did not reach first loaded return"
                if not page.locator('#order-entry').is_visible():
                    page.locator('#new-order-button').click()
                page.locator("#order-text").fill("A×1")
                page.locator("#order-entry button").click()
                page.wait_for_function("document.querySelector('#order-feedback').textContent.includes('Queued')")
                page.evaluate("demoOrders.send('run')")
                page.wait_for_function("Array.from(demoOrders.store.orders.values()).filter(o => o.state === 'shipped').length === 2", timeout=150000)
                page.evaluate("demoOrders.send('pause')")
                data = page.evaluate("""(before) => {
                    const {store,journal}=demoOrders;
                    const orderList=[...store.orders.values()];
                    const boxList=[...store.boxes.values()];
                    const events=journal.flatMap(m => m.events ?? []);
                    const latest=store.trips.get(before.id);
                    return { orders:orderList.map(o=>({id:o.id,created:o.createdAt,assembled:o.assembledAt,shipped:o.shippedAt,box:o.boxId})),
                      boxes:boxList.map(b=>({id:b.id,release:b.releasedAt,items:b.items})),
                      trip:latest, redirects:events.filter(e=>e.kind === 'trip.retarget').map(e=>e.data),
                      lifts:events.filter(e=>e.kind === 'trip.grabbed').map(e=>e.data),
                      canvas:!!document.querySelector('canvas'), firstError:store.firstError, tick:store.tick };
                }""", old)
                assert data["firstError"] is None and data["canvas"], data
                assert data["trip"]["id"] == old["id"] and data["trip"]["palletId"] == old["pallet"] and data["trip"]["robotId"] == old["robot"], data
                visits = data["trip"]["visits"]
                assert [v["orderId"] for v in visits] == [0, 1] and visits[0]["stationId"] != visits[1]["stationId"], data
                assert data["orders"][0]["box"] != data["orders"][1]["box"] and sorted(len(b["items"]) for b in data["boxes"]) == [1, 2]
                route = data["redirects"][0]
                assert len(data["redirects"]) == len(data["lifts"]) == 1 and route["fromGoal"] == old["goal"] and route["toGoal"] != route["fromGoal"], data
                assert route["tick"] >= old["tick"], data
                assert all(o["created"] <= o["assembled"] < o["shipped"] for o in data["orders"]), data
                own = calls[model][since:]
                assert len(own) >= max(o["shipped"] for o in data["orders"]) and all(status == 200 and float(ms) > 0 for status, ms in own), own
                result = {"model": model, "backend": label, "slots": 100, "robots": 3, "before": old, "orders": data["orders"],
                          "boxes": data["boxes"], "redirect": route, "lifts": 1, "visits": len(visits), "posts": len(own), "firstError": None}
                results.append(result)
                print(json.dumps(result), flush=True)
                if args.output:
                    args.output.write_text(json.dumps(results, indent=2) + "\n")
            assert not errors, errors
            browser.close()
        except BaseException:
            print("browser errors and recent state:", errors, page.evaluate("""() => {
                const s=window.demoOrders?.store;
                return s ? { tick:s.tick, tripPolicy:s.config?.tripPolicy, orders:[...s.orders.values()],
                             trips:[...s.trips.values()], firstError:s.firstError, backend:document.querySelector('#source-label')?.textContent } : null;
            }"""), flush=True)
            raise
finally:
    server.terminate()
    server.wait(timeout=35)
