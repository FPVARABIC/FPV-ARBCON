"""Observe journaling across a web upgrade on one local INAV SITL and Chromium profile.

For a historical build affected by the inherited-save defect, pass --expect inherited-save.
To use as the post-fix acceptance test, leave the default --expect protected.
The application under test is served exclusively on the loopback interface.
Only the project's Web Serial test bridge is substituted. The firmware UID,
configuration changes and EEPROM readback come from the local SITL executable.
"""
import argparse
import asyncio
from functools import partial
from http.server import ThreadingHTTPServer
from importlib import import_module
import json
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import threading
from html.parser import HTMLParser

from playwright.async_api import async_playwright, expect

MUTATING_COMMANDS = {11, 35, 39, 0x1002, 0x100A, 250}
NAME_FIELD = "inav-general-name"
NAME_SAVE = "inav-editor-configurations-bar-save"
NAME_MESSAGE = "inav-editor-configurations-message"
MODES_REVIEW = "inav-editor-modes-review"
MODES_SAVE = "inav-editor-modes-bar-save"


class ModuleScript(HTMLParser):
    def __init__(self):
        super().__init__()
        self.src = None

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag == "script" and attrs.get("type") == "module" and attrs.get("src"):
            self.src = attrs["src"]


def module_name(dist):
    parser = ModuleScript()
    parser.feed((dist / "index.html").read_text())
    if not parser.src:
        raise ValueError(f"No module script in {dist}/index.html")
    return Path(parser.src).name


def evidence(step, **fields):
    print(json.dumps(dict(step=step, **fields), ensure_ascii=False), flush=True)


def args_from_cli():
    p = argparse.ArgumentParser(description=__doc__)
    for name in ["repo", "old-dist", "new-dist", "chromium", "inav"]:
        p.add_argument("--" + name, required=True, type=Path)
    p.add_argument("--port", default=27465, type=int,
                   help="Unused local TCP base port for the private SITL process")
    p.add_argument("--expect", choices=["protected", "inherited-save"], default="protected")
    args = p.parse_args()
    for name in ["repo", "old_dist", "new_dist", "chromium", "inav"]:
        setattr(args, name, getattr(args, name).resolve(strict=True))
    if not (args.repo / "scripts/verify-inav-web.py").is_file():
        p.error("--repo must contain scripts/verify-inav-web.py")
    if not 1024 <= args.port <= 65525:
        p.error("--port must leave room for auxiliary SITL sockets")
    return args


