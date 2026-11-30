"""Exercise the production INAV save journal in Chromium with two same-origin windows.

Use the official INAV 9.1.0 SITL. Each window has a private simulator socket.
Only MSP_UID is substituted, so tests can give two inputs the same or different
identities. All editor reads, SETs and EEPROM acknowledgements come from SITL.
"""
import argparse
import asyncio
import importlib
import json
import socket
import struct
import subprocess
import tempfile
import threading
from contextlib import AsyncExitStack, ExitStack
from functools import partial
from http.server import ThreadingHTTPServer
from pathlib import Path
from time import perf_counter

from playwright.async_api import async_playwright, expect

existing = importlib.import_module('verify-inav-web')
UID_A = bytes(range(1, 13))
UID_B = bytes(range(21, 33))
WRITES = {0x100a, 11, 39, 0x1002, 35, 250}
GENERAL = 'inav-editor-configurations'
NAME = 'inav-general-name'
KEY = 'fpv-arabic:pending-save:v1:INAV:' + UID_A.hex()


class UidBridge(existing.PortBridge):
    def __init__(self, page, port, uid):
        super().__init__(page, port)
        self.uid = uid

    async def send(self, data):
        if bytes(data[:3]) == b'$X<' and int.from_bytes(bytes(data[4:6]), 'little') == 160:
            self.commands.append(160)
            self.sent_at.append(perf_counter())
            body = struct.pack('<BHH', 0, 160, len(self.uid)) + self.uid
            packet = b'$X>' + body + bytes([existing.crc8(body)])
            await self.page.evaluate('packet => window.receiveSerial(packet)', list(packet))
        else:
            await super().send(data)

    def writes_since(self, index=0):
        return [cmd for cmd in self.commands[index:] if cmd in WRITES]


async def open_editor(stack, context, url, port, uid, init_script=None):
    page = await context.new_page()
    page.on('pageerror', lambda err: print('page error:', str(err), flush=True))
    stack.push_async_callback(page.close)
    bridge = UidBridge(page, port, uid)
    stack.push_async_callback(bridge.close)
    for name, callback in [('openSerial', bridge.open), ('closeSerial', bridge.close), ('sendSerial', bridge.send)]:
        await page.expose_function(name, callback)
    await page.add_init_script(existing.WEB_SERIAL)
    if init_script:
        await page.add_init_script(init_script)
    await page.goto(url)
    await connect_editor(page)
    return page, bridge


async def connect_editor(page):
    await page.get_by_test_id('start-configure').click()
    await page.get_by_test_id('main-rail-CONFIGURATIONS').click()
    await page.get_by_test_id(NAME).wait_for()


async def confirm_cold_start(page, wire, restart):
    # In a new profile no previously persisted state is known. Exercise the
    # real editor's enrollment from a live timer, a new boot and the same UID.
    field = page.get_by_test_id(NAME)
    await expect(field).not_to_be_editable()
    assert 0x203a in wire.commands, ('missing INAV boot timer observation', wire.commands)
    assert wire.writes_since() == []
    await page.get_by_test_id('main-rail-SETUP').click()
    await page.get_by_test_id('family-disconnect').click()
    await page.get_by_test_id('start-configure').wait_for()
    restart(wire.port)
    mark = len(wire.commands)
    await connect_editor(page)
    assert 0x203a in wire.commands[mark:], ('missing boot timer after cold restart', wire.commands[mark:])
    assert wire.writes_since(mark) == []


async def enter_name(page, value):
    field = page.get_by_test_id(NAME)
    await field.click()
    await field.press('ControlOrMeta+a')
    await field.press_sequentially(value, delay=25)


