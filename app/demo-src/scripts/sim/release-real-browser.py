"""Local-only Chromium smoke against the real CPU policy endpoint."""
import argparse
import os
import re
import subprocess
from pathlib import Path
from playwright.sync_api import sync_playwright

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--chromium', help='Chromium executable; otherwise use Playwright Chromium')
parser.add_argument('--swiftshader', action='store_true', help='software graphics for cloud Linux')
args = parser.parse_args()
app = Path(__file__).resolve().parents[3]
env = dict(os.environ, FASTDMM_MLX_PORT='0')
server = subprocess.Popen(
    ['node', 'scripts/sim/cpu-policy.mjs', '--serve'],
    cwd=app/'demo-src', env=env, stdout=subprocess.PIPE, text=True,
)
try:
    line = server.stdout.readline()
    assert 'CPU test endpoint ready' in line, line
    base = line.strip().rsplit(' ', 1)[-1]
    matches = re.compile(re.escape(base) + r'/__mlx/warehouse/100\?model=(dmm|tmm)')
    with sync_playwright() as pw:
        flags = ['--disable-dev-shm-usage']
        if args.swiftshader:
            flags += ['--enable-unsafe-swiftshader', '--use-angle=swiftshader']
        browser = pw.chromium.launch(executable_path=args.chromium, headless=True, args=flags)
        page = browser.new_page(viewport={'width': 1040, 'height': 820}, device_scale_factor=0.6)
        page.route('**/*', lambda route: route.continue_() if route.request.url.startswith(base+'/') else route.abort())
        errors = []
        calls = dict(dmm=[], tmm=[])
        def response(r):
            m = matches.fullmatch(r.url)
            if m and r.request.method=='POST':
                calls[m[1]].append((r.status, r.header_value('X-MLX-Inference-Ms')))
        page.on('response', response)
        page.on('pageerror', lambda e: errors.append(str(e)))
        page.goto(base+'/?mode=orders&lang=en', wait_until='domcontentloaded', timeout=60_000)
        try:
            page.wait_for_function("window.demoOrders?.store.robots.size === 100 && document.querySelector('#step-value')?.textContent?.match(/^[0-9]/)", timeout=90_000)
            page.wait_for_function("!document.querySelector('#order-text').matches(':disabled')", timeout=30_000)
            for model in ('dmm','tmm'):
                page.evaluate("window.gen0=demoOrders.store.generation; demoOrders.send('pause'); demoOrders.send('settings',{settings:{seed:7, orderRate:0, maxTripsPerStation:1, debug:true}});")
                page.wait_for_function("demoOrders.store.generation > gen0 && demoOrders.store.tick === 0")
                if model == 'tmm':
                    with page.expect_response(lambda r: r.request.method=='GET' and r.url.endswith('?model=tmm') and r.ok, timeout=30_000):
                        page.locator('#warehouse-tab-setup').click()
                        page.select_option('#order-run-model', model)
                label = 'ONNX Runtime Web/WASM FP32' if model == 'dmm' else 'NumPy FP32'
                page.wait_for_function("name => { const s = document.querySelector('#source-label')?.textContent ?? ''; return s.includes(name) && s.includes('CPU'); }", arg=label)
                before_count = len(calls[model])
                if not page.locator('#order-entry').is_visible():
                    page.locator('#new-order-button').click()
                page.locator('#order-text').fill('A×1')
                page.locator('#order-entry button').click()
                page.wait_for_function("document.querySelector('#order-feedback').textContent.includes('Queued')")
                page.locator('#pause-button').click()
                page.wait_for_function("Array.from(demoOrders.store.orders.values()).some(o=>o.state==='shipped')",timeout=120_000)
                page.evaluate("demoOrders.send('pause')")
                state = page.evaluate("""() => {
                  const {store}=demoOrders;
                  return {order: [...store.orders.values()][0], count: store.orders.size, firstError:store.firstError,
                          canvas: !!document.querySelector('canvas'), workerTick:store.tick};
                }""")
                assert state['order']['assembledAt'] > 0 and state['order']['shippedAt'] > state['order']['assembledAt'], state
                assert state['firstError'] is None and state['count'] == 1 and state['canvas'], state
                times = calls[model][before_count:]
                assert len(times) >= state['order']['shippedAt'], times
                assert all(status==200 and float(ms) > 0 for status,ms in times), times
                print(f"{model}: submitted via UI, assembled={state['order']['assembledAt']} shipped={state['order']['shippedAt']} calls={len(times)}, no invariant errors", flush=True)
            assert not errors, errors
            browser.close()
        except:
            print('browser errors:',errors,'last page state:',page.evaluate("({startup:document.querySelector('#warehouse-startup-notice')?.textContent,step:document.querySelector('#step-value')?.textContent,buttons:[document.querySelector('#pause-icon')?.textContent,document.querySelector('#source-label')?.textContent],generation:window.demoOrders?.store?.generation,orders:Array.from(window.demoOrders?.store?.orders.values()||[])})"),flush=True)
            raise
finally:
    server.terminate()
    server.wait(timeout=35)
