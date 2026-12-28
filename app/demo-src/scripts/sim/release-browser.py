"""Stage 12 renderer and hidden-page QA: real Vite/Chromium/WASM, no neural inference."""
import argparse
import json
import re
import struct
import threading
import time
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from statistics import median

from playwright.sync_api import sync_playwright


class LocalPolicyFixture(SimpleHTTPRequestHandler):
    # Windows may register .js as text/plain, which breaks ES modules.
    extensions_map = {**SimpleHTTPRequestHandler.extensions_map, '.js': 'text/javascript',
                      '.mjs': 'text/javascript', '.wasm': 'application/wasm', '.css': 'text/css'}
    site = Path(__file__).resolve().parents[3] / 'site'

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(self.site), **kwargs)

    def log_message(self, *_):
        pass

    def do_GET(self):
        if self.path.startswith('/__mlx/warehouse/'):
            self.send_response(200)
            self.end_headers()
        else:
            super().do_GET()

    def do_POST(self):
        payload = self.rfile.read(int(self.headers['content-length']))
        if self.path == '/__mlx/controller-light':
            self.send_response(204)
            self.end_headers()
            return
        model = re.match(r'^/__mlx/warehouse/(\d+)(?:\?|$)', self.path)
        if not model:
            self.send_error(404)
            return
        count = int(model[1])
        if len(payload) != count * (256 + 13) * 4:
            self.send_error(400, 'wrong production batch payload')
            return
        result = []
        for i in range(count):
            for action, offset in enumerate((60, 49, 71, 59, 61)):
                token = struct.unpack_from('<i', payload, 4 * (i * 256 + offset))[0]
                delta = -40 if token == 42 else 40 if token == 43 else token - 20
                result.append((0.02 if not action else 0) if token == 41 else 0.6 - delta / 100 - (0.001 if not action else 0))
        data = struct.pack('<' + 'f' * len(result), *result)
        self.send_response(200)
        self.send_header('Content-Type', 'application/octet-stream')
        self.send_header('Content-Length', str(len(data)))
        self.send_header('X-MLX-Inference-Ms', '1.25')  # Test header, never reported as a model measurement.
        self.end_headers()
        self.wfile.write(data)


def editor_check(page):
    before = page.evaluate('demoOrders.store.generation')
    slots = page.evaluate('demoOrders.store.locations.size')

    def edit(x, y):
        page.evaluate("document.querySelector('#layout-editor-button').click()")
        page.locator('#floor-confirm').click()
        page.wait_for_function("!document.querySelector('#layout-editor').hidden", polling=100)
        page.evaluate("document.querySelector('.editor-coordinate').open=true")
        page.locator('#editor-cell-x').fill(str(x))
        page.locator('#editor-cell-y').fill(str(y))
        page.locator('#editor-cell-y').press('Enter')

    edit(17, 13)
    bad = page.locator('#editor-validation').inner_text()
    assert '(17, 12)' in bad and page.locator('#editor-apply').is_disabled(), bad
    page.evaluate("document.querySelector('#editor-cancel').click()")
    assert page.evaluate('demoOrders.store.generation') == before
    assert page.evaluate('demoOrders.store.locations.size') == slots
    edit(17, 14)
    assert page.locator('#editor-apply').is_enabled()
    page.evaluate("document.querySelector('#editor-apply').click()")
    page.wait_for_function('previous=>demoOrders.store.generation>previous', arg=before, polling=100)
    assert page.evaluate('demoOrders.store.tick') == 0
    assert page.evaluate('demoOrders.store.locations.size') == slots - 1
    return {'S12': True, 'refusal': bad, 'cancelPreservedGeneration': before, 'appliedStorageCells': slots - 1}


