"""Verify unrelated saves cannot persist an interrupted port edit on 2025.12.2 SITL.

Only reported arming is substituted after the first real serial SET. Each case
restarts the simulator with its original EEPROM file and reads all port masks.
"""
import argparse
import asyncio
import importlib
import json
from functools import partial
from http.server import ThreadingHTTPServer
from pathlib import Path
import socket
import struct
import subprocess
import tempfile
import threading

from playwright.async_api import async_playwright, expect

PORT = 5761
SERIAL_READ, SERIAL_SET, FEATURE_SET = 0x1009, 0x100A, 37
SET_TEXT, EEPROM, REBOOT = 0x3007, 250, 68
KNOWN_CHANGES = {SERIAL_SET, FEATURE_SET, SET_TEXT, 185, EEPROM, REBOOT}


async def read_masks_once(crc8):
    reader, writer = await asyncio.open_connection("127.0.0.1", PORT)
    try:
        body = struct.pack("<BHH", 0, SERIAL_READ, 0)
        writer.write(b"$X<" + body + bytes([crc8(body)]))
        await writer.drain()
        header = await asyncio.wait_for(reader.readexactly(8), 1.5)
        assert header[:3] == b"$X>" and int.from_bytes(header[4:6], "little") == SERIAL_READ
        length = int.from_bytes(header[6:8], "little")
        payload = await asyncio.wait_for(reader.readexactly(length + 1), 2)
        assert crc8(header[3:] + payload[:-1]) == payload[-1]
        count = payload[0]
        assert count and (length - 1) % count == 0
        width = (length - 1) // count
        assert width >= 9
        masks = {}
        for index in range(count):
            base = 1 + index * width
            port_id = payload[base]
            assert port_id not in masks
            masks[port_id] = int.from_bytes(payload[base + 1:base + 5], "little")
        return masks
    finally:
        writer.close()
        await writer.wait_closed()


async def await_masks(process, crc8):
    await asyncio.sleep(0.7)
    for _ in range(20):
        if process.poll() is not None:
            raise RuntimeError(f"Simulator exited during startup ({process.returncode})")
        try:
            return await read_masks_once(crc8)
        except (ConnectionError, asyncio.TimeoutError, asyncio.IncompleteReadError):
            await asyncio.sleep(0.2)
    raise RuntimeError("Simulator did not return its serial port table")


def stop_process(process):
    if process.poll() is None:
        process.terminate()
    process.wait(timeout=10)


async def connect(context, url, helper):
    page = await context.new_page()
    page.set_default_timeout(10000)
    bridge = helper.PortBridge(page, PORT)
    for name, callback in (("openSerial", bridge.open), ("closeSerial", bridge.close),
                           ("sendSerial", bridge.send)):
        await page.expose_function(name, callback)
    await page.add_init_script(helper.WEB_SERIAL)
    await page.goto(url)
    await page.get_by_test_id("start-configure").click()
    await page.get_by_test_id("main-rail-PORTS").wait_for()
    return page, bridge


async def request_name_save(page, name, expect_success):
    get = page.get_by_test_id
    await get("configurations-beeper-unavailable").wait_for(state="attached")
    await get("configurations-craft-name").fill(name)
    await get("configurations-save").click()
    await get("web-alert-button-1").click()
    if not expect_success:
        await expect(get("web-alert-title")).to_have_text("تعذّر بدء الحفظ")
        await expect(get("web-alert-message")).to_contain_text("المنافذ")
        text = await get("web-alert-message").inner_text()
        await get("web-alert-button-0").click()
        return text
    result = get("configurations-save-outcome")
    await expect(result).not_to_be_empty(timeout=12000)
    text = await result.inner_text()
    success_text = "تم الحفظ في الذاكرة الدائمة والتحقق"
    assert (success_text in text) == expect_success, text
    return text


