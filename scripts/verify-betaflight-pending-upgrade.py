"""Enter a real partial serial edit in the old document, replace the app on the same origin with the board still powered, save just the craft name, compare every cold port mask."""
import argparse, asyncio, importlib, json, subprocess, sys, tempfile, threading
from functools import partial
from http.server import ThreadingHTTPServer
from pathlib import Path
from playwright.async_api import async_playwright, expect

async def run(args):
    sys.path.insert(0,str(args.repo.resolve()/'scripts'))
    harness=importlib.import_module('verify-inav-web')
    shared=importlib.import_module('verify-betaflight-abandoned-ports')
    interlock=importlib.import_module('verify-betaflight-ports-interlock')
    upgrade=importlib.import_module('verify-inav-pending-upgrade')
    result={'initial':'f36f629','trial':'live BF upgrade from a pre-journal document','expected':args.expect}
    class NoCache(harness.QuietHandler):
        def end_headers(self):
            self.send_header('Cache-Control','no-store'); super().end_headers()
    with tempfile.TemporaryDirectory() as state:
        live=Path(state)/'site'
        live.symlink_to((args.new_dist if args.prequalified else args.old_dist).resolve(),target_is_directory=True)
        def start():
            return subprocess.Popen([str(args.betaflight.resolve())],cwd=state,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
        fw=start()
        try:
            with ThreadingHTTPServer(('127.0.0.1',0),partial(NoCache,directory=str(live))) as server:
                url=f'http://127.0.0.1:{server.server_port}/'
                threading.Thread(target=server.serve_forever,daemon=True).start()
                async with async_playwright() as pw:
                    browser=await pw.chromium.launch(executable_path=str(args.chromium.resolve()),args=['--no-sandbox','--disable-dev-shm-usage'])
                    context=await browser.new_context(viewport={'width':1440,'height':900},locale='ar')
                    async def connect(expected):
                        page,wire=await shared.connect(context,url,harness)
                        asset=Path(await page.locator('script[type=module][src]').get_attribute('src')).name
                        assert asset==upgrade.module_name(expected),(asset,expected)
                        return page,wire,asset
                    try:
                        masks=await shared.await_masks(fw,harness.crc8)
                        if args.prequalified:
                            def restart_baseline():
                                nonlocal fw
                                shared.stop_process(fw)
                                fw=start()
                            page,wire,_=await connect(args.new_dist)
                            result['earlierVerifiedVisit']=await harness.qualify_new_betaflight_board(page,wire,restart_baseline)
                            await wire.close();await page.close()
                            live.unlink()
                            live.symlink_to(args.old_dist.resolve(),target_is_directory=True)
                        page,wire,asset=await connect(args.old_dist)
                        result['oldEntry']=asset
                        await page.evaluate(interlock.ARM_AFTER_SERIAL_SET)
                        get=page.get_by_test_id
                        await get('main-rail-PORTS').click()
                        card=page.locator('[data-testid^="ports-card-toggle-"]').nth(1)
                        await card.wait_for(); pid=int((await card.get_attribute('data-testid')).split('-')[-1])
                        toggle=get(f'ports-{pid}-msp')
                        if not await toggle.is_visible(): await card.click()
                        await toggle.click(); mark=len(wire.commands)
                        await get('ports-save').click()
                        if await get('web-alert-button-1').is_visible(): await get('web-alert-button-1').click()
                        await expect(get('ports-save-outcome')).to_contain_text('الحفظ الدائم لم يتم',timeout=12000)
                        old_writes=[c for c in wire.commands[mark:] if c in shared.KNOWN_CHANGES]
                        assert old_writes==[shared.SERIAL_SET],old_writes
                        result.update(port=pid,baselineMask=masks[pid],preUpgradeWrites=old_writes,preUpgradeNotice=await get('ports-save-outcome').inner_text())
                        await wire.close(); await page.close()
                        live.unlink(); live.symlink_to(args.new_dist.resolve(),target_is_directory=True)
                        page,wire,asset=await connect(args.new_dist)
                        assert result['oldEntry']!=asset
                        result['newEntry']=asset
                        mark=len(wire.commands)
                        get=page.get_by_test_id
                        await get('main-rail-CONFIGURATIONS').click()
                        await get('configurations-beeper-unavailable').wait_for(state='attached')
                        field=get('configurations-craft-name')
                        if await field.is_editable():
                            await field.fill('Migration control')
                            save=get('configurations-save')
                            if await save.is_enabled():
                                await save.click(); await get('web-alert-button-1').click()
                                await page.wait_for_function("""() => document.querySelector('[data-testid="configurations-save-outcome"]')?.textContent || document.querySelector('[data-testid="web-alert-title"]')?.textContent === 'تعذّر بدء الحفظ'""",timeout=15000)
                        writes=[c for c in wire.commands[mark:] if c in shared.KNOWN_CHANGES]
                        result['newWrites']=writes
                        notice=get('configurations-save-outcome')
                        if await notice.count(): result['newNotice']=await notice.inner_text()
                        await wire.close(); await page.close()
                        shared.stop_process(fw); fw=start()
                        cold=await shared.await_masks(fw,harness.crc8)
                        result['coldMask']=cold[pid]
                        if cold==masks and not writes: result['observed']='protected'
                        elif cold[pid]==masks[pid]^1 and writes==[shared.SET_TEXT,shared.EEPROM,shared.REBOOT]: result['observed']='inherited'
                        else: result['observed']='other'
                        assert result['observed']==args.expect,result
                        if args.expect=='protected' and not args.prequalified:
                            # The original readback above is independent of this control. A write
                            # must recover using observed cold evidence, not an artificial journal.
                            def restart_verified():
                                nonlocal fw
                                shared.stop_process(fw)
                                fw=start()
                            page,wire,_=await connect(args.new_dist)
                            result['qualification']=await harness.qualify_new_betaflight_board(page,wire,restart_verified,check_hot_reconnect=True)
                            get=page.get_by_test_id
                            await get('main-rail-CONFIGURATIONS').click()
                            mark=len(wire.commands)
                            await shared.request_name_save(page,'Cold BF upgrade',True)
                            writes=[c for c in wire.commands[mark:] if c in shared.KNOWN_CHANGES]
                            assert writes==[shared.SET_TEXT,shared.EEPROM,shared.REBOOT],writes
                            result['cleanWriteCommands']=writes
                            await wire.close();await page.close()
                            restart_verified()
                            restored_masks=await shared.await_masks(fw,harness.crc8)
                            assert restored_masks==masks
                            page,wire,_=await connect(args.new_dist)
                            get=page.get_by_test_id
                            await get('main-rail-CONFIGURATIONS').click()
                            await expect(get('configurations-craft-name')).to_have_value('Cold BF upgrade')
                            result['cleanNameAfterRestart']='Cold BF upgrade'
                            await wire.close();await page.close()
                        result['status']='PASS' if args.expect=='protected' else 'DEFECT_REPRODUCED'
                    finally:
                        await context.close(); await browser.close(); server.shutdown()
        finally:
            shared.stop_process(fw)
            print(json.dumps(result,ensure_ascii=False),flush=True)
if __name__=='__main__':
    p=argparse.ArgumentParser(description=__doc__)
    for opt in ('repo','old-dist','new-dist','betaflight','chromium'):p.add_argument('--'+opt,type=Path,required=True)
    p.add_argument('--expect',choices=['inherited','protected'],required=True)
    p.add_argument('--prequalified',action='store_true')
    asyncio.run(run(p.parse_args()))
