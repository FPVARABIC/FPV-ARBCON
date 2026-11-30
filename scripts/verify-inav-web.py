"""Exercise the built Arabic web app against local INAV and Betaflight SITL executables."""
import argparse
import asyncio
import json
import socket
import struct
import subprocess
import tempfile
import threading
from collections import Counter
from contextlib import ExitStack
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from time import perf_counter

from playwright.async_api import TimeoutError as BrowserTimeout, async_playwright, expect

# Only the serial port is substituted. The connection flow, parser, scheduler and all pages are production code.
WEB_SERIAL = """
(() => {
  let opened = false, input = null, sink = null, waiting = [];
  window.receiveSerial = data => {
    if (!opened) return;
    const bytes = Uint8Array.from(data);
    if (sink) sink.enqueue(bytes);
    else waiting.push(bytes);
  };
  const port = {
    getInfo: () => ({ usbVendorId: 0x0483, usbProductId: 0x5740 }),
    get readable() {
      if (!opened) return null;
      if (!input) input = new ReadableStream({
        start(controller) {
          sink = controller;
          for (const bytes of waiting) sink.enqueue(bytes);
          waiting = [];
        },
        cancel() { sink = null; input = null; waiting = []; }
      });
      return input;
    },
    async open() {
      opened = true;
      this.writable = new WritableStream({write: data => window.sendSerial(Array.from(data))});
      await window.openSerial();
    },
    async close() {
      await window.closeSerial();
      opened = false; sink = null; input = null; waiting = []; this.writable = null;
    },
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
        self.sent_at = []
        self.future_api = False
        self.test_gps_sample = None
        self.drop_ack = None
        self.waiting_ack = None
        self.dropped = []
        self.hold_command = None
        self.held = asyncio.Event()
        self.release = asyncio.Event()
        self.waypoint_delay = 0
        self.waypoint_started = asyncio.Event()

    def hold_next(self, command):
        self.held.clear()
        self.release.clear()
        self.hold_command = command

    async def open(self):
        for attempt in range(40):
            try:
                reader, self.writer = await asyncio.open_connection('127.0.0.1', self.port)
                break
            except ConnectionRefusedError:
                if attempt == 39:
                    raise
                await asyncio.sleep(.05)

        async def receive():
            buffered = b''
            while data := await reader.read(8192):
                if self.waiting_ack is not None:
                    buffered += data
                    if len(buffered) < 9:
                        continue
                    expected = self.waiting_ack
                    assert buffered[:3] == b'$X>' and int.from_bytes(buffered[4:6], 'little') == expected, (expected, buffered)
                    assert buffered[6:8] == b'\x00\x00', buffered
                    data, buffered = buffered[9:], b''
                    self.dropped.append(expected)
                    self.waiting_ack = None
                    if not data:
                        continue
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
        self.sent_at.append(perf_counter())
        if command == 118 and self.waypoint_delay:
            self.waypoint_started.set()
            await asyncio.sleep(self.waypoint_delay)
        if self.hold_command == command:
            self.hold_command = None
            self.held.set()
            await asyncio.wait_for(self.release.wait(), timeout=10)
        # Deliberately unverified API. All other responses still originate at SITL.
        if self.future_api and command == 1:
            await self.page.evaluate('b => window.receiveSerial(b)', [36,77,62,3,1,0,2,6,6])
            return
        # Only the positive-fix map test supplies a synthetic GPS reply.
        # Stock SITL has no GNSS receiver; all its other replies pass through.
        if command == 106 and self.test_gps_sample is not None:
            payload = self.test_gps_sample
            if packet.startswith(b'$X<'):
                body = struct.pack('<BHH', 0, command, len(payload)) + payload
                response = b'$X>' + body + bytes([crc8(body)])
            else:
                body = bytes([len(payload), command]) + payload
                checksum = 0
                for byte in body:
                    checksum ^= byte
                response = b'$M>' + body + bytes([checksum])
            await self.page.evaluate('b => window.receiveSerial(b)', list(response))
            return
        if self.drop_ack == command:
            self.waiting_ack, self.drop_ack = command, None
        self.writer.write(packet)
        await self.writer.drain()


def crc8(data):
    crc = 0
    for value in data:
        crc ^= value
        for _ in range(8):
            crc = ((crc << 1) ^ (0xd5 if crc & 0x80 else 0)) & 0xff
    return crc


async def seed_local_sitl(port, waypoint_count=2):
    """Populate volatile data in the private INAV process while the browser is disconnected."""
    reader, writer = await asyncio.open_connection('127.0.0.1', port)

    async def request(command, payload=b''):
        body = struct.pack('<BHH', 0, command, len(payload)) + payload
        writer.write(b'$X<' + body + bytes([crc8(body)]))
        await writer.drain()
        header = await asyncio.wait_for(reader.readexactly(8), 3)
        assert header[:3] == b'$X>' and int.from_bytes(header[4:6], 'little') == command, (command, header)
        reply = await asyncio.wait_for(reader.readexactly(int.from_bytes(header[6:8], 'little') + 1), 3)
        assert crc8(header[3:] + reply[:-1]) == reply[-1]
        return reply[:-1]

    try:
        assert await request(2) == b'INAV' and await request(3) == bytes([9, 1, 0])
        for index in range(1, waypoint_count + 1):
            record = struct.pack('<BBiiihhhB', index, 1, index * 10000, -index * 20000,
                                 100, 0, 0, 0, 0xa5 if index == waypoint_count else 0)
            assert await request(209, record) == b''
        assert (await request(20))[-1] == waypoint_count
        assert await request(0x1006, struct.pack('<B4H', 0, 2250, 2000, 2000, 2000)) == b''
        # Disabled persisted rule in the upper half of INAV's 64-bit configured-slot mask.
        rule = struct.pack('<BBbBBiBiB', 33, 0, -1, 0, 0, -37, 0, 0, 0)
        assert await request(0x2023, rule) == b''
        assert await request(0x2214, struct.pack('<Bi', 7, -42)) == b''
        assert await request(0x203b, bytes([33])) == rule[1:]
    finally:
        writer.close()
        await writer.wait_closed()


async def qualify_new_inav_board(page, wire, restart_simulator, *, warmup_seconds=8):
    """Establish a cold-start baseline through the public editor in the same document."""
    get = page.get_by_test_id
    await asyncio.sleep(warmup_seconds)
    first = len(wire.commands)
    await get('main-rail-CONFIGURATIONS').click()
    await get('inav-general-name').wait_for()
    await get('inav-editor-configurations-message').wait_for()
    assert 0x203a in wire.commands[first:], wire.commands[first:]
    await get('main-rail-SETUP').click()
    await get('family-disconnect').click()
    await get('start-configure').wait_for()
    restart_simulator()
    await get('start-configure').click()
    await get('main-rail-CONFIGURATIONS').click()
    await get('inav-general-name').wait_for()
    await expect(get('inav-general-name')).to_be_editable()
    writes = {11, 35, 39, 0x1002, 0x100a, 250}
    assert not writes.intersection(wire.commands[first:]), wire.commands[first:]


async def qualify_new_betaflight_board(page, wire, restart_simulator, *, check_hot_reconnect=False, section="SETUP"):
    """Exercise first-use admission on a real SITL process, retaining the same page/UID."""
    get = page.get_by_test_id
    first = len(wire.commands)
    async def open_original_editor():
        if section == 'SETUP':
            return
        await get(f'main-rail-{section}').click()
        if section == 'CONFIGURATIONS':
            await get('configurations-beeper-unavailable').wait_for(state='attached')
        elif section == 'PORTS':
            await page.locator('[data-testid^="ports-card-toggle-"]').first.wait_for()

    await open_original_editor()
    await get('bf-recovery-prepare').click()
    await page.get_by_role('alertdialog').get_by_text('أوافق على التهيئة', exact=True).click()
    await expect(get('bf-recovery-verify')).to_be_visible()
    prepared = wire.commands[first:].copy()
    assert 246 in prepared and 250 not in prepared, prepared

    async def reconnect(cold):
        if section != 'SETUP':
            await get('main-rail-SETUP').click()
        await get('setup-chrome-disconnect').click()
        await get('start-configure').wait_for()
        if cold:
            restart_simulator()
        await get('start-configure').click()
        await open_original_editor()
        await get('bf-recovery-verify').wait_for()

    if check_hot_reconnect:
        await reconnect(False)
        await get('bf-recovery-verify').click()
        await expect(get('bf-recovery-result')).to_contain_text('ما زالت ساعة المتحكم مضبوطة')
        await expect(get('bf-recovery-verify')).to_be_visible()
    await reconnect(True)
    await get('bf-recovery-verify').click()
    success = 'أصبح الحفظ متاحًا' if section == 'SETUP' else 'تأكّدت إعادة تشغيل المتحكم'
    await expect(get('bf-recovery-result')).to_contain_text(success)
    commands = wire.commands[first:]
    assert commands.count(246) == 1 and 250 not in commands, commands
    return {'prepare': prepared, 'allCommands': commands, 'hotReconnectChecked': check_hot_reconnect, 'section': section}


async def verify(args, url, restart_inav, switch_betaflight):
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
            # MAP and MISSION are nested panels of the single GPS destination.
            primary = 'GPS' if tab in ('MAP', 'MISSION') else tab
            # A resize can replace the rail with the strip before a click settles.
            await page.locator(f'[data-testid="main-rail-{primary}"]:visible, [data-testid="main-tab-{primary}"]:visible').click()
            if primary == 'GPS' and screen != 'main-tab-panel-GPS':
                section = by_id('location-section-' + ('status' if tab == 'GPS' else tab.lower()))
                if await section.get_attribute('aria-selected') != 'true':
                    await section.click()
            try:
                await by_id(screen).wait_for(state='visible')
            except BrowserTimeout as error:
                panel = by_id('main-tab-panel-' + primary)
                detail = await panel.inner_text() if await panel.is_visible() else await page.locator('body').inner_text()
                raise AssertionError(f'{tab} / {screen}, recent MSP {bridge.commands[-14:]}, {detail[-900:]}') from error
            timings.append(round((perf_counter() - start) * 1000))

        async def disconnect(control):
            await by_id(control).click()
            await by_id('main-tabs').wait_for(state='detached')
            await by_id('start-configure').wait_for()

        async def check_location_workspace():
            # A SET, EEPROM or a poll from any other section fails the allowlist.
            # Hold a real status request across a section switch, then release it.
            first = len(bridge.commands)
            await visit('GPS', 'inav-gps-statistics')
            bridge.hold_next(166)
            await asyncio.wait_for(bridge.held.wait(), 5)
            try:
                await by_id('location-section-map').click()
                await by_id('location-map').wait_for()
            finally:
                bridge.release.set()
            await by_id('location-map-empty').get_by_text('بانتظار تثبيت صالح لتحديد موقع الطائرة.').wait_for()
            assert await by_id('location-map-marker').count() == 0
            assert await by_id('location-map-open-external').is_disabled()
            mark = len(bridge.commands)
            # Longer than the 2500 ms interval of the section we just left.
            await asyncio.sleep(2.8)
            map_polls = bridge.commands[mark:]
            assert set(map_polls) == {106}, map_polls

            # A unique signed position exercises the real wire decoder and RTL
            # map renderer. No command is sent to set a GNSS position in SITL.
            bridge.test_gps_sample = struct.pack('<BBiihHHH', 2, 9, 523456789, -41234567,
                                                 21, 0, 0, 75)
            try:
                marker = by_id('location-map-marker')
                await marker.wait_for()
                assert await by_id('location-map-open-external').is_enabled()
                assert await by_id('location-map-latitude').inner_text() == '52.3456789°'
                assert await by_id('location-map-longitude').inner_text() == '-4.1234567°'
                # Plate carrée: north is up and east is right, independent of RTL.
                assert abs(float(await marker.get_attribute('cx')) - 175.8765433) < 1e-5
                assert abs(float(await marker.get_attribute('cy')) - 37.6543211) < 1e-5
            finally:
                bridge.test_gps_sample = None
            await by_id('location-map-empty').wait_for()
            assert await by_id('location-map-marker').count() == 0

            await by_id('location-section-mission').click()
            await by_id('inav-nav-mode').wait_for()
            await by_id('inav-mission-empty').wait_for()
            mark = len(bridge.commands)
            await asyncio.sleep(2.8)
            mission_polls = bridge.commands[mark:]
            assert set(mission_polls) == {121}, mission_polls
            # Actual browser Back must stay in the connected workspace.
            await page.evaluate('history.back()')
            await by_id('location-map-empty').wait_for()
            assert await by_id('main-tabs').is_visible()
            assert await by_id('inav-mission').count() == 0
            await by_id('location-section-back').click()
            await by_id('inav-gps-statistics').wait_for()
            await by_id('location-section-map').click()
            await by_id('location-map-empty').wait_for()
            await visit('SETUP', 'family-setup')
            # Reopen using only the main destination; do not select Status here.
            await by_id('main-rail-GPS').click()
            await by_id('inav-gps-statistics').wait_for()
            assert await by_id('location-section-status').get_attribute('aria-selected') == 'true'
            assert await by_id('location-map').count() == 0
            assert await by_id('inav-mission').count() == 0
            await visit('SETUP', 'family-setup')
            requests = bridge.commands[first:]
            unexpected = [command for command in requests if command not in {20, 106, 108, 121, 166}]
            assert not unexpected, requests
            return {'main_destinations': 1, 'all_request_counts': dict(Counter(requests)), 'map_steady_requests': map_polls,
                    'mission_steady_requests': mission_polls, 'map_no_fix': True,
                    'synthetic_fix': {'latitude': 52.3456789, 'longitude': -4.1234567},
                    'browser_back': 'map', 'section_back': 'status', 'reopened': 'status'}

        async def check_phase3(width, seeded=False):
            measured = {}
            start = len(bridge.commands)
            for tab, screen, ready in [
                ('MISSION', 'inav-mission', 'inav-mission-row-2' if seeded else 'inav-mission-empty'),
                ('MIXER', 'inav-mixer-screen', 'inav-mixer-ready'),
                ('SENSORS', 'inav-calibration', 'inav-calibration-values'),
                ('PROGRAMMING', 'inav-programming', 'inav-programming-ready'),
            ]:
                if tab == 'SENSORS':
                    await visit(tab, 'inav-open-calibration')
                    await by_id('inav-open-calibration').click()
                else:
                    await visit(tab, screen)
                await by_id(ready).wait_for()
                panel = by_id('main-tab-panel-' + ('GPS' if tab == 'MISSION' else tab))
                bounds = await panel.bounding_box()
                content = await by_id(screen).bounding_box()
                rail = await by_id('main-side-rail').bounding_box() if await by_id('main-side-rail').is_visible() else None
                assert abs(bounds['width'] + (rail['width'] if rail else 0) - width) <= 2, (tab, bounds, rail)
                assert content['width'] >= bounds['width'] - 96, (tab, bounds, content)
                assert await page.evaluate('document.documentElement.scrollWidth <= innerWidth'), (tab, width)
                measured[tab] = round(content['width'])
                if tab == 'MISSION' and seeded:
                    markers = by_id('inav-mission-map').locator('svg circle')
                    await markers.nth(1).wait_for()
                    assert await markers.count() == 2
                    assert '0.0020000, -0.0040000' in await by_id(ready).inner_text()
                    assert await page.locator('[data-testid^="inav-mission-row-"]').count() == 2
                if tab == 'MIXER':
                    row = by_id('inav-mixer-0-motor-0')
                    if seeded:
                        assert '0.250' in await row.inner_text()
                    else:
                        assert await row.count() == 0
                if tab == 'SENSORS':
                    for sensor in ('accelerometer', 'compass', 'opticalFlow'):
                        await by_id('inav-calibration-' + sensor).wait_for()
                    await by_id('inav-calibration-faces').wait_for()
                    reading = await by_id('inav-calibration-accelerometer').inner_text()
                    assert all(f'{axis} 4096' in reading for axis in 'XYZ'), reading
                if tab == 'PROGRAMMING':
                    if seeded:
                        assert '-37' in await by_id('inav-programming-slot-33').inner_text()
                        assert '-42' in await by_id('inav-programming-var-7').inner_text()
                    else:
                        await by_id('inav-programming-empty').wait_for()
                if tab == 'SENSORS':
                    await by_id('inav-open-health').click()
                    await by_id('inav-sensor-gyro').wait_for()
            commands = bridge.commands[start:]
            # Opening the GPS destination can deliver its first status sample
            # before the click into the mission subsection. Section ownership is
            # checked separately below after the previous request has drained.
            polling = {106, 108, 121, 151, 166}
            expected = ([20, 118, 118, 20] if seeded else [20]) + [
                0x2000, 0x2010, 0x1005, 0x2020, 0x2000, 14, 0x203c,
            ] + ([0x203b] if seeded else []) + [0x2028, 0x2027]
            assert [c for c in commands if c not in polling] == expected, commands
            await visit('SETUP', 'family-setup')
            return {'viewport': width, **measured}

        try:
            await page.goto(url)
            await connect()
            await by_id('family-setup').get_by_text('INAV · MSP 2.5').wait_for()
            rail = await page.locator('[data-testid^="main-rail-"]').evaluate_all(
                '(nodes) => nodes.map(n => n.dataset.testid)')
            assert rail.count('main-rail-GPS') == 1 and 'main-rail-NAVIGATION' not in rail, rail
            assert len(rail) == 8, rail
            if args.location_regressions:
                location = await check_location_workspace()
                assert not errors, errors
                print(json.dumps({'status': 'PASS', 'inav_tabs': len(rail), 'unified_location': location,
                                  'page_errors': errors}, ensure_ascii=False))
                return
            sizes = [(768, 820), (1024, 768), (1366, 768), (1920, 1080), (2560, 1440), (3440, 2440)]
            for width, height in sizes:
                await page.set_viewport_size({'width': width, 'height': height})
                await visit('GPS', 'inav-gps-statistics')
                for destination, count in [('GPS', 1), ('NAVIGATION', 0)]:
                    menu = page.locator(f'[data-testid="main-rail-{destination}"]:visible, [data-testid="main-tab-{destination}"]:visible')
                    assert await menu.count() == count, (width, destination)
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
                await visit('MISSION', 'inav-navigation')
                await by_id('inav-nav-mode').wait_for()
                await by_id('inav-mission-empty').wait_for()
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
                for tab, panel in [('GPS','inav-gps-statistics'), ('MISSION','inav-navigation'),
                                   ('SENSORS','inav-sensor-health'), ('SETUP','family-setup')]:
                    await visit(tab, panel)
            inav_transitions = len(timings)
            counts = dict(Counter(bridge.commands))
            assert set(counts) == {1, 2, 4, 20, 106, 108, 121, 151, 166}, counts
            location = await check_location_workspace()
            phase3_widths = []
            for width, height in sizes:
                await page.set_viewport_size({'width': width, 'height': height})
                phase3_widths.append(await check_phase3(width))
            await page.set_viewport_size({'width': 1440, 'height': 900})
            # Switch tabs while the first mixer read still owns a serial transaction.
            bridge.hold_next(0x2000)
            await visit('MIXER', 'inav-mixer-screen')
            await asyncio.wait_for(bridge.held.wait(), 5)
            first = len(bridge.commands)
            try:
                await visit('PROGRAMMING', 'inav-programming')
            finally:
                bridge.release.set()
            await by_id('inav-programming-ready').wait_for()
            assert bridge.commands[first:] == [0x203c, 0x2028, 0x2027], bridge.commands[first:]
            await visit('SETUP', 'family-setup')
            await qualify_new_inav_board(page, bridge, restart_inav, warmup_seconds=0)
            await visit('SETUP', 'family-setup')
            editor_widths = []
            for width, height in sizes:
                await page.set_viewport_size({'width': width, 'height': height})
                measured = {}
                for tab, field in [('PORTS', 'inav-port-select'), ('CONFIGURATIONS', 'inav-general-name'), ('MODES', 'inav-mode-add')]:
                    await visit(tab, field)
                    editor = await by_id('inav-editor-' + tab.lower()).bounding_box()
                    body = await by_id(field).bounding_box()
                    assert body['width'] >= editor['width'] - 96, (tab, width, body, editor)
                    assert await page.evaluate('document.documentElement.scrollWidth <= innerWidth'), (tab, width)
                    measured[tab] = round(body['width'])
                editor_widths.append({'window': width, **measured})
            await page.set_viewport_size({'width': 1440, 'height': 900})
            # These three pages reuse the existing routes on both flight controller families.
            writes = {0x100a, 11, 39, 0x1002, 35, 250}
            async def choose(field, value):
                await by_id(field).click()
                await by_id(f'{field}-option-{value}').click()

            async def save(section, expected):
                mark = len(bridge.commands)
                stem = 'inav-editor-' + section
                await by_id(stem + '-bar-save').click()
                await by_id(stem + '-message').get_by_text('حُفظت القيم', exact=False).wait_for()
                actual = [v for v in bridge.commands[mark:] if v in writes]
                assert actual == [*expected, 250], (section, actual)
                return actual

            async def cancel(section, first):
                stem = 'inav-editor-' + section
                await by_id(stem + '-bar-discard').click()
                await by_id(stem + '-message').get_by_text('أُلغي التعديل المحلي.').wait_for()
                assert not (set(bridge.commands[first:]) & writes)

            await visit('GPS', 'inav-gps-statistics')
            await by_id('gps-open-ports').click()
            await by_id('inav-port-select').wait_for()
            await choose('inav-port-select', 2)
            mark = len(bridge.commands)
            await choose('inav-port-baud-1', 7)
            await by_id('ports-open-gps').click()
            await by_id('web-alert-button-0').click()
            assert '57600' in await by_id('inav-port-baud-1').inner_text()
            await by_id('ports-open-gps').click()
            await by_id('web-alert-button-1').click()
            await by_id('inav-gps-statistics').wait_for()
            await by_id('gps-open-ports').click()
            await by_id('inav-port-select').wait_for()
            await choose('inav-port-select', 2)
            assert '115200' in await by_id('inav-port-baud-1').inner_text()
            assert not (set(bridge.commands[mark:]) & writes)
            await visit('CONFIGURATIONS', 'inav-general-name')
            original_name = await by_id('inav-general-name').input_value()
            original_angle = await by_id('inav-general-angle-1').input_value()
            original_offset = await by_id('inav-general-offset').input_value()
            mark = len(bridge.commands)
            await by_id('inav-general-name').fill('مسودة')
            await by_id('main-rail-MIXER').click()
            await by_id('web-alert-button-0').click()
            assert await by_id('inav-general-name').input_value() == 'مسودة'
            assert 0x2010 not in bridge.commands[mark:]
            await by_id('main-rail-MIXER').click()
            await by_id('web-alert-button-1').click()
            await by_id('inav-mixer-ready').wait_for()
            await visit('CONFIGURATIONS', 'inav-general-name')
            assert await by_id('inav-general-name').input_value() == original_name
            assert not (set(bridge.commands[mark:]) & writes)
            mark = len(bridge.commands)
            await by_id('inav-general-name').fill('تجربة')
            await cancel('configurations', mark)
            assert await by_id('inav-general-name').input_value() == original_name
            await by_id('inav-general-name').fill('تجربة')
            await by_id('inav-general-angle-1').fill('-12.3')
            await by_id('inav-general-offset').fill('90')
            general_writes = await save('configurations', [11, 39, 0x1002])
            await visit('MISSION', 'inav-nav-mode')
            await visit('PORTS', 'inav-port-select')
            await choose('inav-port-select', 2)
            mark = len(bridge.commands)
            await choose('inav-port-baud-1', 7)
            await cancel('ports', mark)
            assert '115200' in await by_id('inav-port-baud-1').inner_text()
            await choose('inav-port-baud-1', 7)
            await choose('inav-port-add', 1)
            port_writes = await save('ports', [0x100a])
            await visit('MODES', 'inav-mode-add')
            mark = len(bridge.commands)
            await choose('inav-mode-add', 1)  # ANGLE, explicitly chosen.
            await cancel('modes', mark)
            assert await by_id('inav-mode-slot-0').count() == 0
            await choose('inav-mode-add', 1)
            await choose('inav-mode-aux-0', 2)
            mode_writes = await save('modes', [35])
            first = len(bridge.commands)
            await asyncio.sleep(1.6)
            assert set(bridge.commands[first:]) == {113}, bridge.commands[first:]
            await visit('MISSION', 'inav-nav-mode')
            await by_id('inav-mission-empty').wait_for()
            first = len(bridge.commands)
            await asyncio.sleep(1.6)
            assert set(bridge.commands[first:]) == {121}, bridge.commands[first:]
            await visit('SETUP', 'family-disconnect')
            await disconnect('family-disconnect')
            restart_inav()
            await connect()
            await visit('CONFIGURATIONS', 'inav-general-name')
            assert await by_id('inav-general-name').input_value() == 'تجربة'
            assert await by_id('inav-general-angle-1').input_value() == '-12.3'
            assert await by_id('inav-general-offset').input_value() == '90'
            await by_id('inav-general-name').fill(original_name)
            await by_id('inav-general-angle-1').fill(original_angle)
            await by_id('inav-general-offset').fill(original_offset)
            await save('configurations', [11, 39, 0x1002])
            await visit('PORTS', 'inav-port-select')
            await choose('inav-port-select', 2)
            assert '57600' in await by_id('inav-port-baud-1').inner_text()
            await by_id('inav-port-remove-1').click()
            await choose('inav-port-baud-1', 8)
            await save('ports', [0x100a])
            await visit('MODES', 'inav-mode-slot-0')
            assert 'AUX 3' in await by_id('inav-mode-aux-0').inner_text()
            await by_id('inav-mode-remove-0').click()
            await save('modes', [35])
            # Lose the real EEPROM ACK. The FC finishes the write and the UI must
            # distinguish that unknown outcome from either success or rejection.
            await visit('CONFIGURATIONS', 'inav-general-name')
            await by_id('inav-general-name').fill('ACK test')
            bridge.drop_ack = 250
            first = len(bridge.commands)
            await by_id('inav-editor-configurations-bar-save').click()
            await by_id('inav-editor-configurations-message').get_by_text('فُقد الرد', exact=False).wait_for()
            assert bridge.dropped == [250] and bridge.commands[first:].count(250) == 1
            await visit('PORTS', 'inav-editor-ports-review')
            assert await by_id('inav-editor-ports-bar-save').count() == 0
            if await by_id('inav-port-select').count():
                assert await by_id('inav-port-select').is_disabled()
            assert not (set(bridge.commands[first + bridge.commands[first:].index(250) + 1:]) & writes)
            await visit('SETUP', 'family-disconnect')
            await disconnect('family-disconnect')
            restart_inav()
            await connect()
            await visit('CONFIGURATIONS', 'inav-general-name')
            assert await by_id('inav-general-name').input_value() == 'ACK test'
            await by_id('inav-editor-configurations-confirm-current').wait_for()
            await by_id('inav-general-name').fill(original_name)
            await save('configurations', [11])
            await visit('SETUP', 'family-disconnect')
            await disconnect('family-disconnect')
            await seed_local_sitl(args.inav_port)
            await connect()
            await check_phase3(1440, seeded=True)
            await disconnect('family-disconnect')
            count = 24
            await seed_local_sitl(args.inav_port, waypoint_count=count)
            await connect()
            first = len(bridge.commands)
            bridge.waypoint_delay = .12
            await visit('MISSION', 'inav-mission')
            await by_id(f'inav-mission-row-{count}').wait_for()
            requests = list(zip(bridge.commands[first:], bridge.sent_at[first:]))
            waypoint_times = [t for c, t in requests if c == 118]
            assert len(waypoint_times) == count, requests
            live = [t for c, t in requests if c == 121 and waypoint_times[0] < t < waypoint_times[-1]]
            assert len(live) >= 2, requests
            checkpoints = [waypoint_times[0], *live, waypoint_times[-1]]
            longest_gap = max(b - a for a, b in zip(checkpoints, checkpoints[1:]))
            assert longest_gap < 2.5, requests  # INAV navigation status becomes stale at 2500 ms.
            bridge.waypoint_started.clear()
            await by_id('inav-mission-reload').click()
            await asyncio.wait_for(bridge.waypoint_started.wait(), 3)
            await visit('MIXER', 'inav-mixer-ready')
            first = len(bridge.commands)
            await asyncio.sleep(.9)
            assert set(bridge.commands[first:]).isdisjoint({118, 121}), bridge.commands[first:]
            bridge.waypoint_delay = 0
            await visit('SETUP', 'family-disconnect')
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
            assert await by_id('location-section-mission').count() == 0
            await visit('MAP', 'location-map-empty')
            assert await by_id('inav-mission').count() == 0
            await by_id('location-section-back').click()
            await by_id('gps-configuration-panel').wait_for()
            assert await by_id('main-rail-MIXER').count() == 0
            assert await by_id('main-rail-PROGRAMMING').count() == 0
            await visit('SENSORS', 'main-tab-panel-SENSORS')
            assert await by_id('inav-open-calibration').count() == 0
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
            bf_editor_checks = 0
            if args.betaflight_editors:
                switch_betaflight('editors')
                bridge.port = 5761
                await connect()
                await visit('PORTS', 'ports-gps-integration')
                assert await page.locator('[data-testid^="ports-card-toggle-"]').count() > 0
                await visit('MODES', 'modes-mode-0')
                await visit('CONFIGURATIONS', 'configurations-craft-name')
                await by_id('configurations-beeper-unavailable').wait_for()
                assert await by_id('configurations-beeper-rxLost').count() == 0
                original = await by_id('configurations-craft-name').input_value()
                new_name = 'AR WEB CHECK' if original != 'AR WEB CHECK' else 'AR WEB TEST'
                for value in (new_name, original):
                    await visit('SETUP', 'setup-chrome-disconnect')
                    await qualify_new_betaflight_board(page, bridge, lambda: switch_betaflight('editors'))
                    await visit('CONFIGURATIONS', 'configurations-craft-name')
                    await by_id('configurations-beeper-unavailable').wait_for()
                    mark = len(bridge.commands)
                    await by_id('configurations-craft-name').fill(value)
                    await by_id('configurations-save').click()
                    await by_id('web-alert-button-1').click()
                    await by_id('configurations-save-outcome').get_by_text('تم الحفظ في الذاكرة الدائمة والتحقق', exact=False).wait_for()
                    sent = [c for c in bridge.commands[mark:] if c in (0x3007, 185, 250, 68)]
                    assert sent == [0x3007, 250, 68], sent
                    await visit('SETUP', 'setup-chrome-disconnect')
                    await disconnect('setup-chrome-disconnect')
                    switch_betaflight('editors')  # Same backing EEPROM, fresh process and session.
                    await connect()
                    await visit('CONFIGURATIONS', 'configurations-craft-name')
                    assert await by_id('configurations-craft-name').input_value() == value
                    bf_editor_checks += 1
                await visit('SETUP', 'setup-chrome-disconnect')
                await disconnect('setup-chrome-disconnect')
                switch_betaflight('legacy')
            bridge.port = 5761
            await connect()
            await by_id('main-rail-CLI').wait_for()
            await qualify_new_betaflight_board(page, bridge, lambda: switch_betaflight('legacy'))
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
            print(json.dumps({'inav_commands': counts, 'inav_transitions': inav_transitions, 'unified_location': location,
                              'betaflight_tab_widths': [1280, 3440], 'cli_exclusive_guard': True,
                              'alternating_connections': 20,
                              'viewport_sizes': sizes, 'measured_widths': widths, 'p95_ms_all_transitions': sorted(timings)[int(len(timings)*.95)],
                              'inav_tools_workspace_widths': phase3_widths, 'inav_tools_seeded': True,
                              'delayed_waypoints': count, 'interleaved_nav_polls': len(live),
                              'longest_nav_gap_ms': round(longest_gap * 1000),
                              'inav_interrupted_mixer_read': True, 'betaflight_tabs': 17,
                              'betaflight_1_47_cold_readbacks': bf_editor_checks, 'inav_tabs': 8,
                              'editor_writes': [general_writes, port_writes, mode_writes], 'editor_field_widths': editor_widths,
                              'cold_restarts': 2, 'lost_eeprom_ack': bridge.dropped, 'unknown_api_tabs': 1, 'page_errors': errors}))
        finally:
            await bridge.close()
            await browser.close()


class QuietHandler(SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass


async def verify_repair_regressions(args, url, restart_inav):
    """Drive two reported production failures; the simulator keeps its EEPROM across restarts."""
    results = {}
    mutations = {11, 35, 39, 0x1002, 0x100a, 250}
    async with async_playwright() as pw:
        browser = await pw.chromium.launch(executable_path=args.chromium,
                                           args=['--no-sandbox', '--disable-dev-shm-usage'])
        for case in ('F1', 'F6'):
            page = await browser.new_page(viewport={'width': 1366, 'height': 768}, locale='ar')
            bridge = PortBridge(page, args.inav_port)
            by_id = page.get_by_test_id
            evidence = {}
            page_errors = []
            page.on('pageerror', lambda error: page_errors.append(str(error)))
            for name, method in [('openSerial', bridge.open), ('closeSerial', bridge.close),
                                 ('sendSerial', bridge.send)]:
                await page.expose_function(name, method)
            await page.add_init_script(WEB_SERIAL)

            async def connect():
                await by_id('start-configure').click()
                await by_id('main-tabs').wait_for()

            async def reload_connected_page():
                # The browser document disappears; the simulator and its RAM remain powered.
                await page.reload(wait_until='domcontentloaded')
                await bridge.close()
                await connect()

            async def visit(tab, target):
                await by_id('main-rail-' + tab).click()
                await by_id(target).wait_for()

            async def focus_id():
                return await page.evaluate("document.activeElement?.getAttribute('data-testid')")

            def writes_since(first):
                return [cmd for cmd in bridge.commands[first:] if cmd in mutations]

            try:
                await page.goto(url)
                await connect()
                await qualify_new_inav_board(page, bridge, restart_inav)
                field = by_id('inav-general-name')
                if case == 'F1':
                    original = await field.input_value()
                    changed = 'ReloadAudit' if original != 'ReloadAudit' else 'ReloadAudit2'
                    start = len(bridge.commands)
                    bridge.drop_ack = 11  # INAV processes SET_NAME; the reply is lost in transit.
                    await field.fill(changed)
                    await by_id('inav-editor-configurations-bar-save').click()
                    await by_id('inav-editor-configurations-message').wait_for()
                    await visit('MODES', 'inav-editor-modes-review')
                    evidence['firstEditorMutations'] = writes_since(start)
                    assert bridge.dropped == [11] and writes_since(start) == [11], evidence

                    await reload_connected_page()
                    mark = len(bridge.commands)
                    await visit('MODES', 'inav-mode-add')
                    review = await by_id('inav-editor-modes-review').is_visible()
                    disabled = await by_id('inav-mode-add').is_disabled()
                    if not review and not disabled:
                        # Reproduce the old failure down to the actual flash, in private SITL only.
                        await by_id('inav-mode-add').click()
                        await by_id('inav-mode-add-option-1').click()
                        await by_id('inav-editor-modes-bar-save').click()
                        await by_id('inav-editor-modes-message').get_by_text('حُفظت القيم', exact=False).wait_for()
                    evidence.update(reviewAfterReload=review, modesDisabled=disabled,
                                    crossEditorMutations=writes_since(mark))
                    await visit('SETUP', 'family-disconnect')
                    await by_id('family-disconnect').click()
                    await by_id('start-configure').wait_for()
                    restart_inav()
                    await connect()
                    await visit('CONFIGURATIONS', 'inav-general-name')
                    evidence.update(original=original, afterPowerCycle=await field.input_value())
                    assert review and disabled and not evidence['crossEditorMutations'], evidence
                    assert evidence['afterPowerCycle'] == original, evidence
                    # Only a fresh snapshot in the originating editor can clear the durable guard.
                    mark = len(bridge.commands)
                    await by_id('inav-editor-configurations-confirm-current').click()
                    await by_id('inav-editor-configurations-message').get_by_text('حُفظت القيم', exact=False).wait_for()
                    evidence['explicitReviewMutations'] = writes_since(mark)
                    assert evidence['explicitReviewMutations'] == [250], evidence
                    await visit('MODES', 'inav-mode-add')
                    assert await by_id('inav-mode-add').is_enabled()
                    assert not await by_id('inav-editor-modes-review').is_visible()
                else:
                    mark = len(bridge.commands)
                    await field.fill('مسودة')
                    await by_id('main-rail-MIXER').click()
                    await by_id('web-alert-button-0').wait_for()
                    initial_focus = await focus_id()
                    form = page.get_by_role('alertdialog', name='تغييرات غير محفوظة')
                    safe_role = await form.get_by_role('button', name='العودة للحفظ').count()
                    leave_role = await form.get_by_role('button', name='الانتقال دون حفظ').count()
                    forward = []
                    for _ in range(3):
                        await page.keyboard.press('Tab')
                        forward.append(await focus_id())
                    await page.keyboard.type('X')
                    backward = []
                    for _ in range(3):
                        await page.keyboard.press('Shift+Tab')
                        backward.append(await focus_id())
                    evidence.update(initialFocus=initial_focus, namedActions=[safe_role, leave_role],
                                    forward=forward, backward=backward, background=await field.input_value())
                    await page.keyboard.press('Escape')
                    evidence.update(dialogClosed=not await by_id('web-alert-button-0').is_visible(),
                                    returnFocus=await focus_id(), mutations=writes_since(mark))
                    safe, leave = 'web-alert-button-0', 'web-alert-button-1'
                    assert initial_focus == safe and [safe_role, leave_role] == [1, 1], evidence
                    assert forward == [leave, safe, leave] and backward == [safe, leave, safe], evidence
                    assert evidence['background'] == 'مسودة' and not evidence['mutations'], evidence
                    assert evidence['dialogClosed'] and evidence['returnFocus'] == 'main-rail-MIXER', evidence
                    assert await field.is_visible(), evidence
                    # The rail and horizontal strip mount different elements for the same tab.
                    evidence['responsiveReturn'] = []
                    for previous, width, current in [('rail', 1000, 'tab'), ('tab', 1366, 'rail')]:
                        await by_id(f'main-{previous}-MIXER').click()
                        await form.wait_for()
                        await page.set_viewport_size({'width': width, 'height': 768})
                        await by_id(f'main-{current}-MIXER').wait_for()
                        await page.keyboard.press('Escape')
                        await form.wait_for(state='detached')
                        restored = await focus_id()
                        await page.keyboard.press('Tab')
                        step = {'width': width, 'restored': restored, 'nextTab': await focus_id(),
                                'draft': await field.input_value(), 'writes': writes_since(mark)}
                        evidence['responsiveReturn'].append(step)
                        assert restored == f'main-{current}-MIXER', step
                        assert step['nextTab'] == f'main-{current}-SENSORS', step
                        assert step['draft'] == 'مسودة' and not step['writes'], step
                assert not page_errors, page_errors
                results[case] = {'status': 'PASS', 'evidence': evidence}
            except (AssertionError, BrowserTimeout) as error:
                results[case] = {'status': 'FAIL', 'evidence': evidence,
                                 'error': str(error), 'pageErrors': page_errors}
            finally:
                await bridge.close()
                await page.close()
        await browser.close()
    print(json.dumps(results, ensure_ascii=False, indent=2))
    if any(row['status'] != 'PASS' for row in results.values()):
        raise SystemExit(1)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--inav', required=True, type=Path, help='INAV 9.1.0 SITL executable')
    parser.add_argument('--betaflight', type=Path, help='Betaflight 4.5.2 SITL executable')
    parser.add_argument('--betaflight-editors', type=Path, help='Optional stock Betaflight 2025.12.2 SITL for read/write checks on API 1.47')
    parser.add_argument('--chromium', help='Use this browser instead of the installed Playwright Chromium')
    parser.add_argument('--dist', type=Path, default=Path('dist-web'))
    parser.add_argument('--inav-port', type=int, default=15760)
    checks = parser.add_mutually_exclusive_group()
    checks.add_argument('--location-regressions', action='store_true',
                        help='Run the unified INAV location, history and wire-ownership checks')
    checks.add_argument('--repair-regressions', action='store_true',
                        help='Run the F1/F6 browser acceptance cases on INAV only')
    args = parser.parse_args()
    inav_only = args.repair_regressions or args.location_regressions
    if not inav_only and not args.betaflight:
        parser.error('--betaflight is required for the complete simulator run')
    if not (args.dist / 'index.html').is_file():
        parser.error('Build the production web bundle first with npm run build:web')
    with tempfile.TemporaryDirectory() as temp, ExitStack() as stack:
        ports = [args.inav_port, args.inav_port + 1]
        if not inav_only:
            ports.append(5761)
        for port in ports:
            with socket.socket() as probe:
                probe.bind(('127.0.0.1', port))
        running = {}
        def start(name, binary, options, folder):
            process = subprocess.Popen([str(binary.resolve()), *options], cwd=folder, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            stack.callback(process.wait, 5)
            stack.callback(process.kill)
            running[name] = (process, binary, options, folder)

        def restart_inav():
            process, binary, options, folder = running['inav']
            process.kill()
            process.wait(5)
            start('inav', binary, options, folder)

        def switch_betaflight(version):
            process, _, _, _ = running['betaflight']
            process.kill()
            process.wait(5)
            folder = Path(temp) / ('betaflight-editors' if version == 'editors' else 'betaflight')
            folder.mkdir(exist_ok=True)
            binary = args.betaflight_editors if version == 'editors' else args.betaflight
            start('betaflight', binary, [], folder)

        for name, binary, options in [('inav', args.inav, [f'--tcpbaseport={args.inav_port}']),
                                      ('betaflight', args.betaflight, [])]:
            if name == 'betaflight' and inav_only:
                continue
            folder = Path(temp) / name
            folder.mkdir()
            if name == 'inav':
                options.append(f'--path={folder / "eeprom.bin"}')
            start(name, binary, options, folder)
        handler = partial(QuietHandler, directory=str(args.dist.resolve()))
        server = stack.enter_context(ThreadingHTTPServer(('127.0.0.1', 0), handler))
        threading.Thread(target=server.serve_forever, daemon=True).start()
        stack.callback(server.shutdown)
        url = f'http://127.0.0.1:{server.server_port}/'
        if args.repair_regressions:
            asyncio.run(verify_repair_regressions(args, url, restart_inav))
        else:
            asyncio.run(verify(args, url, restart_inav, switch_betaflight))


if __name__ == '__main__':
    main()