async def check_tabs(context, url, port, restart):
    async with AsyncExitStack() as stack:
        owner, wire_a = await open_editor(stack, context, url, port, UID_A)
        await confirm_cold_start(owner, wire_a, restart)
        await expect(owner.get_by_test_id(NAME)).to_be_editable()
        peer, wire_peer = await open_editor(stack, context, url, port + 10, UID_A)
        await enter_name(peer, 'OtherTab')
        await expect(peer.get_by_test_id(GENERAL + '-bar-save')).to_be_visible()
        await owner.bring_to_front()
        await enter_name(owner, 'Owner')
        await expect(owner.get_by_test_id(GENERAL + '-bar-save')).to_be_visible()
        # Stop the very first SET at the simulated port boundary, before it can be acknowledged.
        wire_a.hold_command = 11
        await owner.get_by_test_id(GENERAL + '-bar-save').click()
        await asyncio.wait_for(wire_a.held.wait(), 8)
        try:
            held = await peer.evaluate('(async () => (await navigator.locks.query()).held.map(lock => lock.name))')
            assert KEY in held, ('missing transaction lock at first SET', held)
            record = await peer.evaluate('key => JSON.parse(localStorage.getItem(key))', KEY)
            assert record and record['section'] == 'CONFIGURATIONS', ('missing write-ahead entry at first SET', record)
            mark = len(wire_peer.commands)
            await peer.get_by_test_id(GENERAL + '-bar-save').click()
            await peer.get_by_test_id(GENERAL + '-message').wait_for()
            assert wire_peer.writes_since(mark) == [], ('concurrent same-UID writes', wire_peer.writes_since(mark))
        finally:
            wire_a.release.set()
        await expect(owner.get_by_test_id(GENERAL + '-message')).to_contain_text('حُفظت القيم')
        assert wire_a.writes_since() == [11, 250], wire_a.writes_since()
        assert await peer.evaluate('key => localStorage.getItem(key)', KEY) is None

        # An ambiguous SET with no EEPROM must survive a new connection in the
        # other window. A fixture with a different UID must still save normally.
        wire_a.drop_ack = 11
        await enter_name(owner, 'NeedsReview')
        await owner.get_by_test_id(GENERAL + '-bar-save').click()
        await expect(owner.get_by_test_id(GENERAL + '-message')).to_contain_text('انقطع تأكيد التعديل')
        assert wire_a.dropped == [11] and wire_a.writes_since() == [11, 250, 11]
        await wire_peer.close()
        await peer.close()
        peer, wire_b = await open_editor(stack, context, url, port + 10, UID_B)
        await confirm_cold_start(peer, wire_b, restart)
        await expect(peer.get_by_test_id(NAME)).to_be_editable()
        await enter_name(peer, 'Independent')
        await peer.get_by_test_id(GENERAL + '-bar-save').click()
        await expect(peer.get_by_test_id(GENERAL + '-message')).to_contain_text('حُفظت القيم')
        assert wire_b.writes_since() == [11, 250], wire_b.writes_since()
        await wire_a.close()
        await owner.close()
        owner, wire_back = await open_editor(stack, context, url, port, UID_A)
        await owner.get_by_test_id('main-rail-MODES').click()
        await owner.get_by_test_id('inav-editor-modes-review').wait_for()
        assert wire_back.writes_since() == []
        assert await owner.get_by_test_id('inav-editor-modes-bar-save').count() == 0
        print(json.dumps({'case': 'same-origin two-window exclusion and A/B/A', 'status': 'PASS',
                          'other_tab_writes_while_A_held': [], 'board_B_writes': [11, 250],
                          'board_A_pending_after_B_save': True}), flush=True)


async def check_fault(context, url, port, restart, name, uid, script):
    async with AsyncExitStack() as stack:
        page, wire = await open_editor(stack, context, url, port, uid, script)
        if name == 'write quota exhausted':
            await confirm_cold_start(page, wire, restart)
            assert await page.evaluate('window.quotaSetCalls > 0'), 'the quota fault was not exercised'
        field = page.get_by_test_id(NAME)
        if await field.is_editable():
            # Older builds permitted this ordinary action with no identity or journal.
            await enter_name(page, 'Check ' + name[:7])
            await page.get_by_test_id(GENERAL + '-bar-save').click()
        reason = 'معرّف اللوحة' if name == 'unknown UID' else 'سجل الحفظ'
        await expect(page.get_by_test_id(GENERAL + '-message')).to_contain_text(reason)
        assert wire.writes_since() == [], (name, wire.writes_since())
        await expect(field).not_to_be_editable()
        print(json.dumps({'case': name, 'status': 'PASS', 'set_or_eeprom': []}), flush=True)


