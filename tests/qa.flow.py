#!/usr/bin/env python3
"""Interaction QA: creates a real sale through the UI and screenshots the main screens.

Usage: python3 tests/qa.flow.py
Screenshots land in tests/qa-shots/ (flow-*.png). Requires playwright + local Chrome.
"""

import json
import pathlib
import subprocess
import sys
import time

from playwright.sync_api import sync_playwright

ROOT = pathlib.Path(__file__).resolve().parent.parent
SHOTS = ROOT / "tests" / "qa-shots"
PORT = 8746
CHROME = "/usr/bin/google-chrome"

SEED = """
async () => {
  const demo = await import('./js/demo.js');
  const dbmod = await import('./js/db.js');
  const storemod = await import('./js/store.js');
  const raw = await dbmod.openDatabase({ name: 'ptDemo' });
  const access = dbmod.createDbAccess(raw);
  const store = storemod.createAppStore({ db: access, deviceId: 'qa-device', userId: 'qa-owner' });
  await store.ensureMeta();
  if (await store.isEmpty()) await demo.generateDemoData(store);
  return (await store.counts()).documents;
}
"""


def js_click(page, selector, index=0):
    page.evaluate(
        "([sel, i]) => { const node = document.querySelectorAll(sel)[i]; if (!node) throw new Error('missing ' + sel); node.click(); }",
        [selector, index],
    )
    page.wait_for_timeout(350)


def click_button_text(page, text):
    page.evaluate(
        "(t) => { const node = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === t); if (!node) throw new Error('missing button ' + t); node.click(); }",
        text,
    )
    page.wait_for_timeout(350)


def shot(page, name):
    page.screenshot(path=str(SHOTS / f"flow-{name}.png"))
    return f"flow-{name}.png"


