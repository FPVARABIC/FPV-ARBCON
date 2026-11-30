"""Check that a fresh armed report stops a web Ports save after its real serial SET.

Run with --dist dist-web --betaflight /path/to/2025.12.2/SITL --chromium /path/to/chromium.
The real simulator handles all requests. After it acknowledges the first SET,
only the BOXARM bit in subsequent STATUS_EX responses to the browser is changed.
"""
import argparse
import asyncio
import importlib
import json
import subprocess
import tempfile
import threading
from functools import partial
from http.server import ThreadingHTTPServer
from pathlib import Path

from playwright.async_api import async_playwright

existing = importlib.import_module('verify-inav-web')

# Both the simulated port and the application can receive fragments. Forward
# whole frames, retaining every unmodified response byte for other commands.
ARM_AFTER_SERIAL_SET = """() => {
    const receive = window.receiveSerial;
    const buffered = [];
    let boxIds = [];
    const trace = window.portsTestTrace = {setAcks: 0, substituted: 0};
    window.receiveSerial = chunk => {
        buffered.push(...chunk);
        while (buffered.length >= 6) {
            if (buffered[0] !== 36 || ![77, 88].includes(buffered[1])) {
                throw new Error('Unexpected MSP prefix');
            }
            const v1 = buffered[1] === 77;
            if (!v1 && buffered.length < 8) return;
            const length = v1 ? buffered[3] + 6 : (buffered[6] | (buffered[7] << 8)) + 9;
            if (buffered.length < length) return;
            const frame = buffered.splice(0, length);
            const command = v1 ? frame[4] : frame[4] | (frame[5] << 8);
            if (frame[2] === 62) {
                if (command === 119 && v1) boxIds = frame.slice(5, -1);
                if (command === 0x100a) trace.setAcks++;
                if (command === 150 && v1 && trace.setAcks > 0) {
                    const index = boxIds.indexOf(0);
                    if (index < 0 || index >= 32) throw new Error('Unexpected BOXARM location');
                    frame[5 + 6 + (index >> 3)] |= 1 << (index % 8);
                    frame[frame.length - 1] = frame.slice(3, -1).reduce((crc, byte) => crc ^ byte, 0);
                    trace.substituted++;
                }
            }
            receive(frame);
        }
    };
}"""


async def check_ports(page, bridge, url, restart):
    for name, callback in [('openSerial', bridge.open), ('sendSerial', bridge.send), ('closeSerial', bridge.close)]:
        await page.expose_function(name, callback)
    await page.add_init_script(existing.WEB_SERIAL)
    await page.goto(url)
    await page.evaluate(ARM_AFTER_SERIAL_SET)
    by_id = page.get_by_test_id
    await by_id('start-configure').click()
    await existing.qualify_new_betaflight_board(page, bridge, restart)
    await by_id('main-rail-PORTS').click()
    card = page.locator('[data-testid^="ports-card-toggle-"]').nth(1)
    await card.wait_for()
    port = (await card.get_attribute('data-testid')).split('-')[-1]
    role = by_id(f'ports-{port}-msp')
    if not await role.is_visible():
        await card.click()
    await role.click()

    start = len(bridge.commands)
    await by_id('ports-save').click()
    if await by_id('web-alert-button-1').is_visible():
        await by_id('web-alert-button-1').click()
    notice = await by_id('ports-save-outcome').inner_text()
    commands = bridge.commands[start:]
    mutations = [cmd for cmd in commands if cmd in (0x100a, 37, 250, 68)]
    trace = await page.evaluate('window.portsTestTrace')
    passed = (trace['setAcks'] == 1 and trace['substituted'] >= 1 and
              mutations == [0x100a] and 'الحفظ الدائم لم يتم' in notice)
    print(json.dumps({'pass': passed, 'port': port, 'commands': commands,
                      'mutationCommands': mutations, 'notice': notice, **trace}, ensure_ascii=False))
    if not passed:
        raise AssertionError('The browser continued the transaction or reported an incorrect save outcome')


async def run(args):
    handler = partial(existing.QuietHandler, directory=args.dist.resolve())
    with tempfile.TemporaryDirectory() as state, ThreadingHTTPServer(('127.0.0.1', 0), handler) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        def start():
            return subprocess.Popen([str(args.betaflight.resolve())], cwd=state,
                                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        process = start()
        def restart():
            nonlocal process
            process.terminate()
            process.wait(10)
            process = start()
        try:
            async with async_playwright() as playwright:
                browser = await playwright.chromium.launch(executable_path=str(args.chromium.resolve()),
                                                           args=['--no-sandbox', '--disable-dev-shm-usage'])
                page = await browser.new_page(viewport={'width': 1440, 'height': 900}, locale='ar')
                bridge = existing.PortBridge(page, 5761)
                try:
                    await check_ports(page, bridge, f'http://127.0.0.1:{server.server_port}/', restart)
                finally:
                    await bridge.close()
                    await browser.close()
        finally:
            process.terminate()
            process.wait()
            server.shutdown()


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--dist', type=Path, required=True)
    parser.add_argument('--betaflight', type=Path, required=True)
    parser.add_argument('--chromium', type=Path, required=True)
    asyncio.run(run(parser.parse_args()))
