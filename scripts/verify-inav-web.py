"""Exercise the built Arabic web app against local INAV and Betaflight SITL executables."""
import argparse
import asyncio
import json
import socket
import subprocess
import tempfile
import threading
from collections import Counter
from contextlib import ExitStack
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from time import perf_counter

from playwright.async_api import TimeoutError as BrowserTimeout, async_playwright

# Only the serial port is substituted. The connection flow, parser, scheduler and all pages are production code.
WEB_SERIAL = """
(() => {
  const port = {
    getInfo: () => ({ usbVendorId: 0x0483, usbProductId: 0x5740 }),
    async open() {
      this.readable = new ReadableStream({start(c) {
        window.receiveSerial = data => c.enqueue(Uint8Array.from(data));
      }});
      this.writable = new WritableStream({write: data => window.sendSerial(Array.from(data))});
      await window.openSerial();
    },
    async close() { await window.closeSerial(); this.readable = this.writable = null; },
    async setSignals() {}
  };
  const serial = new EventTarget();
  serial.getPorts = async () => [port];
  serial.requestPort = async () => port;
  Object.defineProperty(navigator, 'serial', {value: serial, configurable: true});
})();
"""


class PortBridge:
    def __init__(self, page, port):
        self.page = page
        self.port = port
        self.writer = None
        self.pump = None
        self.commands = []
        self.future_api = False

    async def open(self):
        reader, self.writer = await asyncio.open_connection('127.0.0.1', self.port)

        async def receive():
            while data := await reader.read(8192):
                await self.page.evaluate('bytes => window.receiveSerial(bytes)', list(data))

        self.pump = asyncio.create_task(receive())

    async def close(self):
        if self.pump:
            self.pump.cancel()
            await asyncio.gather(self.pump, return_exceptions=True)
            self.pump = None
        if self.writer:
            self.writer.close()
            await self.writer.wait_closed()
            self.writer = None

    async def send(self, data):
        packet = bytes(data)
        if packet.startswith(b'$M<') and len(data) >= 6:
            command = data[4]
        elif packet.startswith(b'$X<') and len(data) >= 9:
            command = int.from_bytes(packet[4:6], 'little')
        else:
            command = -1
        self.commands.append(command)
        # Deliberately unverified API. All other responses still originate at SITL.
        if self.future_api and command == 1:
            await self.page.evaluate('b => window.receiveSerial(b)', [36,77,62,3,1,0,2,6,6])
            return
        self.writer.write(packet)
        await self.writer.drain()