async def verify(args, url, restart, started):
    async with async_playwright() as pw, AsyncExitStack() as stack:
        browser = await pw.chromium.launch(executable_path=args.chromium,
                                           args=['--no-sandbox', '--disable-dev-shm-usage'])
        stack.push_async_callback(browser.close)
        failures = []
        cases = [
            ('tabs', check_tabs, []),
            ('unknown UID', check_fault, ['unknown UID', bytes(12), None]),
            ('corrupt record', check_fault, ['corrupt record', UID_A,
                 f'localStorage.setItem({json.dumps(KEY)}, "{{broken");']),
            ('read denied', check_fault, ['read denied', UID_A,
                 'Object.defineProperty(window, "localStorage", {get(){throw new DOMException("blocked","SecurityError")}});']),
            ('web locks unavailable', check_fault, ['web locks unavailable', UID_A,
                 'Object.defineProperty(navigator, "locks", {value: undefined});']),
            ('write quota exhausted', check_fault, ['write quota exhausted', UID_A,
                 'window.quotaSetCalls = 0; Storage.prototype.setItem = function(){window.quotaSetCalls++;throw new DOMException("full","QuotaExceededError")};']),
        ]
        for name, test, extra in cases:
            context = await browser.new_context(viewport={'width': 1366, 'height': 768}, locale='ar')
            context.set_default_timeout(8000)
            try:
                if name in ('tabs', 'write quota exhausted'):
                    # An eight-second first sample is distinguishable from the
                    # timer immediately after a real restart on the same EEPROM.
                    await asyncio.sleep(max(0, 8 - (perf_counter() - started[args.port])))
                await test(context, url, args.port, restart, *extra)
            except Exception as error:
                failures.append(name)
                print(json.dumps({'case': name, 'status': 'FAIL', 'error': str(error)}, ensure_ascii=False), flush=True)
            finally:
                await context.close()
        if failures:
            raise AssertionError(f'Failed cases: {", ".join(failures)}')


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument('--inav', type=Path, required=True)
    cli.add_argument('--dist', type=Path, default=Path('dist-web'))
    cli.add_argument('--chromium')
    cli.add_argument('--port', type=int, default=17460)
    args = cli.parse_args()
    if not (args.dist / 'index.html').is_file():
        cli.error('Build the production web bundle first.')
    with tempfile.TemporaryDirectory() as temp, ExitStack() as stack:
        processes = {}
        started = {}

        def stop(port):
            process = processes.pop(port, None)
            if process is not None:
                process.kill()
                process.wait(timeout=5)

        def restart(port):
            stop(port)
            folder = Path(temp) / str(port)
            folder.mkdir(exist_ok=True)
            processes[port] = subprocess.Popen([str(args.inav.resolve()), f'--tcpbaseport={port}',
                                                f'--path={folder / "eeprom.bin"}'], cwd=folder,
                                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            started[port] = perf_counter()

        for port in [args.port, args.port + 10]:
            with socket.socket() as probe:
                probe.bind(('127.0.0.1', port))
            restart(port)
            stack.callback(stop, port)
        handler = partial(existing.QuietHandler, directory=str(args.dist.resolve()))
        server = stack.enter_context(ThreadingHTTPServer(('127.0.0.1', 0), handler))
        threading.Thread(target=server.serve_forever, daemon=True).start()
        stack.callback(server.shutdown)
        asyncio.run(verify(args, f'http://127.0.0.1:{server.server_port}/', restart, started))


if __name__ == '__main__':
    main()
