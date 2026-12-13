"""Real-browser pass for M2, driven by hand through the actual UI.

Two separate browser contexts = two separate devices (separate IndexedDB, separate
cookies). Device 1 links as the first device through the link screen, creates a customer
in the UI, and device 2 logs in as an additional device, pulls, and must see that
customer. Screenshots are saved to /downloads/m2-shots/.
"""
import json
import subprocess
import sys
import time
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path("/downloads/build")
SHOTS = Path("/downloads/m2-shots")
SHOTS.mkdir(parents=True, exist_ok=True)
PORT = 8791
BASE = f"http://127.0.0.1:{PORT}"
SETUP_KEY = "browser-pass-setup-key-1234"
TOKEN_SECRET = "browser-pass-token-secret-1234"

notes = []


def log(line):
    print(line, flush=True)
    notes.append(line)


def start_server():
    db = "/tmp/browser-pass.sqlite"
    Path(db).unlink(missing_ok=True)
    proc = subprocess.Popen(
        [sys.executable and "node", str(ROOT / "backend/dev-server.mjs"), "--port", str(PORT), "--db", db,
         "--reset", "--iterations", "10000", "--setup-key", SETUP_KEY, "--token-secret", TOKEN_SECRET,
         "--origin", BASE, "--quiet"],
        cwd=str(ROOT), stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
    )
    for _ in range(100):
        try:
            import urllib.request
            with urllib.request.urlopen(f"{BASE}/health", timeout=1) as response:
                if response.status == 200:
                    return proc
        except Exception:
            time.sleep(0.2)
    raise RuntimeError("dev server did not start")


def field_input(scope, label):
    return scope.locator(f".field:has(.field__label:text-is('{label}')) input").first


def shot(page, name):
    path = SHOTS / f"{name}.png"
    page.screenshot(path=str(path), full_page=False)
    log(f"screenshot {path}")


