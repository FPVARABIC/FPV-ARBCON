"""Cross-editor comparison in Chromium: an unacknowledged name SET followed by battery save."""
import argparse, asyncio, importlib, json, subprocess, sys, tempfile, threading
from functools import partial
from http.server import ThreadingHTTPServer
from pathlib import Path
from playwright.async_api import async_playwright, expect

async def run(args):
    sys.path.insert(0, str(args.repo.resolve() / 'scripts'))
    harness = importlib.import_module('verify-inav-web')
    shared = importlib.import_module('verify-betaflight-abandoned-ports')
    mutators = {33, 250, 68, 12295}
    evidence = {'expected': args.expect, 'firmware':'Betaflight 2025.12.2', 'case':'unacknowledged name followed by battery save'}
    with tempfile.TemporaryDirectory() as state, ThreadingHTTPServer(('127.0.0.1',0), partial(harness.QuietHandler, directory=str(args.dist.resolve()))) as server:
        url = f'http://127.0.0.1:{server.server_port}/'
        def start():
            return subprocess.Popen([str(args.betaflight.resolve())],cwd=state,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
        simulator=start()
        threading.Thread(target=server.serve_forever,daemon=True).start()
        try:
            async with async_playwright() as pw:
                browser=await pw.chromium.launch(executable_path=str(args.chromium.resolve()),args=['--no-sandbox','--disable-dev-shm-usage'])
                ctx=await browser.new_context(viewport={'width':1440,'height':900},locale='ar')
                page,wire=await shared.connect(ctx,url,harness)
                if args.expect=='protected':
                    def cold_restart():
                        nonlocal simulator
                        shared.stop_process(simulator)
                        simulator=start()
                    evidence['qualification']=await harness.qualify_new_betaflight_board(page,wire,cold_restart)
                get=page.get_by_test_id
                await get('main-rail-CONFIGURATIONS').click()
                name=get('configurations-craft-name')
                await get('configurations-beeper-unavailable').wait_for(state='attached')
                original=await name.input_value()
                attempted='Pending name'
                assert original!=attempted
                await name.fill(attempted)
                mark=len(wire.commands)
                wire.drop_ack=12295
                await get('configurations-save').click()
                await get('web-alert-button-1').click()
                await expect(get('configurations-save-outcome')).not_to_be_empty(timeout=20000)
                first=[c for c in wire.commands[mark:] if c in mutators]
                evidence.update(original=original,attempted=attempted,firstWrites=first,dropped=wire.dropped.copy(),firstNotice=await get('configurations-save-outcome').inner_text())
                assert first==[12295] and wire.dropped==[12295],evidence
                await wire.close()
                await page.close()
                page,wire=await shared.connect(ctx,url,harness)
                get=page.get_by_test_id
                await get('main-rail-POWER').click()
                await get('power-capacity-plus').wait_for()
                initial_capacity=await get('power-capacity').inner_text()
                await get('power-capacity-plus').click()
                mark=len(wire.commands)
                await get('power-save-bar-save').click()
                if args.expect=='protected':
                    await expect(get('web-alert-title')).to_have_text('تعذّر بدء الحفظ')
                    evidence['blockMessage']=await get('web-alert-message').inner_text()
                else:
                    await page.get_by_text('حُفظت إعدادات الطاقة وتطابقت القراءة الراجعة.',exact=True).wait_for()
                writes=[c for c in wire.commands[mark:] if c in mutators]
                evidence.update(batteryBefore=initial_capacity,otherWrites=writes)
                assert writes==([] if args.expect=='protected' else [33,250]),evidence
                await wire.close()
                await page.close()
                shared.stop_process(simulator)
                simulator=start()
                await shared.await_masks(simulator,harness.crc8)
                page,wire=await shared.connect(ctx,url,harness)
                get=page.get_by_test_id
                await get('main-rail-CONFIGURATIONS').click()
                await get('configurations-beeper-unavailable').wait_for(state='attached')
                cold=await get('configurations-craft-name').input_value()
                evidence['coldReadName']=cold
                assert cold==(original if args.expect=='protected' else attempted),evidence
                if args.expect=='protected':
                    await get('main-rail-SETUP').click()
                    evidence['coldReadReconnectionQualification']=await harness.qualify_new_betaflight_board(page,wire,cold_restart)
                    await get('main-rail-POWER').click()
                    await get('power-capacity-plus').click()
                    mark=len(wire.commands)
                    await get('power-save-bar-save').click()
                    await page.get_by_text('حُفظت إعدادات الطاقة وتطابقت القراءة الراجعة.',exact=True).wait_for()
                    writes=[c for c in wire.commands[mark:] if c in mutators]
                    evidence['cleanRestartBatteryWrites']=writes
                    assert writes==[33,250],evidence
                evidence['status']='PASS'
                await wire.close()
                await browser.close()
        finally:
            print(json.dumps(evidence,ensure_ascii=False),flush=True)
            shared.stop_process(simulator)
            server.shutdown()
if __name__=='__main__':
    ap=argparse.ArgumentParser(description=__doc__)
    for name in ('repo','dist','betaflight','chromium'):
        ap.add_argument('--'+name,type=Path,required=True)
    ap.add_argument('--expect',choices=['inherited','protected'],required=True)
    asyncio.run(run(ap.parse_args()))