async def replay(args):
    sys.path.insert(0, str(args.repo / "scripts"))
    harness = import_module("verify-inav-web")
    old_script, new_script = map(module_name, [args.old_dist, args.new_dist])
    if old_script == new_script:
        raise ValueError("Expected two distinct, hashed browser entry modules.")

    class NoCache(harness.QuietHandler):
        def end_headers(self):
            self.send_header("Cache-Control", "no-store")
            super().end_headers()

    def stop(process):
        if process.poll() is None:
            process.terminate()
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()

    with tempfile.TemporaryDirectory(prefix="inav-upgrade-") as temp:
        root = Path(temp)
        live = root / "published"
        live.symlink_to(args.old_dist, target_is_directory=True)
        with socket.socket() as check_port:
            check_port.bind(("127.0.0.1", args.port))

        def start():
            return subprocess.Popen(
                [str(args.inav), f"--tcpbaseport={args.port}", f"--path={root / 'sitl.eeprom'}"],
                cwd=root, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            )

        simulator = start()
        with ThreadingHTTPServer(("127.0.0.1", 0), partial(NoCache, directory=str(live))) as server:
            url = f"http://127.0.0.1:{server.server_port}"
            threading.Thread(target=server.serve_forever, daemon=True).start()
            try:
                await asyncio.sleep(1.5)
                if simulator.poll() is not None:
                    raise RuntimeError("SITL exited at startup.")
                async with async_playwright() as pw:
                    browser = await pw.chromium.launch(
                        executable_path=str(args.chromium), args=["--no-sandbox", "--disable-dev-shm-usage"],
                    )
                    context = await browser.new_context(viewport={"width": 1366, "height": 768}, locale="ar")
                    # Every document below is in this same context, using precisely the same URL.
                    async def connect(expected_module):
                        page = await context.new_page()
                        page.set_default_timeout(15000)
                        wire = harness.PortBridge(page, args.port)
                        for name, callback in [("openSerial", wire.open), ("closeSerial", wire.close),
                                               ("sendSerial", wire.send)]:
                            await page.expose_function(name, callback)
                        await page.add_init_script(harness.WEB_SERIAL)
                        await page.goto(url)
                        src = await page.locator("script[type=module][src]").get_attribute("src")
                        if not src or Path(src).name != expected_module:
                            raise AssertionError(f"Unexpected browser entry module {src}, expected {expected_module}")
                        await page.get_by_test_id("start-configure").click()
                        await page.get_by_test_id("family-setup").wait_for()
                        return page, wire

                    async def visit(page, tab, target):
                        await page.get_by_test_id("main-rail-" + tab).click()
                        await page.get_by_test_id(target).wait_for()

                    async def end_session(page, wire):
                        await wire.close()
                        await page.close()

                    page, wire = await connect(old_script)
                    evidence("initial web build", entry_module=old_script)
                    await visit(page, "CONFIGURATIONS", NAME_FIELD)
                    name = page.get_by_test_id(NAME_FIELD)
                    original_name = await name.input_value()
                    attempted_name = "ReviewPending" if original_name != "ReviewPending" else "ReviewPending2"
                    await name.click()
                    await name.press("ControlOrMeta+a")
                    await name.press_sequentially(attempted_name, delay=25)
                    wire.drop_ack = 11
                    before = len(wire.commands)
                    await page.get_by_test_id(NAME_SAVE).click()
                    await expect(page.get_by_test_id(NAME_MESSAGE)).to_contain_text("انقطع تأكيد التعديل")
                    writes = [n for n in wire.commands[before:] if n in MUTATING_COMMANDS]
                    if writes != [11] or wire.dropped != [11]:
                        raise AssertionError(f"Failed to establish ambiguous RAM-only write: {writes}, {wire.dropped}")
                    evidence("before upgrade, dropped name acknowledgement", writes=writes, original=original_name)
                    await end_session(page, wire)

                    live.unlink()
                    live.symlink_to(args.new_dist, target_is_directory=True)
                    page, wire = await connect(new_script)
                    evidence("upgraded web build, same origin and browser profile", entry_module=new_script)
                    await page.get_by_test_id("main-rail-MODES").click()
                    add = page.get_by_test_id("inav-mode-add")
                    review = page.get_by_test_id(MODES_REVIEW)
                    await add.or_(review).first.wait_for(state="visible")
                    if await review.is_visible() or not await add.is_enabled():
                        writes = [n for n in wire.commands if n in MUTATING_COMMANDS]
                        if writes:
                            raise AssertionError(f"Blocked editor sent writes: {writes}")
                        evidence("modes blocked at entry", writes=writes)
                    else:
                        await add.click()
                        await page.get_by_test_id("inav-mode-add-option-1").click()
                        await page.get_by_test_id(MODES_SAVE).click()
                        message = page.get_by_test_id("inav-editor-modes-message")
                        await message.wait_for()
                        await expect(message).not_to_have_text("")
                        writes = [n for n in wire.commands if n in MUTATING_COMMANDS]
                        if writes not in ([], [35, 250]):
                            raise AssertionError(f"Unexpected modes transaction: {writes}")
                        evidence("ordinary modes-only save", writes=writes, message=await message.inner_text())
                    await end_session(page, wire)

                    stop(simulator)
                    simulator = start()
                    await asyncio.sleep(1.5)
                    page, wire = await connect(new_script)
                    await visit(page, "CONFIGURATIONS", NAME_FIELD)
                    persisted_name = await page.get_by_test_id(NAME_FIELD).input_value()
                    await end_session(page, wire)
                    if persisted_name == original_name and writes == []:
                        observed = "protected"
                    elif persisted_name == attempted_name and writes == [35, 250]:
                        observed = "inherited-save"
                    else:
                        raise AssertionError(f"Unclassified outcome: {persisted_name!r}, {writes}")
                    evidence("same EEPROM after cold restart", persisted_name=persisted_name,
                             original_name=original_name, expected=args.expect, observed=observed)
                    if observed != args.expect:
                        raise AssertionError(f"Expected {args.expect}; observed {observed}")
                    if args.expect == "protected":
                        # A guard that prevents all future writes would otherwise pass.
                        # Prove one normal save after observing a physical firmware restart
                        # on the same UID, origin, browser profile and EEPROM file.
                        def cold_restart():
                            nonlocal simulator
                            stop(simulator)
                            simulator = start()

                        page, wire = await connect(new_script)
                        await harness.qualify_new_inav_board(page, wire, cold_restart)
                        mark = len(wire.commands)
                        await page.get_by_test_id(NAME_FIELD).fill("Cold control")
                        await page.get_by_test_id(NAME_SAVE).click()
                        await expect(page.get_by_test_id(NAME_MESSAGE)).to_contain_text("حُفظت القيم")
                        writes = [c for c in wire.commands[mark:] if c in MUTATING_COMMANDS]
                        if writes != [11, 250]:
                            raise AssertionError(f"Unexpected qualified name transaction: {writes}")
                        await end_session(page, wire)
                        cold_restart()
                        page, wire = await connect(new_script)
                        await visit(page, "CONFIGURATIONS", NAME_FIELD)
                        await expect(page.get_by_test_id(NAME_FIELD)).to_have_value("Cold control")
                        evidence("qualified clean save and cold readback", writes=writes,
                                 persisted_name="Cold control", status="PASS")
                        await end_session(page, wire)
                    await browser.close()
            finally:
                stop(simulator)
                server.shutdown()


if __name__ == "__main__":
    asyncio.run(replay(args_from_cli()))