def main():
    server = start_server()
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(executable_path="/usr/bin/google-chrome", args=["--no-sandbox"])

            # ---------------- device 1: phone ----------------
            ctx1 = browser.new_context(viewport={"width": 390, "height": 844}, locale="ar-EG")
            page1 = ctx1.new_page()
            errors1 = []
            page1.on("pageerror", lambda error: errors1.append(str(error)))
            page1.on("console", lambda message: errors1.append(f"console:{message.type}:{message.text}") if message.type == "error" else None)
            page1.goto(BASE + "/", wait_until="networkidle")
            page1.wait_for_selector(".launcher", timeout=15000)
            log("device 1: launcher rendered")
            shot(page1, "01-device1-launcher")

            # the real user path: the launcher gear, then «المزامنة»
            page1.click(".launcher-gear")
            page1.wait_for_selector(".sheet", timeout=5000)
            shot(page1, "02-device1-gear-sheet")
            page1.locator(".sheet .list-row", has_text="المزامنة").first.click()
            page1.wait_for_selector("text=هذا الجهاز يعمل محلياً", timeout=8000)
            log("device 1: sync screen reached from the gear")
            shot(page1, "03-device1-sync-local")

            page1.locator(".input").first.fill(BASE)
            page1.locator("button", has_text="حفظ العنوان").first.click()
            page1.wait_for_timeout(400)
            page1.locator("button", has_text="فحص الاتصال").first.click()
            page1.wait_for_selector("text=الخادم يعمل", timeout=8000)
            log("device 1: health check through the UI says the server works")

            page1.locator("button.list-row", has_text="ربط هذا الجهاز كأول جهاز").first.click()
            overlay = page1.locator(".sync-overlay")
            overlay.wait_for(timeout=8000)
            inputs = overlay.locator("input")
            count = inputs.count()
            log(f"device 1: setup overlay has {count} inputs")
            # 0 = server address, then setup key, username, display name, pin, pin confirm, label
            inputs.nth(1).fill(SETUP_KEY)
            inputs.nth(2).fill("ali")
            inputs.nth(3).fill("علي سعيد")
            inputs.nth(4).fill("123456")
            inputs.nth(5).fill("123456")
            inputs.nth(6).fill("موبايل علي")
            shot(page1, "04-device1-setup-filled")
            overlay.locator("button", has_text="ابدأ الربط").first.click()

            # seeding: backup download + upload + verify
            page1.wait_for_selector("text=تم ربط الجهاز ورفع البيانات والتحقق منها", timeout=120000)
            log("device 1: seed finished with the verification toast")
            page1.wait_for_timeout(1200)
            shot(page1, "05-device1-linked")

            pill = page1.locator("#status-pill").first.inner_text()
            log(f"device 1: status pill reads «{pill}»")

            # create a customer by hand
            page1.goto(BASE + "/#/feed/customers", wait_until="networkidle")
            page1.wait_for_timeout(900)
            shot(page1, "06-device1-customers-empty")
            page1.locator("button", has_text="عميل جديد").first.click()
            page1.wait_for_selector(".sheet", timeout=5000)
            sheet = page1.locator(".sheet")
            field_input(sheet, "الاسم").fill("مزرعة البركة")
            field_input(sheet, "الهاتف").fill("01001234567")
            shot(page1, "07-device1-new-customer")
            sheet.locator(".sheet__footer button", has_text="حفظ").first.click()
            page1.wait_for_timeout(600)
            page1.wait_for_selector("text=مزرعة البركة", timeout=8000)
            log("device 1: customer «مزرعة البركة» created through the form")
            page1.wait_for_timeout(4500)  # the 3 second push debounce
            shot(page1, "08-device1-customer-saved")
            log(f"device 1: pill after the first save reads «{page1.locator('#status-pill').first.inner_text()}»")
            token = page1.evaluate("""() => new Promise((resolve) => {
              const request = indexedDB.open('ptApp');
              request.onsuccess = () => {
                const db = request.result;
                const tx = db.transaction('meta', 'readonly');
                const get = tx.objectStore('meta').get('syncSession');
                get.onsuccess = () => resolve((get.result && get.result.value && get.result.value.token) || '');
              };
            })""")
            import urllib.request
            req = urllib.request.Request(f"{BASE}/admin/export", headers={"authorization": f"Bearer {token}"})
            with urllib.request.urlopen(req, timeout=10) as response:
                export = json.load(response)
            parties = [row for row in export["records"] if row["store"] == "parties"]
            log(f"server export: {len(parties)} party rows, counts={export['counts'].get('parties')}")
            outbox = page1.evaluate("""() => new Promise((resolve) => {
              const request = indexedDB.open('ptApp');
              request.onsuccess = () => {
                const db = request.result;
                const tx = db.transaction('outbox', 'readonly');
                const get = tx.objectStore('outbox').getAll();
                get.onsuccess = () => resolve((get.result || []).map((row) => ({ store: row.store, rejected: !!row.rejected, reason: row.reason || null })));
              };
            })""")
            log(f"device 1 outbox rows: {outbox}")
            batch = subprocess.run(["node", "-e", "const {DatabaseSync}=require('node:sqlite');const d=new DatabaseSync('/tmp/browser-pass.sqlite');console.log(JSON.stringify(d.prepare('SELECT id, result FROM push_batches').all()))"], capture_output=True, text=True)
            log(f"push batches on the server: {batch.stdout.strip()[:400]} {batch.stderr.strip()[:200]}")

            # ---------------- device 2: laptop ----------------
            ctx2 = browser.new_context(viewport={"width": 1280, "height": 900}, locale="ar-EG")
            page2 = ctx2.new_page()
            errors2 = []
            page2.on("pageerror", lambda error: errors2.append(str(error)))
            page2.goto(BASE + "/#/consolidated/sync", wait_until="networkidle")
            page2.wait_for_timeout(1200)
            shot(page2, "09-device2-sync-local")
            page2.locator(".input").first.fill(BASE)
            page2.locator("button", has_text="حفظ العنوان").first.click()
            page2.wait_for_timeout(300)
            page2.locator("button.list-row", has_text="دخول جهاز إضافي").first.click()
            overlay2 = page2.locator(".sync-overlay")
            overlay2.wait_for()
            inputs2 = overlay2.locator("input")
            log(f"device 2: login overlay has {inputs2.count()} inputs")
            inputs2.nth(0).fill("ali")
            inputs2.nth(1).fill("123456")
            inputs2.nth(2).fill("لابتوب البيت")
            shot(page2, "10-device2-login")
            overlay2.locator("button", has_text="دخول").first.click()

            # initial pull overlay, then the app
            page2.wait_for_selector(".sync-overlay", state="detached", timeout=120000)
            log("device 2: initial pull finished")
            page2.wait_for_timeout(800)
            shot(page2, "11-device2-after-pull")

            counts2 = page2.evaluate("""() => new Promise((resolve) => {
              const request = indexedDB.open('ptApp');
              request.onsuccess = () => {
                const db = request.result;
                const tx = db.transaction(['parties', 'meta'], 'readonly');
                const out = {};
                const get = tx.objectStore('parties').getAll();
                get.onsuccess = () => {
                  out.parties = (get.result || []).map((row) => row.name);
                  const cursor = tx.objectStore('meta').get('syncCursor');
                  cursor.onsuccess = () => { out.cursor = cursor.result && cursor.result.value; resolve(out); };
                };
              };
            })""")
            log(f"device 2 database: {counts2}")
            page2.goto(BASE + "/#/feed/customers", wait_until="networkidle")
            page2.wait_for_timeout(1200)
            shot(page2, "12-device2-customers")
            found = page2.locator("text=مزرعة البركة").count()
            log(f"device 2: customer rows mentioning «مزرعة البركة» = {found}")
            if not found:
                log("FAIL: the customer created on device 1 is not visible on device 2")

            # devices screen on device 1
            page1.goto(BASE + "/#/consolidated/devices", wait_until="networkidle")
            page1.wait_for_timeout(1200)
            shot(page1, "13-device1-devices")
            log(f"device 1 devices screen: {page1.locator('.list-row').count()} rows")

            # conflicts + rejected screens
            page1.goto(BASE + "/#/consolidated/conflicts", wait_until="networkidle")
            page1.wait_for_timeout(1000)
            shot(page1, "14-device1-conflicts")
            page1.goto(BASE + "/#/consolidated/conflicts/rejected", wait_until="networkidle")
            page1.wait_for_timeout(800)
            shot(page1, "15-device1-rejected")

            # offline edit then reconnect on device 2
            ctx2.set_offline(True)
            page2.goto(BASE + "/#/feed/customers", wait_until="domcontentloaded")
            page2.wait_for_timeout(800)
            page2.locator("button", has_text="عميل جديد").first.click()
            page2.wait_for_selector(".sheet")
            field_input(page2.locator(".sheet"), "الاسم").fill("عميل أوفلاين")
            page2.locator(".sheet__footer button", has_text="حفظ").first.click()
            page2.wait_for_timeout(1200)
            shot(page2, "16-device2-offline-saved")
            pill2 = page2.locator("#status-pill").first.inner_text()
            log(f"device 2: pill while offline reads «{pill2}»")
            ctx2.set_offline(False)
            page2.evaluate("window.dispatchEvent(new Event('online'))")
            page2.wait_for_timeout(5000)
            shot(page2, "17-device2-back-online")
            log(f"device 2: pill after reconnect reads «{page2.locator('#status-pill').first.inner_text()}»")

            # settings + backup centre (nothing about sync may have broken them)
            page1.goto(BASE + "/#/consolidated/settings", wait_until="networkidle")
            page1.wait_for_timeout(900)
            shot(page1, "18-device1-settings")
            page1.goto(BASE + "/#/consolidated/backup", wait_until="networkidle")
            page1.wait_for_timeout(900)
            shot(page1, "19-device1-backup")

            # demo mode must stay local
            ctx3 = browser.new_context(viewport={"width": 390, "height": 844})
            page3 = ctx3.new_page()
            page3.goto(BASE + "/", wait_until="networkidle")
            page3.evaluate("localStorage.setItem('pt-mode','demo')")
            page3.goto(BASE + "/#/consolidated/sync", wait_until="networkidle")
            page3.wait_for_timeout(1500)
            shot(page3, "20-demo-sync")
            log(f"demo mode sync screen text: {page3.locator('body').inner_text()[:80]!r}")

            log(f"device 1 page errors: {errors1[:5]}")
            log(f"device 2 page errors: {errors2[:5]}")
            browser.close()
    finally:
        server.terminate()
        try:
            server.wait(timeout=5)
        except Exception:
            server.kill()
    Path("/tmp/browser-pass-notes.txt").write_text("\n".join(notes), encoding="utf-8")


main()