async def verify(args, url):
    async with async_playwright() as pw:
        browser = await pw.chromium.launch(executable_path=args.chromium, args=['--no-sandbox', '--disable-dev-shm-usage'])
        page = await browser.new_page(viewport={'width': 1440, 'height': 900}, locale='ar')
        bridge = PortBridge(page, args.inav_port)
        errors, timings, widths = [], [], []
        page.on('pageerror', lambda error: errors.append(str(error)))
        for name, func in [('openSerial',bridge.open), ('closeSerial',bridge.close), ('sendSerial',bridge.send)]:
            await page.expose_function(name, func)
        await page.add_init_script(WEB_SERIAL)
        by_id = page.get_by_test_id

        async def connect():
            first = len(bridge.commands)
            await by_id('start-configure').click()
            try:
                await by_id('main-tabs').wait_for()
            except BrowserTimeout as error:
                notice = by_id('home-connect-message')
                message = await notice.inner_text() if await notice.is_visible() else 'No connection notice'
                raise AssertionError(f'Port {bridge.port}, requests {bridge.commands[first:]}, {message}') from error

        async def visit(tab, screen):
            start = perf_counter()
            # A resize can replace the rail with the strip before a click settles.
            await page.locator(f'[data-testid="main-rail-{tab}"]:visible, [data-testid="main-tab-{tab}"]:visible').click()
            await by_id(screen).wait_for(state='visible')
            timings.append(round((perf_counter() - start) * 1000))

        async def disconnect(control):
            await by_id(control).click()
            await by_id('main-tabs').wait_for(state='detached')
            await by_id('start-configure').wait_for()

        try:
            await page.goto(url)
            await connect()
            await by_id('family-setup').get_by_text('INAV · MSP 2.5').wait_for()
            assert await page.locator('[data-testid^="main-rail-"]').count() == 4
            sizes = [(768, 820), (1024, 768), (1366, 768), (1920, 1080), (2560, 1440), (3440, 2440)]
            for width, height in sizes:
                await page.set_viewport_size({'width': width, 'height': height})
                await visit('GPS', 'inav-gps-statistics')
                await by_id('inav-gps-statistics').get_by_text('الرسائل المستلمة').wait_for()
                assert await by_id('gps-configuration-panel').count() == 0
                assert await by_id('gps-satellite-panel').count() == 0
                bounds = await by_id('gps-screen').bounding_box()
                rail = await by_id('main-side-rail').bounding_box() if await by_id('main-side-rail').is_visible() else None
                assert abs(bounds['width'] + (rail['width'] if rail else 0) - width) <= 2, (width, bounds, rail)
                card = await by_id('inav-gps-statistics').bounding_box()
                assert card['width'] >= bounds['width'] - 96, (width, bounds, card)
                widths.append({'window': width, 'workspace': round(bounds['width']), 'card': round(card['width'])})
                assert await page.evaluate('document.documentElement.scrollWidth <= innerWidth')
                await visit('NAVIGATION', 'inav-navigation')
                await by_id('inav-nav-mode').wait_for()
                first = len(bridge.commands)
                await asyncio.sleep(1.5)
                assert set(bridge.commands[first:]) == {121}, bridge.commands[first:]
                await visit('SENSORS', 'inav-sensor-health')
                await by_id('inav-sensor-gyro').wait_for()
                assert await page.locator('[data-testid^="inav-sensor-"]').count() == 9
                first = len(bridge.commands)
                await asyncio.sleep(1.6)
                assert set(bridge.commands[first:]) == {151}, bridge.commands[first:]
                await visit('SETUP', 'family-setup')
            await page.set_viewport_size({'width': 1440, 'height': 900})
            for _ in range(12):
                for tab, panel in [('GPS','inav-gps-statistics'), ('NAVIGATION','inav-navigation'),
                                   ('SENSORS','inav-sensor-health'), ('SETUP','family-setup')]:
                    await visit(tab, panel)
            inav_transitions = len(timings)
            counts = dict(Counter(bridge.commands))
            assert set(counts) == {1, 2, 4, 106, 108, 121, 151, 166}, counts
            await disconnect('family-disconnect')
            bridge.future_api = True
            await connect()
            await by_id('family-setup').get_by_text('INAV · MSP 2.6').wait_for()
            assert await page.locator('[data-testid^="main-rail-"]').count() == 1
            first = len(bridge.commands)
            await asyncio.sleep(1.4)
            assert not bridge.commands[first:], bridge.commands[first:]
            await disconnect('family-disconnect')
            bridge.future_api = False
            bridge.port = 5761
            await connect()
            await by_id('main-rail-CLI').wait_for()
            assert await page.locator('[data-testid^="main-rail-"]').count() == 17
            await visit('GPS', 'gps-configuration-panel')
            assert await by_id('inav-gps-statistics').count() == 0
            assert await by_id('main-rail-NAVIGATION').count() == 0
            await visit('SETUP','setup-chrome-disconnect')
            await disconnect('setup-chrome-disconnect')
            bridge.port = args.inav_port
            await connect()
            await by_id('family-setup').get_by_text('INAV · MSP 2.5').wait_for()
            assert await by_id('main-rail-CLI').count() == 0
            await disconnect('family-disconnect')
            for _ in range(10):
                for port, control, gps_panel in [
                    (args.inav_port, 'family-disconnect', 'inav-gps-statistics'),
                    (5761, 'setup-chrome-disconnect', 'gps-configuration-panel'),
                ]:
                    bridge.port = port
                    await connect()
                    await visit('GPS', gps_panel)
                    await visit('SETUP', control)
                    await disconnect(control)
            bridge.port = 5761
            await connect()
            await by_id('main-rail-CLI').wait_for()
            betaflight_tabs = ['SETUP', 'MOTORS', 'PORTS', 'GPS', 'CONFIGURATIONS', 'RECEIVER', 'PID', 'MODES',
                           'FAILSAFE', 'POWER', 'OSD', 'VTX', 'LED', 'SENSORS', 'BLACKBOX', 'PRESETS']
            for width, height in [(1280, 800), (3440, 2440)]:
                await page.set_viewport_size({'width': width, 'height': height})
                for tab in betaflight_tabs:
                    await visit(tab, 'main-tab-panel-' + tab)
                    assert (await by_id('main-tab-panel-' + tab).inner_text()).strip(), tab
                    assert await page.evaluate('document.documentElement.scrollWidth <= innerWidth'), tab
            # CLI takes exclusive ownership on entry. Ordinary tab clicks must respect it.
            await visit('CLI', 'main-tab-panel-CLI')
            await page.set_viewport_size({'width': 1280, 'height': 800})
            await by_id('main-tab-panel-CLI').wait_for()
            await by_id('main-rail-SETUP').click()
            await by_id('web-alert-title').get_by_text('جلسة CLI نشطة').wait_for()
            await by_id('web-alert-button-0').click()
            assert await by_id('main-tab-panel-CLI').is_visible()
            assert not errors, errors
            print(json.dumps({'inav_commands': counts, 'inav_transitions': inav_transitions,
                              'betaflight_tab_widths': [1280, 3440], 'cli_exclusive_guard': True,
                              'alternating_connections': 20,
                              'viewport_sizes': sizes, 'measured_widths': widths, 'p95_ms_all_transitions': sorted(timings)[int(len(timings)*.95)],
                              'betaflight_tabs': 17, 'inav_tabs': 4, 'unknown_api_tabs': 1, 'page_errors': errors}))
        finally:
            await bridge.close()
            await browser.close()


