"""Regression tests for the built operations workspace, isolated from user profiles and networks."""
import argparse
from pathlib import Path
import runpy
import threading
from http.server import ThreadingHTTPServer
from playwright.sync_api import sync_playwright


def verify(url, args):
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=args.chromium, args=['--enable-unsafe-swiftshader', '--use-angle=swiftshader'])
        page = browser.new_page(viewport={'width': 1440, 'height': 900}, device_scale_factor=.7)
        page.set_default_timeout(90000)
        page.route('**/*', lambda r: r.continue_() if r.request.url.startswith(url + '/') else r.abort())
        errors = []
        page.on('pageerror', lambda err: (errors.append(str(err)), print('Error', err, flush=True)))
        page.goto(url + '/', wait_until='domcontentloaded')
        try:
            page.wait_for_function('window.demoOrders?.store.telemetry?.operations', timeout=45000)
            page.evaluate("demoOrders.send('pause')")
            page.set_default_timeout(18000)
            page.locator('#warehouse-tab-setup').click()
            def shot(name):
                if args.preview:
                    page.screenshot(path=str(args.preview / (name + '.png')))
            def choose(key, width):
                page.select_option('#warehouse-preset-choice', key)
                page.locator('#warehouse-preset-start').click()
                page.wait_for_function('demoOrders.store.config.width === ' + str(width))
                page.wait_for_function('demoOrders.store.tick > 1 || document.querySelector("#layout-editor-button").disabled === false')
                print(key, page.evaluate('demoOrders.store.stations.size'), flush=True)
            choose('central', 43)
            page.locator('#layout-editor-button').click()
            page.locator('#floor-blank').click()
            assert page.locator('#floor-confirm').is_disabled()
            page.locator('#floor-undo').click()
            assert '28 arms' in page.locator('#floor-counts').inner_text()
            shot('central')
            page.keyboard.press('Escape')
            page.locator('#floor-editor').wait_for(state='hidden')
            choose('compact', 26)
            page.locator('#layout-editor-button').click()
            page.locator('#floor-blank').click()
            def grid(x, y):
                bounds = page.locator('#floor-canvas').bounding_box()
                return (bounds['x'] + (x + .5) * bounds['width'] / 26,
                        bounds['y'] + (17.5 - y) * bounds['height'] / 18)
            def drag(*points):
                page.mouse.move(*grid(*points[0]))
                page.mouse.down()
                for p in points[1:]:
                    page.mouse.move(*grid(*p), steps=3)
                page.mouse.up()
            def tool(key):
                page.locator('#floor-tool-' + key).click()
            tool('repair')
            drag((5,17))
            tool('refill')
            drag((0,3))
            tool('arm')
            drag((9,7))
            page.keyboard.press('r')
            page.keyboard.press('r')
            drag((13,7))
            page.locator('[data-dir=north]').click()
            drag((15,10))
            page.locator('[data-dir=south]').click()
            drag((20,6))
            assert page.locator('#floor-confirm').is_disabled()
            page.locator('#floor-connect').click()
            assert page.locator('#floor-confirm').is_enabled()
            page.locator('#floor-undo').click()
            tool('belt')
            drag((11,7), (11,12), (25,12))
            drag((20,4), (20,0))
            tool('wall')
            drag((2,8))
            drag((0,13), (25,13))
            assert 'disconnected' in page.locator('#floor-status').inner_text()
            page.locator('#floor-undo').click()
            tool('rack')
            for y in [2, 4, 14, 15]:
                drag((2,y), (17,y))
            page.mouse.click(*grid(8,14), button='right')
            page.locator('#floor-undo').click()
            shot('drawn')
            assert '64 slots' in page.locator('#floor-counts').inner_text()
            assert page.locator('#floor-confirm').is_enabled(), page.locator('#floor-status').inner_text()
            page.locator('#floor-confirm').click()
            shot('review')
            assert page.locator('#editor-apply').is_enabled(), page.locator('#editor-validation').inner_text()
            page.locator('#editor-apply').click()
            page.wait_for_function("demoOrders.store.config.floor?.shipping === 'custom'")
            config = page.evaluate('demoOrders.store.config')
            assert len(config['floor']['belts']) == 25
            assert page.evaluate('demoOrders.store.stations.size') == 4
            assert [t['dir'] for t in config['floor']['arms']] == ['east','west','north','south']
            page.evaluate("demoOrders.send('run')")
            page.wait_for_function('demoOrders.store.tick >= 8')
            if args.cuda_port:
                page.evaluate("demoOrders.send('speed', {value: 5})")
                page.wait_for_function('demoOrders.store.stats?.ordersShipped > 0', polling=150, timeout=90000)
                print('Shipped on custom floor at tick', page.evaluate('demoOrders.store.tick'), flush=True)
                assert not page.evaluate('demoOrders.store.firstError')
                page.evaluate("demoOrders.send('speed', {value: 1})")
            shot('custom')
            page.locator('#warehouse-preset-files summary').click()
            page.locator('#order-preset-save').click()
            choose('hub', 52)
            page.locator('#order-preset-load').click()
            page.locator('#warehouse-apply-settings').click()
            page.wait_for_function('demoOrders.store.config.width === 26')
            assert page.evaluate('demoOrders.store.config.floor') == config['floor']
            choose('uniform350', 44)
            assert not page.evaluate('demoOrders.store.config.floor')
            generation = page.evaluate('demoOrders.store.generation')
            page.locator('#layout-editor-button').click()
            page.fill('#floor-width', '52')
            page.fill('#floor-height', '36')
            page.locator('#floor-resize').click()
            page.locator('#floor-connect').click()
            page.locator('#floor-confirm').click()
            page.locator('#editor-cancel').click()
            assert page.evaluate('demoOrders.store.generation') == generation
            assert page.evaluate('demoOrders.store.config.width') == 44
            assert page.evaluate('demoOrders.store.stations.size') == 31
            assert not errors, errors
        finally:
            if args.preview:
                page.screenshot(path=str(args.preview / 'last.png'))
            browser.close()
    print('PASS floor editor, undo, geometry, station positions and preset roundtrip')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--chromium')
    parser.add_argument('--preview', type=Path)
    parser.add_argument('--cuda-port', type=int, help='Use the running local CUDA service with real models')
    args = parser.parse_args()
    if args.cuda_port:
        verify(f'http://127.0.0.1:{args.cuda_port}', args)
        raise SystemExit(0)
    handler = runpy.run_path(str(Path(__file__).with_name('release-browser.py')))['LocalPolicyFixture']
    handler.site = Path(__file__).resolve().parents[3] / 'site'
    with ThreadingHTTPServer(('127.0.0.1', 0), handler) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            verify(f'http://127.0.0.1:{server.server_port}', args)
        finally:
            server.shutdown()