def main():
    SHOTS.mkdir(parents=True, exist_ok=True)
    server = subprocess.Popen(
        [sys.executable, "-m", "http.server", str(PORT), "--directory", str(ROOT)],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    time.sleep(1.2)
    out = {"steps": [], "errors": []}
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(executable_path=CHROME, args=["--no-sandbox"])
            ctx = browser.new_context(viewport={"width": 390, "height": 844}, locale="ar-EG")
            page = ctx.new_page()
            page.on("pageerror", lambda e: out["errors"].append(str(e)))
            page.on("console", lambda m: out["errors"].append(m.text) if m.type == "error" else None)
            page.goto(f"http://localhost:{PORT}/index.html", wait_until="load")
            page.wait_for_timeout(900)
            page.evaluate("localStorage.setItem('pt-mode','demo')")
            out["documents"] = page.evaluate(SEED)
            page.reload(wait_until="load")
            page.wait_for_timeout(2200)

            # 1. create a sale through the UI
            page.goto(f"http://localhost:{PORT}/index.html#/feed/sales", wait_until="load")
            page.wait_for_selector(".page-header__actions .button", timeout=8000)
            page.click(".page-header__actions .button")
            page.wait_for_selector(".sheet--open", timeout=6000)
            page.wait_for_timeout(300)
            js_click(page, ".sheet .picker", 0)
            page.wait_for_selector(".picker-list .list-row", timeout=6000)
            js_click(page, ".picker-list .list-row", 0)
            page.wait_for_timeout(500)
            click_button_text(page, "إضافة سطر")
            js_click(page, ".sheet .picker", 1)
            page.wait_for_selector(".picker-list .list-row", timeout=6000)
            js_click(page, ".picker-list .list-row", 0)
            page.wait_for_timeout(400)
            page.evaluate(
                "() => { const input = document.querySelectorAll('.sheet input.input--number')[1]; input.focus(); input.value = '2'; input.dispatchEvent(new Event('input', { bubbles: true })); }"
            )
            page.wait_for_timeout(300)
            out["steps"].append(shot(page, "sale-filled"))
            out["totals"] = page.inner_text(".sheet__summary")
            page.evaluate("() => { const b = [...document.querySelectorAll('.sheet__footer .button')].find((x) => x.classList.contains('button--primary')); b.click(); }")
            page.wait_for_timeout(1200)
            out["sheetClosedAfterSave"] = page.query_selector(".sheet--open") is None
            out["firstRow"] = page.inner_text(".table tbody tr") if page.query_selector(".table tbody tr") else None
            out["steps"].append(shot(page, "sales-list-after-save"))

            # 2. open the document detail and print preview layout
            js_click(page, ".table tbody tr")
            page.wait_for_timeout(900)
            out["steps"].append(shot(page, "document-detail"))

            # 3. party detail
            page.goto(f"http://localhost:{PORT}/index.html#/feed/customers", wait_until="load")
            page.wait_for_selector(".table tbody tr", timeout=6000)
            js_click(page, ".table tbody tr")
            page.wait_for_timeout(900)
            out["steps"].append(shot(page, "party-detail"))

            # 4. item detail with stock card
            page.goto(f"http://localhost:{PORT}/index.html#/meds/items", wait_until="load")
            page.wait_for_selector(".table tbody tr", timeout=6000)
            js_click(page, ".table tbody tr")
            page.wait_for_timeout(900)
            out["steps"].append(shot(page, "item-detail"))

            # 5. reports: open the income statement
            page.goto(f"http://localhost:{PORT}/index.html#/consolidated/reports", wait_until="load")
            page.wait_for_selector(".accordion__header", timeout=6000)
            js_click(page, ".accordion__header", 0)
            page.wait_for_timeout(700)
            out["steps"].append(shot(page, "report-open"))

            # 6. allocation tab
            page.goto(f"http://localhost:{PORT}/index.html#/consolidated/expenses", wait_until="load")
            page.wait_for_selector(".segmented__item", timeout=6000)
            click_button_text(page, "توزيع المشترك")
            page.wait_for_timeout(700)
            out["steps"].append(shot(page, "allocation"))

            # 7. accounts and settings
            page.goto(f"http://localhost:{PORT}/index.html#/chicks/accounts", wait_until="load")
            page.wait_for_timeout(900)
            out["steps"].append(shot(page, "accounts"))
            page.goto(f"http://localhost:{PORT}/index.html#/consolidated/settings", wait_until="load")
            page.wait_for_timeout(900)
            out["steps"].append(shot(page, "settings"))

            # 9. quick-add route (#/feed/sales/new): saving must leave the "new" route
            page.goto(f"http://localhost:{PORT}/index.html#/feed/sales/new", wait_until="load")
            page.wait_for_selector(".sheet--open", timeout=8000)
            js_click(page, ".sheet .picker", 0)
            page.wait_for_selector(".picker-list .list-row", timeout=6000)
            js_click(page, ".picker-list .list-row", 0)
            click_button_text(page, "إضافة سطر")
            js_click(page, ".sheet .picker", 1)
            page.wait_for_selector(".picker-list .list-row", timeout=6000)
            js_click(page, ".picker-list .list-row", 0)
            page.evaluate(
                "() => { const input = document.querySelectorAll('.sheet input.input--number')[1]; input.focus(); input.value = '3'; input.dispatchEvent(new Event('input', { bubbles: true })); }"
            )
            page.evaluate("() => { const b = [...document.querySelectorAll('.sheet__footer .button')].find((x) => x.classList.contains('button--primary')); b.click(); }")
            page.wait_for_timeout(1500)
            out["quickAddLeftNewRoute"] = "/new" not in page.url
            out["quickAddSheetClosed"] = page.query_selector(".sheet--open") is None
            out["steps"].append(shot(page, "quick-add-saved"))

            # 8. offline reload must still work (service worker + IndexedDB)
            ctx.set_offline(True)
            page.reload(wait_until="load")
            page.wait_for_timeout(1500)
            out["offlineRenders"] = bool(page.query_selector(".kpi, .card, .empty-state, .table-wrap, .accordion"))
            out["serviceWorkerControlled"] = page.evaluate("() => Boolean(navigator.serviceWorker && navigator.serviceWorker.controller)")
            out["steps"].append(shot(page, "offline-reload"))
            ctx.set_offline(False)
            browser.close()
    finally:
        server.terminate()
    print(json.dumps(out, ensure_ascii=False, indent=1))


if __name__ == "__main__":
    main()