async def run_case(args, helper, interlock, browser, mode):
    report = {"case": mode}
    handler = partial(helper.QuietHandler, directory=str(args.dist.resolve()))
    with tempfile.TemporaryDirectory() as state, ThreadingHTTPServer(("127.0.0.1", 0), handler) as server:
        url = f"http://127.0.0.1:{server.server_port}/"
        threading.Thread(target=server.serve_forever, daemon=True).start()

        def start():
            return subprocess.Popen([str(args.betaflight.resolve())], cwd=state,
                                    stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                    stderr=subprocess.DEVNULL)
        process = start()
        def restart():
            nonlocal process
            stop_process(process)
            process = start()
        context = await browser.new_context(viewport={"width": 1440, "height": 900}, locale="ar")
        try:
            baseline = await await_masks(process, helper.crc8)
            page, bridge = await connect(context, url, helper)
            try:
                report["initialQualification"] = await helper.qualify_new_betaflight_board(page, bridge, restart)
                flag = "trace.setAcks > 0"
                assert interlock.ARM_AFTER_SERIAL_SET.count(flag) == 1
                await page.evaluate(interlock.ARM_AFTER_SERIAL_SET.replace(flag, f"({flag} && !window.releaseGuard)"))
                get = page.get_by_test_id
                await get("main-rail-PORTS").click()
                card = page.locator('[data-testid^="ports-card-toggle-"]').nth(1)
                await card.wait_for()
                target = int((await card.get_attribute("data-testid")).split("-")[-1])
                toggle = get(f"ports-{target}-msp")
                if not await toggle.is_visible():
                    await card.click()
                await toggle.click()
                mark = len(bridge.commands)
                await get("ports-save").click()
                if await get("web-alert-button-1").is_visible():
                    await get("web-alert-button-1").click()
                await expect(get("ports-save-outcome")).to_contain_text("الحفظ الدائم لم يتم", timeout=12000)
                first = [c for c in bridge.commands[mark:] if c in KNOWN_CHANGES]
                assert first == [SERIAL_SET], first
                report.update(port_id=target, baseline_mask=baseline[target], first_editor_commands=first)
                await page.evaluate("window.releaseGuard = true")
                if mode == "reload_and_save":
                    await bridge.close()
                    await page.close()
                    page, bridge = await connect(context, url, helper)
                    get = page.get_by_test_id
                mark = len(bridge.commands)
                if mode != "no_other_save":
                    await get("main-rail-CONFIGURATIONS").click()
                    if mode == "unrelated_save":
                        await get("web-alert-host").wait_for(state="attached")
                        choice = get("web-alert-button-1")
                        report["leave_choice"] = await choice.text_content()
                        assert "دون حفظ" in report["leave_choice"]
                        await choice.click()
                    report["other_editor_message"] = await request_name_save(page, "PORT REVIEW QA", False)
                second = [c for c in bridge.commands[mark:] if c in KNOWN_CHANGES]
                report["other_editor_commands"] = second
                assert second == [], second
                if mode == "reload_and_save":
                    # The raw console can persist RAM as well. A fresh document with no
                    # local editor draft must refuse CLI ownership before entering raw mode.
                    await bridge.close()
                    await page.close()
                    page, bridge = await connect(context, url, helper)
                    get = page.get_by_test_id
                    mark = len(bridge.commands)
                    await get("main-rail-CLI").click()
                    await expect(get("web-alert-title")).to_have_text("تعذّر بدء الحفظ")
                    await expect(get("web-alert-message")).to_contain_text("المنافذ")
                    commands = bridge.commands[mark:]
                    assert -1 not in commands and KNOWN_CHANGES.isdisjoint(commands), commands
                    report["attempted_raw_cli"] = commands
            finally:
                await bridge.close()
                await page.close()
            stop_process(process)
            process = start()
            post = await await_masks(process, helper.crc8)
            report["cold_mask"] = post[target]
            assert post == baseline, (baseline, post)
            if mode == "unrelated_save":
                # Same browser profile, board identity and real EEPROM. The old RAM condition
                # must not block a supported name change after the controller has cold-started.
                page, bridge = await connect(context, url, helper)
                try:
                    report["recoveryQualification"] = await helper.qualify_new_betaflight_board(page, bridge, restart, section="PORTS")
                    await page.get_by_test_id("main-rail-CONFIGURATIONS").click()
                    mark = len(bridge.commands)
                    report["recovered_name_message"] = await request_name_save(page, "Cold control", True)
                    writes = [c for c in bridge.commands[mark:] if c in KNOWN_CHANGES]
                    assert writes == [SET_TEXT, EEPROM, REBOOT], writes
                    report["recovered_name_commands"] = writes
                finally:
                    await bridge.close()
                    await page.close()
                stop_process(process)
                process = start()
                assert await await_masks(process, helper.crc8) == baseline
                page, bridge = await connect(context, url, helper)
                try:
                    await page.get_by_test_id("main-rail-CONFIGURATIONS").click()
                    await expect(page.get_by_test_id("configurations-craft-name")).to_have_value("Cold control")
                    report["recovered_name_persisted"] = True
                finally:
                    await bridge.close()
                    await page.close()
            report["status"] = "PASS"
            return report
        finally:
            await context.close()
            stop_process(process)
            server.shutdown()


async def main(args):
    helper = importlib.import_module("verify-inav-web")
    interlock = importlib.import_module("verify-betaflight-ports-interlock")
    with socket.socket() as sock:
        if sock.connect_ex(("127.0.0.1", PORT)) == 0:
            raise RuntimeError(f"Betaflight SITL port {PORT} is in use")
    async with async_playwright() as pw:
        browser = await pw.chromium.launch(executable_path=str(args.chromium.resolve()),
                                           args=["--no-sandbox", "--disable-dev-shm-usage"])
        try:
            for mode in ("no_other_save", "unrelated_save", "reload_and_save"):
                result = await run_case(args, helper, interlock, browser, mode)
                print(json.dumps(result, ensure_ascii=False), flush=True)
        finally:
            await browser.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for option in ("dist", "betaflight", "chromium"):
        parser.add_argument("--" + option, type=Path, required=True)
    asyncio.run(main(parser.parse_args()))
