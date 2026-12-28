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
            assert page.locator('#ops-stock').is_visible()
            assert '80% target' in page.locator('#strip-stock-unit').inner_text()
            page.locator('#ops-stock').click()
            assert page.input_value('#ops-plot') == 'stock'
            page.select_option('#ops-plot', 'flow')
            print('Ready', flush=True)
            if args.preview:
                page.screenshot(path=str(args.preview / 'overview.png'))
            assert page.evaluate('demoOrders.store.config.productCount') == 32
            assert page.locator('#ops-inbound').is_visible()
            assert page.evaluate('demoOrders.store.telemetry.operations.inbound.capacity') == 6000
            generation = page.evaluate('demoOrders.store.generation')
            if args.cuda_port:
                page.wait_for_function("document.querySelector('#source-label').textContent.includes('CUDA')")
                page.evaluate("demoOrders.send('speed',{value:5});demoOrders.send('run')")
                page.wait_for_function("demoOrders.store.telemetry.operations.history.length >= 3", timeout=180000)
                assert page.evaluate('demoOrders.store.stats.ordersShipped > 0')
                page.evaluate("demoOrders.send('pause')")
                if args.preview:
                    page.screenshot(path=str(args.preview / 'live.png'))
                page.select_option('#ops-plot', 'usage')
                assert '%' in page.locator('#ops-legend').inner_text()
                assert page.locator('#ops-chart path[stroke-width]').count() == 2
                page.locator('#warehouse-tab-setup').click()
                page.locator('#warehouse-experiments summary').click()
                page.select_option('#plan-goal', 'rate')
                page.select_option('#plan-model', 'tmm')
                page.fill('#plan-from', '120')
                page.fill('#plan-to', '120')
                page.fill('#plan-warmup', '300')
                page.fill('#plan-measure', '400')
                page.fill('#plan-deadline', '400')
                page.select_option('#plan-samples', '1')
                page.locator('#plan-start').press('Enter')
                page.wait_for_function("document.querySelector('#plan-stop').hidden", timeout=180000)
                print(page.locator('#plan-results').inner_text(), flush=True)
                assert page.locator('#plan-apply').is_visible(), page.locator('#plan-status').inner_text()
                assert page.evaluate('demoOrders.store.generation') == generation
                assert not errors, errors
                print('PASS CUDA live DMM, charts and background TMM rate trial', flush=True)
                return
            page.locator('#warehouse-tab-setup').click()
            page.fill('#ops-robots', '62')
            page.fill('#ops-arms', '24')
            page.fill('#ops-target', '280')
            page.locator('#ops-resources button[type=submit]').press('Enter')
            page.wait_for_function('''() => {
              const s = demoOrders.store.telemetry.operations.settings;
              return s.arms === 24 && s.robots === 62 && s.deadline === 280;
            }''')
            assert page.input_value('#flow-duration-change') == '3250'
            page.select_option('#demand-preset', 'uniform')
            page.fill('#flow-duration-change', '60')
            page.locator('#flow-options summary').click()
            page.select_option('#flow-profile', 'waves')
            page.fill('#flow-start', '150')
            page.fill('#flow-peak', '310')
            page.fill('#flow-min', '1')
            page.locator('#demand-settings button').press('Enter')
            page.wait_for_function("demoOrders.store.demand.flow?.peakRate === 310")
            assert page.evaluate('demoOrders.store.generation') == generation
            assert page.evaluate('demoOrders.store.demand.transition.end - demoOrders.store.demand.transition.start') == 60
            assert page.locator('#flow-transition').is_visible()
            page.fill('#flow-duration-change', '0')
            page.select_option('#demand-preset', 'overlap-high')
            page.select_option('#flow-profile', 'steady')
            page.fill('#demand-rate', '120')
            page.locator('#demand-settings button').press('Enter')
            page.wait_for_function("demoOrders.store.demand.flow?.profile === 'steady'")
            assert page.locator('#flow-transition').is_hidden()
            page.locator('#warehouse-tab-orders').click()
            page.locator('#ops-stations button').first.click()
            assert page.locator('#object-popup').is_visible()
            page.locator('#object-popup-close').click()
            page.locator('#warehouse-tab-setup').click()
            page.locator('#warehouse-experiments summary').click()
            assert page.locator('#warehouse-experiments[open]').is_visible()
            if args.preview:
                page.screenshot(path=str(args.preview / 'planning.png'))
            page.fill('#plan-warmup', '300')
            page.fill('#plan-measure', '400')
            page.fill('#plan-deadline', '400')
            page.fill('#plan-robots', '80')
            page.fill('#plan-arms', '31')
            page.select_option('#plan-samples', '1')
            page.locator('#plan-start').press('Enter')
            page.wait_for_function("document.querySelector('#plan-progress').value >= 1", timeout=180000)
            if page.locator('#plan-stop').is_visible():
                page.locator('#plan-stop').press('Enter')
                page.locator('#plan-continue').press('Enter')
            page.wait_for_function("document.querySelector('#plan-stop').hidden", timeout=180000)
            print(page.locator('#plan-results').inner_text(), flush=True)
            assert page.locator('#plan-apply').is_visible(), page.locator('#plan-status').inner_text()
            run = page.locator('#plan-results .ops-case').first
            run.press('Enter')
            assert 'Robots assigned' in page.locator('.ops-reasons:visible').inner_text()
            run.press('Enter')
            assert not page.locator('.ops-reasons:visible').count()
            if args.preview:
                page.screenshot(path=str(args.preview / 'comparison.png'))
            page.locator('#plan-apply').press('Enter')
            page.wait_for_function("demoOrders.store.telemetry.liveCheck?.until > 0")
            assert page.evaluate('demoOrders.store.generation') == generation
            page.wait_for_function("demoOrders.store.telemetry.operations.settings.deadline === 400")
            page.wait_for_function("demoOrders.store.telemetry.liveCheck.start < demoOrders.store.tick")
            page.evaluate("demoOrders.send('pause')")
            page.set_viewport_size({'width': 390, 'height': 780})
            page.locator('#warehouse-tab-orders').click()
            page.locator('#warehouse-panel-orders').evaluate('el => el.scrollTop = 0')
            if args.preview:
                page.screenshot(path=str(args.preview / 'mobile.png'))
            assert page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1')
            page.set_viewport_size({'width': 1440, 'height': 900})
            page.locator('#warehouse-tab-setup').click()
            page.select_option('#warehouse-preset-choice', 'uniform350')
            page.locator('#warehouse-preset-start').click()
            page.wait_for_function('''() => demoOrders.store.config.orderStrategy === 'flow'
              && demoOrders.store.config.stageNextPallet && demoOrders.store.config.maxTripsPerStation === 1
              && demoOrders.store.demand.orderRate === 350 && demoOrders.store.demand.demandPreset === 'uniform' ''')
            assert page.evaluate('demoOrders.store.generation') > generation
            assert page.evaluate('demoOrders.store.config.productCount') == 32
            assert page.input_value('#order-run-order-strategy') == 'flow'
            page.locator('#supply-options summary').click()
            assert page.locator('#supply-enabled').is_checked()
            assert page.input_value('#supply-capacity') == '6000'
            assert page.input_value('#supply-target') == '80'
            assert page.input_value('#supply-lead') == '200'
            assert page.input_value('#supply-interval') == '3250'
            assert page.locator('#supply-capacity').is_enabled()
            page.uncheck('#supply-enabled')
            assert page.locator('#supply-capacity').is_disabled()
            assert page.locator('#supply-target').is_disabled()
            page.check('#supply-enabled')
            page.fill('#supply-capacity', '2304')
            page.fill('#supply-target', '70')
            page.fill('#supply-lead', '45')
            page.locator('#warehouse-apply-settings').press('Enter')
            page.wait_for_function('''() => demoOrders.store.config.inbound?.leadTicks === 45
              && demoOrders.store.config.inbound.targetFill === 70
              && demoOrders.store.telemetry?.operations?.inbound?.capacity === 2304''')
            # Use only the visible controls, including a burst during an in-flight step.
            page.evaluate("demoOrders.send('pause')")
            page.wait_for_timeout(300)
            page.locator('#new-order-button').click()
            page.fill('#order-text', 'A×1')
            page.locator('#order-entry button').click()
            page.wait_for_function("document.querySelector('#order-feedback').textContent.includes('Queued')")
            page.keyboard.press('Escape')
            start = page.evaluate('demoOrders.store.tick')
            page.locator('#step-button').click(click_count=3)
            page.wait_for_function('n => demoOrders.store.tick === n + 3', arg=start, timeout=10000)
            page.locator('#robot-next').click()
            assert page.locator('#robot-switch-label').inner_text() == '#0'
            page.locator('#robot-prev').click()
            assert page.locator('#robot-switch-label').inner_text() == '#99'
            page.locator('#fail-agent-button').click()
            page.locator('#step-button').click()
            page.wait_for_function('n => demoOrders.store.tick === n + 4', arg=start, timeout=10000)
            page.locator('#warehouse-tab-events').click()
            page.select_option('#log-filter', 'alerts')
            assert 'waiting for tow' in page.locator('#order-summary-log').inner_text()
            page.locator('#strip-stock').click()
            assert page.input_value('#ops-plot') == 'stock'
            assert page.evaluate('demoOrders.store.tick') == start + 4
            assert not errors, errors
        finally:
            if args.preview:
                page.screenshot(path=str(args.preview / 'last.png'))
            browser.close()
    print('PASS telemetry, staffing, demand, station inspection, planning, mobile, inbound settings')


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
