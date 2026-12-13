"""M4: the users screen against the real Worker (dev-server), driven through the UI.

Links a fresh browser as the first device, opens المستخدمون, adds a user, disables it,
resets its PIN, and checks what the screen shows. Screenshots at 390 and 1440.
"""
import json
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path("/tmp/nomo-base")
OUT = Path("/downloads/m4-users")
OUT.mkdir(parents=True, exist_ok=True)
PORT = 4197
BASE = f"http://127.0.0.1:{PORT}"
SETUP_KEY = "users-pass-setup-key-1234"
TOKEN_SECRET = "users-pass-token-secret-1234"


def m2_only_schema():
    """schema.sql without the M4 audit table: the database the owner's server has today."""
    full = (ROOT / "backend" / "schema.sql").read_text(encoding="utf-8")
    cut = full.index("-- Who changed what")
    path = Path("/tmp/m4-users-m2-schema.sql")
    path.write_text(full[:cut], encoding="utf-8")
    return path


def start_server():
    db = "/tmp/m4-users.sqlite"
    Path(db).unlink(missing_ok=True)
    schema = m2_only_schema()
    proc = subprocess.Popen(
        ["node", str(ROOT / "backend/dev-server.mjs"), "--port", str(PORT), "--db", db,
         "--reset", "--iterations", "10000", "--setup-key", SETUP_KEY, "--token-secret", TOKEN_SECRET,
         "--origin", BASE, "--quiet", "--schema", str(schema)],
        cwd=str(ROOT), stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
    )
    for _ in range(120):
        try:
            with urllib.request.urlopen(f"{BASE}/health", timeout=1) as response:
                if response.status == 200:
                    return proc
        except Exception:
            time.sleep(0.2)
    raise RuntimeError("dev server did not start")


def field_input(scope, label):
    return scope.locator(f".field:has(.field__label:text-is('{label}')) input").first


