"""Terminology proof: the sales list, an invoice header with its buttons, and the delete
confirmation, all at 390, with the strings read back from the page."""
import json
import pathlib
import subprocess
import sys
import time
from playwright.sync_api import sync_playwright

ROOT = pathlib.Path('/tmp/nomo-base')
OUT = pathlib.Path('/downloads/patch-terms')
OUT.mkdir(parents=True, exist_ok=True)
PORT = 4207
CHROME = "/usr/bin/google-chrome"
BASE = f"http://localhost:{PORT}/index.html"

report = {}
errors = []
try:
    server = subprocess.Popen([sys.executable, "-m", "http.server", str(PORT), "--directory", str(ROOT)],
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    time.sleep(1.2)
    with sync_playwright() as p:
        browser = p.chromium.launch(executable_path=CHROME, args=["--no-sandbox", "--disable-dev-shm-usage"])
        context = browser.new_context(viewport={"width": 390, "height": 844}, locale="ar-EG")
        page = context.new_page()
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.on("console", lambda m: errors.append(f"console:{m.text}") if m.type == "error" else None)

        page.goto(BASE, wait_until="load")
        page.wait_for_timeout(700)
        page.evaluate("localStorage.setItem('pt-mode','demo')")
        page.reload(wait_until="load")
        page.wait_for_timeout(7000)

        # 1. the sales list
        page.goto(BASE + "#/feed/sales", wait_until="load")
        page.wait_for_timeout(1800)
        report["salesListText"] = page.evaluate("() => document.getElementById('view').innerText.slice(0, 260)")
        page.screenshot(path=str(OUT / "sales-list-390.png"))

        # 2. the invoice header with its buttons
        row = page.query_selector("#view table tbody tr") or page.query_selector("#view .data-table tbody tr")
        if row:
            row.click()
            page.wait_for_timeout(1600)
            report["invoiceHeaderText"] = page.evaluate("() => document.getElementById('view').innerText.slice(0, 220)")
            report["invoiceButtons"] = page.evaluate("() => [...document.querySelectorAll('#view button')].map(b => b.innerText.trim()).filter(Boolean).slice(0, 8)")
            page.screenshot(path=str(OUT / "invoice-header-390.png"))

            # 3. the delete confirmation
            delete_button = page.evaluate_handle(
                "() => [...document.querySelectorAll('#view button')].find(b => b.innerText.trim() === 'حذف')"
            ).as_element()
            if delete_button:
                delete_button.click()
                page.wait_for_timeout(900)
                report["deleteDialogText"] = page.evaluate("() => (document.querySelector('.sheet, .dialog, [role=dialog]') || document.body).innerText.slice(0, 300)")
                page.screenshot(path=str(OUT / "delete-confirm-390.png"))
            else:
                report["deleteButton"] = "not found"
        else:
            report["row"] = "not found"
        report["errors"] = errors[:6]
        browser.close()
finally:
    server.terminate()
    (OUT / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=1), encoding="utf-8")
    print(json.dumps(report, ensure_ascii=False)[:1400])
