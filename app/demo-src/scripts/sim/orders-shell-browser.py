"""Smoke the built local order shell using a network-isolated test policy, not MLX."""

import argparse
import json
import re
import runpy
import threading
from http.server import ThreadingHTTPServer
from pathlib import Path

from playwright.sync_api import sync_playwright


PANELS = ('orders', 'setup', 'events')


def verify_active(page, active):
    tablist = page.get_by_role('tablist')
    assert tablist.count() == 1 and tablist.is_visible()
    for name in PANELS:
        tab = page.locator(f'#warehouse-tab-{name}')
        panel = page.locator(f'#warehouse-panel-{name}')
        assert tab.get_attribute('role') == 'tab', name
        assert tab.get_attribute('aria-selected') == str(name == active).lower(), name
        assert tab.get_attribute('tabindex') == ('0' if name == active else '-1'), name
        assert tab.get_attribute('aria-controls') == f'warehouse-panel-{name}', name
        assert panel.get_attribute('role') == 'tabpanel' and panel.get_attribute('aria-labelledby') == f'warehouse-tab-{name}', name
        assert panel.is_visible() == (name == active), name


def open_panel(page, name):
    page.locator(f'#warehouse-tab-{name}').press('Enter')
    verify_active(page, name)


def verify(origin, args):
    with sync_playwright() as pw:
        flags = ['--disable-dev-shm-usage']
        if args.swiftshader:
            flags += ['--enable-unsafe-swiftshader', '--use-angle=swiftshader']
        browser = pw.chromium.launch(executable_path=args.chromium, args=flags)
        context = browser.new_context(viewport={'width': 1280, 'height': 820}, device_scale_factor=0.6,
                                      accept_downloads=True)
        page = context.new_page()
        page.route('**/*', lambda route: route.continue_() if route.request.url.startswith(origin + '/') else route.abort())
        errors = []
        requested = []
        page.on('pageerror', lambda error: errors.append(str(error)))
        page.on('request', lambda request: requested.append(request.url))
        context.add_init_script("localStorage.setItem('demo-orders-language','ru');")
        page.goto(origin + '/', wait_until='domcontentloaded', timeout=60_000)
        page.wait_for_function('window.demoOrders?.store.generation > 0', timeout=90_000)
        assert page.url == origin + '/', page.url
        for alias in ('maze.html', 'epibt.html'):
            response = context.request.get(origin + '/' + alias)
            assert response.ok and 'content="0; url=./"' in response.text(), alias
        assert page.locator('html').get_attribute('lang') == 'en'
        assert not re.search(r'[\u0410-\u044f\u0401\u0451]', page.locator('body').inner_text())
        assert page.locator('header.warehouse-settings').is_visible()
        assert page.get_by_role('tab').all_text_contents() == ['Telemetry', 'Setup', 'Events']
        page.locator('#new-order-button').click()
        assert page.locator('#order-entry').is_visible()
        page.keyboard.press('Escape')
        for selector in ('[data-demo-link]', '[data-warehouse-mode]', '.qr-links',
                         'img[src*="/qr/"]', 'img[src*="airi-logo"]', 'link[rel=icon][href*="airi-logo"]'):
            assert not page.locator(selector).count(), selector
        assert not page.get_by_role('button', name='RU', exact=True).count()
        assert not any('/qr/' in url or 'airi-logo' in url for url in requested)
        verify_active(page, 'orders')
        generation = page.evaluate('demoOrders.store.generation')
        page.evaluate("window.qaCanvas = document.querySelector('#scene')")
        page.locator('#warehouse-tab-orders').press('ArrowRight')
        verify_active(page, 'setup')
        assert page.evaluate("document.activeElement.id") == 'warehouse-tab-setup'
        page.locator('#warehouse-tab-setup').press('End')
        verify_active(page, 'events')
        page.locator('#warehouse-tab-events').press('Home')
        verify_active(page, 'orders')
        page.locator('#warehouse-tab-orders').press('ArrowLeft')
        verify_active(page, 'events')
        page.locator('#warehouse-tab-events').press('Tab')
        assert page.evaluate("!document.activeElement.closest('[role=tabpanel][hidden]')")
        assert page.evaluate("window.qaCanvas === document.querySelector('#scene') && demoOrders.store.generation") == generation
        open_panel(page, 'setup')
        policy = page.locator('#order-run-trip-policy')
        parking = page.locator('#order-run-policy')
        robots = page.locator('#order-run-robots')
        generation = page.evaluate('demoOrders.store.generation')
        policy.select_option('adaptive')
        parking.select_option('nearest')
        if robots.evaluate("element => element.tagName") == 'SELECT':
            robots.select_option('20')
        else:
            robots.fill('20')
            robots.dispatch_event('change')
        page.locator('#warehouse-apply-settings').press('Enter')
        page.wait_for_function("""generation => {
          const s = demoOrders.store;
          return s.generation > generation && s.config?.tripPolicy === 'adaptive' &&
            s.config.storagePolicy === 'nearest' && s.robots.size === 20;
        }""", arg=generation, timeout=60_000)
        open_panel(page, 'setup')
        assert page.locator('#warehouse-preset-start').is_visible()
        assert not page.locator('#dispatch-example-run').is_visible()
        page.locator('#warehouse-experiments > summary').press('Enter')
        assert page.locator('#warehouse-experiments[open]').is_visible()
        replay = page.locator('#dispatch-example')
        if not replay.is_visible():
            replay.locator('xpath=ancestor::details[1]/summary').press('Enter')
        page.locator('#dispatch-example').select_option('late')
        page.locator('#dispatch-example-trip').select_option('adaptive')
        page.evaluate("demoOrders.send('speed',{value:4})")
        previous_run = page.evaluate('demoOrders.store.generation')
        page.locator('#dispatch-example-run').press('Enter')
        page.wait_for_function('previous => { const s = demoOrders.store, order = s.orders.get(0); '
                               'return s.generation > previous && order?.createdAt === 0 && order.shippedAt < 0; }',
                               arg=previous_run, timeout=40_000)
        open_panel(page, 'orders')
        page.locator('.workspace-queue > summary').press('Enter')
        page.locator('#workspace-queue button').first.wait_for(state='visible', timeout=15_000)
        open_panel(page, 'setup')
        page.wait_for_function('demoOrders.store.telemetry?.report.total.shipped === 2', timeout=120_000)
        ships = page.evaluate("demoOrders.store.telemetry.report.recentShipments.map(row=>row.shippedAt)")
        assert ships == [60, 73], ships
        assert page.locator('#dispatch-demo-event').is_visible()
        lesson_inspect = page.locator('#dispatch-demo-event-inspect')
        lesson_inspect.focus()
        previous_scroll = page.locator('#warehouse-panel-setup').evaluate('panel => panel.scrollTop')
        lesson_inspect.press('Enter')
        assert page.locator('#object-popup').is_visible()
        assert page.locator('#object-popup .orders-inspector').is_visible()
        page.locator('#object-popup-close').press('Enter')
        verify_active(page, 'setup')
        assert abs(page.locator('#warehouse-panel-setup').evaluate('panel => panel.scrollTop') - previous_scroll) < 2
        open_panel(page, 'events')
        assert page.locator('#order-metrics-export').is_visible()
        assert page.locator('#ops-total').text_content() == '2'
        assert page.locator('#strip-open').inner_text() == '0'
        try:
            page.wait_for_function("!document.querySelector('#order-metrics-export').disabled", timeout=5_000)
        except Exception as error:
            status = page.evaluate("({active: document.querySelector('#warehouse-tab-events').getAttribute('aria-selected'),hasTelemetry:!!demoOrders.store.telemetry})")
            raise AssertionError(f'metrics button unavailable; {status}; {errors}') from error
        with page.expect_download() as downloaded:
            page.locator('#order-metrics-export').press('Enter')
        assert downloaded.value.suggested_filename.endswith('.json')
        report = json.loads(downloaded.value.path().read_text())
        assert report.get('schema') == 'demo-aamas/report-v1' and report['report']['total']['shipped'] == 2
        log = page.locator('#order-summary-log')
        page.locator('#log-hold').click()
        assert page.locator('#log-hold').get_attribute('aria-pressed') == 'true'
        page.select_option('#log-filter', 'orders')
        order_event = log.get_by_role('button', name='Order #1', exact=True).first
        order_event.wait_for(state='visible', timeout=10_000)
        order_event.press('Enter')
        assert page.locator('#object-popup').is_visible()
        page.locator('#object-popup-close').press('Enter')
        verify_active(page, 'events')
        open_panel(page, 'orders')
        assert page.locator('#workspace-queue').inner_text().strip() == 'No active orders.'
        open_panel(page, 'setup')
        for preset, agents, skus, rate in [('balanced', 24, 8, 65), ('adaptive', 40, 16, 130), ('high', 100, 32, 320)]:
            open_panel(page, 'setup')
            generation = page.evaluate('demoOrders.store.generation')
            page.locator('#warehouse-preset-choice').select_option(preset)
            page.locator('#warehouse-preset-start').press('Enter')
            page.wait_for_function("""([generation, agents, skus, rate]) => {
              const s = demoOrders.store;
              return s.generation > generation && s.tick > 0 && s.robots.size === agents &&
                s.pallets.size === 636 && s.locations.size === 748 &&
                s.config?.productCount === skus && s.demand?.orderRate === rate && !s.demand.replay;
            }""", arg=[generation, agents, skus, rate], timeout=60_000)
            print('Warehouse preset:', preset, agents, skus, rate, flush=True)
        # Enable overlap through Setup rather than injecting the worker setting.
        open_panel(page, 'setup')
        page.locator('#warehouse-advanced-options > summary').press('Enter')
        staged = page.locator('#order-run-stage-next')
        assert staged.is_visible() and staged.is_enabled()
        staged.check()
        generation = page.evaluate('demoOrders.store.generation')
        page.locator('#warehouse-apply-settings').press('Enter')
        page.wait_for_function("""generation => {
            const s = demoOrders.store;
            return s.generation > generation && s.config?.stageNextPallet === true
                && s.config.maxTripsPerStation === 1 && s.robots.size === 100;
        }""", arg=generation, timeout=60_000)
        assert staged.is_checked()
        page.locator('#demand-rate').fill('200')
        page.locator('#demand-settings button').press('Enter')
        page.wait_for_function("demoOrders.store.demand?.orderRate === 200")
        page.wait_for_function("""() => [...demoOrders.store.trips.values()].some(t =>
            t.bufferLocationId >= 0 && t.stage === 'toStation'
            && demoOrders.store.robots.get(t.robotId)?.palletId >= 0)""", timeout=90_000)
        open_panel(page, 'orders')
        assert page.locator('#workspace-staging-flow').is_visible()
        assert 'Next pallets:' in page.locator('#workspace-staging-flow').inner_text()
        page.set_viewport_size({'width': 390, 'height': 844})
        mobile = {}
        for name in PANELS:
            open_panel(page, name)
            tab_bounds = page.locator(f'#warehouse-tab-{name}').bounding_box()
            mobile[name] = page.locator(f'#warehouse-panel-{name}').bounding_box()
            assert tab_bounds and tab_bounds['x'] >= 0 and tab_bounds['x'] + tab_bounds['width'] <= 391, name
        assert page.evaluate("document.scrollingElement.scrollHeight <= innerHeight + 1"), 'mobile document scrolls instead of workspace'
        assert page.evaluate("window.qaCanvas === document.querySelector('#scene')"), 'navigation rebuilt the scene'
        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1'), 'mobile page overflow'
        assert not errors, errors
        page.unroute_all(behavior="wait")
        page.close()
        legacy = context.new_page()
        legacy.route('**/*', lambda route: route.continue_() if route.request.url.startswith(origin + '/') else route.abort())
        legacy.goto(origin + '/?mode=orders&lang=ru', wait_until='commit', timeout=60_000)
        legacy.wait_for_function("location.search === '' && document.documentElement.lang === 'en' && !!document.querySelector('.warehouse-settings')",
                                 timeout=60_000)
        assert legacy.url == origin + '/', legacy.url
        legacy.unroute_all(behavior="wait")
        browser.close()
        return {'rootOrders': True, 'oldLanguageIgnored': True, 'applied': [20, 'adaptive', 'nearest'],
                'lateExampleShipments': ships, 'inspectionAndExport': True, 'keyboardTabs': list(PANELS), 'viewportWidth': 390, 'mobileActivePanels': mobile,
                'movement': 'production WASM with test action scores, not neural inference'}


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--site', type=Path, default=Path(__file__).resolve().parents[3] / 'site')
    parser.add_argument('--chromium')
    parser.add_argument('--swiftshader', action='store_true')
    args = parser.parse_args()
    if not (args.site / 'index.html').is_file():
        parser.error('Build app/site first with app/build.sh')
    handler = runpy.run_path(str(Path(__file__).with_name('release-browser.py')))['LocalPolicyFixture']
    handler.site = args.site.resolve()
    with ThreadingHTTPServer(('127.0.0.1', 0), handler) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            print(json.dumps(verify(f'http://127.0.0.1:{server.server_port}', args), indent=2))
        finally:
            server.shutdown()