def verify(args, server):
    origin = f'http://127.0.0.1:{server.server_port}'
    with sync_playwright() as pw:
        flags = ['--disable-dev-shm-usage']
        if args.swiftshader:
            flags += ['--enable-unsafe-swiftshader', '--use-angle=swiftshader']
        browser = pw.chromium.launch(executable_path=args.chromium, args=flags)
        context = browser.new_context(viewport={'width': 1280, 'height': 720}, device_scale_factor=args.device_scale, accept_downloads=True)
        page = context.new_page()
        page.route('**/*', lambda route: route.continue_() if route.request.url.startswith(origin + '/') else route.abort())
        errors = []
        page.on('pageerror', lambda e: errors.append(str(e)))
        page.add_init_script("""
          window.qaFrames=[];
          window.qaLastFrame=null;
          const originalHidden=Object.getOwnPropertyDescriptor(Document.prototype,'hidden').get;
          window.qaArtificialHidden=null;
          Object.defineProperty(document,'hidden',{get:()=>window.qaArtificialHidden??originalHidden.call(document)});
          function frame(now) {
            if (window.qaLastFrame!==null) {
              window.qaFrames.push(now-window.qaLastFrame);
              if(window.qaFrames.length>300) window.qaFrames.shift();
            }
            window.qaLastFrame=now;
            requestAnimationFrame(frame);
          }
          requestAnimationFrame(frame);
        """)
        cdp = context.new_cdp_session(page)
        cdp.send('Performance.enable')
        def browser_memory():
            return {row['name']: row['value'] for row in cdp.send('Performance.getMetrics')['metrics']
                    if row['name'] in ('JSHeapUsedSize', 'JSHeapTotalSize', 'Documents', 'Nodes')}

        page.goto(origin + '/?mode=orders&lang=en', wait_until='domcontentloaded')
        page.wait_for_function('window.demoOrders?.store.generation>0', polling=100, timeout=60000)
        page.evaluate("""agents=>{
          window.qaBaseline=demoOrders.store.generation;
          demoOrders.send('pause'); demoOrders.send('load',{agents});
        }""", args.agents)
        page.wait_for_function('demoOrders.store.generation>qaBaseline', polling=100, timeout=60000)
        page.evaluate("""() => {
          demoOrders.send('order',{lines:[{code:'A', quantity:1}]});
          demoOrders.send('speed',{value:4});
          window.qaFrames=[]; window.qaLastFrame=null;
          demoOrders.send('run');
        }""")
        page.wait_for_function('demoOrders.store.tick>=20', polling=100, timeout=90000)
        foreground = page.evaluate("""() => ({
          ticks:demoOrders.store.tick, frames:qaFrames.slice(), agents:demoOrders.store.robots.size,
          storage:demoOrders.store.locations.size, pallets:demoOrders.store.pallets.size,
        })""")
        initial_memory = browser_memory()

        # Try a real inactive tab first. Headless Chromium may keep both tabs
        # visible; in that case emulate only the app's documented visibility signal.
        other = context.new_page()
        other.bring_to_front()
        page.wait_for_timeout(300)
        native = page.evaluate('document.hidden')
        if not native:
            page.evaluate("qaArtificialHidden=true;document.dispatchEvent(new Event('visibilitychange'))")
        assert page.evaluate('document.hidden')
        bg_start = page.evaluate('demoOrders.store.tick')
        wall = time.monotonic()
        page.wait_for_function('target=>demoOrders.store.tick>=target', arg=bg_start + args.background_ticks, polling=100, timeout=240000)
        elapsed = time.monotonic() - wall
        bg_end = page.evaluate('demoOrders.store.tick')
        hidden_memory = browser_memory()
        other.close()
        page.bring_to_front()
        if not native:
            page.evaluate("qaArtificialHidden=null;document.dispatchEvent(new Event('visibilitychange'))")
        page.wait_for_function('!document.hidden && !demoOrders.store.gapped', polling=100, timeout=30000)
        page.evaluate("demoOrders.send('pause')")
        page.wait_for_timeout(350)
        assert not errors, errors
        assert page.evaluate('demoOrders.store.order(0)?.state') == 'shipped'
        assert page.evaluate('demoOrders.store.firstError') is None
        page.locator('#warehouse-tab-events').press('Enter')
        page.wait_for_function("!document.querySelector('#order-metrics-export').disabled", polling=100)
        with page.expect_download() as downloaded:
            page.locator('#order-metrics-export').click()
        exported = json.loads(downloaded.value.path().read_text())
        timing = exported['timings']['total']
        frames = sorted(foreground.pop('frames'))
        assert frames and exported['frameRenderMs']['run'] > 0
        result = {
            'test': 'Chromium foreground rendering and hidden Orders tab',
            'model': 'WASM PIBT plus test-only BFS HTTP scores, not DMM/TMM/MLX inference',
            'chromium': browser.version, 'requestedSoftwareGpu': args.swiftshader, 'viewport': '1280x720', 'deviceScale': args.device_scale,
            'foreground': {**foreground, 'samples': len(frames), 'rafMedianMs': median(frames),
                           'rafP95Ms': frames[max(0, (len(frames) * 95 + 99) // 100 - 1)]},
            'background': {'nativeVisibilityChange': native, 'tickStart': bg_start, 'tickEnd': bg_end, 'wallSeconds': elapsed},
            'timingMs': {'meanDispatch': timing['dispatch'], 'meanTick': timing['tick'],
                         'meanFrameRender': exported['frameRenderMs']['run'], 'frameRenderWindow': exported['frameRenderMs']['window'],
                         'inference': None},
            'jsHeapRendererOnly': {'beforeHidden': initial_memory, 'afterHidden': hidden_memory},
            'simulatedShipment': True,
        }
        result['editor'] = editor_check(page)
        assert not errors, errors
        browser.close()
        return result


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--chromium', help='Chromium executable; otherwise use Playwright Chromium')
    parser.add_argument('--swiftshader', action='store_true', help='software graphics for cloud Linux')
    parser.add_argument('--device-scale', type=float, default=1.0, help='browser device scale (labelled in report)')
    parser.add_argument('--agents', type=int, default=40)
    parser.add_argument('--background-ticks', type=int, default=300)
    parser.add_argument('--report', type=Path)
    parser.add_argument('--site', type=Path, help='validate an already built app/site')
    args = parser.parse_args()
    if args.site:
        LocalPolicyFixture.site = args.site.resolve()
    if not (1 <= args.agents <= 1000 and args.background_ticks >= 30 and 0.25 <= args.device_scale <= 4):
        parser.error('agents 1–1000; background ticks at least 30; device scale 0.25–4')
    if not (LocalPolicyFixture.site / 'index.html').is_file():
        parser.error('build app/site with app/build.sh first')
    with ThreadingHTTPServer(('127.0.0.1', 0), LocalPolicyFixture) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            result = verify(args, server)
        finally:
            server.shutdown()
    encoded = json.dumps(result, indent=2) + '\n'
    print(encoded, end='')
    if args.report:
        args.report.write_text(encoded)