class QuietHandler(SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--inav', required=True, type=Path, help='INAV 9.1.0 SITL executable')
    parser.add_argument('--betaflight', required=True, type=Path, help='Betaflight 4.5.2 SITL executable')
    parser.add_argument('--chromium', help='Use this browser instead of the installed Playwright Chromium')
    parser.add_argument('--dist', type=Path, default=Path('dist-web'))
    parser.add_argument('--inav-port', type=int, default=15760)
    args = parser.parse_args()
    if not (args.dist / 'index.html').is_file():
        parser.error('Build the production web bundle first with npm run build:web')
    with tempfile.TemporaryDirectory() as temp, ExitStack() as stack:
        for port in (5761, args.inav_port, args.inav_port + 1):
            with socket.socket() as probe:
                probe.bind(('127.0.0.1', port))
        for name, binary, options in [('inav', args.inav, [f'--tcpbaseport={args.inav_port}']),
                                      ('betaflight', args.betaflight, [])]:
            folder = Path(temp) / name
            folder.mkdir()
            if name == 'inav':
                options.append(f'--path={folder / "eeprom.bin"}')
            process = subprocess.Popen([str(binary.resolve()), *options], cwd=folder,
                                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            stack.callback(process.wait, 5)
            stack.callback(process.kill)
        handler = partial(QuietHandler, directory=str(args.dist.resolve()))
        server = stack.enter_context(ThreadingHTTPServer(('127.0.0.1', 0), handler))
        threading.Thread(target=server.serve_forever, daemon=True).start()
        stack.callback(server.shutdown)
        asyncio.run(verify(args, f'http://127.0.0.1:{server.server_port}/'))


if __name__ == '__main__':
    main()