def main():
    server = start_server()
    report = {}
    errors = []
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(executable_path="/usr/bin/google-chrome", args=["--no-sandbox", "--disable-dev-shm-usage"])
            context = browser.new_context(viewport={"width": 390, "height": 844}, locale="ar-EG")
            page = context.new_page()
            page.on("pageerror", lambda error: errors.append(str(error)))
            page.on("console", lambda m: errors.append(f"console:{m.text}") if m.type == "error" else None)
            calls = []
            page.on("response", lambda r: calls.append(f"{r.request.method} {r.url.split('/admin/')[-1]} -> {r.status}") if "/admin/" in r.url else None)
            page.goto(BASE + "/", wait_until="networkidle")
            page.wait_for_selector(".launcher", timeout=15000)

            # link this device to the real server through the UI
            page.click(".launcher-gear")
            page.wait_for_selector(".sheet", timeout=5000)
            page.locator(".sheet .list-row", has_text="المزامنة").first.click()
            page.wait_for_selector("text=هذا الجهاز يعمل محلياً", timeout=8000)
            page.locator(".input").first.fill(BASE)
            page.locator("button", has_text="حفظ العنوان").first.click()
            page.wait_for_timeout(400)
            page.locator("button", has_text="فحص الاتصال").first.click()
            page.wait_for_selector("text=الخادم يعمل", timeout=8000)
            page.locator("button.list-row", has_text="ربط هذا الجهاز كأول جهاز").first.click()
            overlay = page.locator(".sync-overlay")
            overlay.wait_for(timeout=8000)
            inputs = overlay.locator("input")
            inputs.nth(1).fill(SETUP_KEY)
            inputs.nth(2).fill("ali")
            inputs.nth(3).fill("علي سعيد")
            inputs.nth(4).fill("123456")
            inputs.nth(5).fill("123456")
            inputs.nth(6).fill("موبايل علي")
            overlay.locator("button", has_text="ابدأ الربط").first.click()
            page.wait_for_selector("text=تم ربط الجهاز ورفع البيانات والتحقق منها", timeout=120000)
            report["linked"] = True

            page.goto(BASE + "/#/consolidated/users", wait_until="networkidle")
            page.wait_for_timeout(1500)
            page.screenshot(path=str(OUT / "users-390-owner.png"), full_page=False)
            report["ownerRow"] = page.locator(".user-row", has_text="علي سعيد").count()
            report["countLabel"] = page.locator(".card__subtitle").first.inner_text()

            # add a user
            page.locator("button", has_text="إضافة مستخدم").first.click()
            page.wait_for_selector(".sheet", timeout=5000)
            sheet = page.locator(".sheet")
            field_input(sheet, "الاسم").fill("منى")
            field_input(sheet, "اسم الدخول").fill("mona")
            field_input(sheet, "الرمز السري").fill("135790")
            field_input(sheet, "تأكيد الرمز").fill("135790")
            sheet.locator(".sheet__footer button", has_text="حفظ").first.click()
            page.wait_for_timeout(1500)
            report["monaRow"] = page.locator(".user-row", has_text="mona").count()
            report["countAfterAdd"] = page.locator(".card__subtitle").first.inner_text()

            # disable mona
            row = page.locator(".user-row", has_text="mona").first
            row.locator("button", has_text="تعطيل").first.click()
            page.wait_for_selector(".sheet", timeout=5000)
            report["confirmText"] = page.locator(".sheet").first.inner_text()[:120]
            report["footerButtons"] = page.eval_on_selector_all(".sheet__footer button", "n => n.map(b => b.textContent.trim())")
            page.locator(".sheet__footer button", has_text="تعطيل").first.click()
            page.wait_for_timeout(2000)
            report["monaDisabled"] = page.locator(".user-row", has_text="معطّل").count()
            report["toast"] = page.eval_on_selector_all(".toast", "n => n.map(t => t.textContent.trim())")
            report["adminCalls"] = calls
            page.screenshot(path=str(OUT / "users-390-after.png"), full_page=False)

            # reset her PIN
            row = page.locator(".user-row", has_text="mona").first
            row.locator("button", has_text="إعادة تعيين الرمز").first.click()
            page.wait_for_selector(".sheet", timeout=5000)
            sheet = page.locator(".sheet")
            field_input(sheet, "الرمز السري").fill("246802")
            field_input(sheet, "تأكيد الرمز").fill("246802")
            sheet.locator(".sheet__footer button", has_text="إعادة تعيين الرمز").first.click()
            page.wait_for_timeout(1500)
            report["mustChangePin"] = page.locator(".user-row", has_text="يجب تغيير الرمز").count()

            # the server state must match what the screen shows
            api_state = page.evaluate("""async () => {
              const api = await import('./js/sync/api.js');
              const session = (await import('./js/auth/session.js')).getSession();
              const list = await api.listUsers(session.token);
              return list.users.map((u) => ({ username: u.username, active: u.active, mustChangePin: u.mustChangePin, devices: u.deviceCount }));
            }""")
            report["serverUsers"] = api_state

            page.set_viewport_size({"width": 1440, "height": 900})
            page.wait_for_timeout(600)
            page.screenshot(path=str(OUT / "users-1440.png"), full_page=False)
            # the Worker must have created its own audit table on this M2-only database
            import sqlite3
            connection = sqlite3.connect("/tmp/m4-users.sqlite")
            tables = [row[0] for row in connection.execute("SELECT name FROM sqlite_master WHERE type='table'")]
            audit = connection.execute("SELECT action, actor_name FROM audit ORDER BY created_at").fetchall()
            connection.close()
            report["auditTable"] = "audit" in tables
            report["auditRows"] = audit
            report["errors"] = errors[:5]
            browser.close()
    finally:
        server.terminate()
        (OUT / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=1), encoding="utf-8")
        print(json.dumps(report, ensure_ascii=False)[:900])


main()
