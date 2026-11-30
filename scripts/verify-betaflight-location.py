"""Verify GPS read cancellation and dirty browser Back against GPS-enabled Betaflight SITL.

Use the project's pinned Betaflight 2025.12.2 SITL, built with EXTRA_FLAGS=-DUSE_GPS.
The bridge defers one real request. All replies and the editable GPS capability
come from firmware. No synthetic GPS configuration or telemetry is supplied.
"""
import argparse
import asyncio
import importlib
import json
import socket
import subprocess
import tempfile
import threading
from functools import partial
from http.server import ThreadingHTTPServer
from pathlib import Path

from playwright.async_api import async_playwright, expect

web = importlib.import_module("verify-inav-web")
GPS_CONFIG, SERIAL_CONFIG, RAW_GPS, COMP_GPS = 132, 0x1009, 106, 107
# MspSessionCoordinator registers battery (3s) and controller status (8s)
# for the identified Betaflight session, independently of the visible GPS tab.
SESSION_BATTERY_STATE, SESSION_FC_STATUS = 130, 150


def assert_map_reads(commands):
    assert {COMP_GPS, GPS_CONFIG, SERIAL_CONFIG}.isdisjoint(commands), commands
    assert commands.count(RAW_GPS) >= 3, commands
    assert set(commands) <= {RAW_GPS, SESSION_BATTERY_STATE, SESSION_FC_STATUS}, commands


async def check(page, url, restart):
    by_id = page.get_by_test_id
    wire = web.PortBridge(page, 5761)
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    for name, callback in (("openSerial", wire.open), ("sendSerial", wire.send),
                           ("closeSerial", wire.close)):
        await page.expose_function(name, callback)
    await page.add_init_script(web.WEB_SERIAL)
    result = {"page_errors": errors}
    try:
        await page.goto(url)
        await by_id("start-configure").click()
        await by_id("main-rail-GPS").wait_for()
        result["initialQualification"] = await web.qualify_new_betaflight_board(page, wire, restart)
        wire.hold_next(36)  # First configuration load starts by reading feature flags.
        await by_id("main-rail-GPS").click()
        await asyncio.wait_for(wire.held.wait(), 5)
        await by_id("location-section-map").click()
        await by_id("location-map").wait_for()
        await expect(by_id("location-section-map")).to_have_attribute("aria-selected", "true")
        mark = len(wire.commands)
        wire.release.set()
        # Observe recurring live position requests after the hold; a disconnection or
        # suppressed queue must never be mistaken for successful cancellation.
        for _ in range(240):
            if wire.commands[mark:].count(RAW_GPS) >= 3:
                break
            await asyncio.sleep(.025)
        seen = wire.commands[mark:]
        result["reads_after_map_opened"] = seen
        assert_map_reads(seen)
        mark = len(wire.commands)
        await by_id("location-section-back").click()
        toggle = by_id("gps-enable")
        await toggle.wait_for()
        result["resumed_configuration_reads"] = wire.commands[mark:].copy()
        assert GPS_CONFIG in wire.commands[mark:] and SERIAL_CONFIG in wire.commands[mark:]
        initial = await toggle.get_attribute("aria-checked")
        await toggle.click()
        draft = await toggle.get_attribute("aria-checked")
        assert initial != draft
        await by_id("gps-sticky-actions").wait_for()
        mark = len(wire.commands)
        await by_id("location-section-map").click()
        await by_id("location-map").wait_for()
        await page.evaluate("history.back()")
        await toggle.wait_for()
        await by_id("gps-sticky-actions").wait_for()
        await expect(toggle).to_have_attribute("aria-checked", draft)
        assert not await by_id("location-section-back").count()
        dialog = page.get_by_role("alertdialog")
        await by_id("main-rail-PORTS").click()
        await dialog.wait_for()
        await dialog.get_by_text("العودة للحفظ", exact=True).click()
        await expect(toggle).to_have_attribute("aria-checked", draft)
        await page.evaluate("history.back()")
        await dialog.wait_for()
        await expect(by_id("web-alert-title")).to_have_text("تغييرات غير محفوظة")
        await dialog.get_by_text("العودة للحفظ", exact=True).click()
        await expect(toggle).to_have_attribute("aria-checked", draft)
        await by_id("gps-sticky-actions").wait_for()
        await page.evaluate("history.back()")
        await dialog.wait_for()
        await by_id("web-alert-button-1").click()
        await by_id("start-configure").wait_for()
        result["draft"] = {"initial": initial, "edited": draft, "kept_on_internal_back": True,
                           "cancel_kept_draft": True, "explicit_discard_left_workspace": True}
        reads = wire.commands[mark:]
        result["navigation_requests_after_edit"] = reads
        # The current tab's telemetry can be in flight as the operator switches.
        # The final route transition can re-identify the connection.
        assert set(reads) <= {1, 2, 3, 4, 36, 101, 106, 107, 108, 120, SESSION_BATTERY_STATE, 132, 150, 164, 4105}, reads
        await by_id("start-configure").click()
        await by_id("main-rail-GPS").click()
        await expect(toggle).to_have_attribute("aria-checked", initial)
        await expect(by_id("gps-sticky-actions")).to_be_hidden()
        result["explicit_discard_reopened_original_value"] = initial
        assert not errors, errors
        result["status"] = "PASS"
    finally:
        wire.release.set()
        await wire.close()
        print(json.dumps(result, ensure_ascii=False), flush=True)


async def run(args):
    with socket.socket() as sock:
        if sock.connect_ex(("127.0.0.1", 5761)) == 0:
            raise RuntimeError("Betaflight SITL port 5761 is in use")
    server = ThreadingHTTPServer(("127.0.0.1", 0), partial(web.QuietHandler, directory=str(args.dist.resolve())))
    with tempfile.TemporaryDirectory() as state, server:
        def start():
            return subprocess.Popen([str(args.betaflight.resolve())], cwd=state,
                                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        process = start()
        def restart():
            nonlocal process
            process.terminate()
            process.wait(10)
            process = start()
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            async with async_playwright() as pw:
                browser = await pw.chromium.launch(executable_path=str(args.chromium.resolve()),
                                                   args=["--no-sandbox", "--disable-dev-shm-usage"])
                try:
                    page = await browser.new_page(viewport={"width": 1440, "height": 900}, locale="ar")
                    await check(page, f"http://127.0.0.1:{server.server_port}/", restart)
                finally:
                    await browser.close()
        finally:
            process.terminate()
            process.wait(10)
            server.shutdown()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for option in ("dist", "betaflight", "chromium"):
        parser.add_argument("--" + option, type=Path, required=True)
    asyncio.run(run(parser.parse_args()))
