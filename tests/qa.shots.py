#!/usr/bin/env python3
"""Captures the review screenshots (one image per screen) into screenshots/.

Usage: python3 tests/qa.shots.py
Requires playwright + a local Chrome. Uses the demo database only.
"""

import pathlib
import subprocess
import sys
import time

from playwright.sync_api import sync_playwright

ROOT = pathlib.Path(__file__).resolve().parent.parent
OUT = ROOT / "screenshots"
PORT = 8751
CHROME = "/usr/bin/google-chrome"

SEED = """
async () => {
  const demo = await import('./js/demo.js');
  const dbmod = await import('./js/db.js');
  const storemod = await import('./js/store.js');
  const raw = await dbmod.openDatabase({ name: 'ptDemo' });
  const access = dbmod.createDbAccess(raw);
  const store = storemod.createAppStore({ db: access, deviceId: 'shots', userId: 'shots' });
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
    page.wait_for_timeout(400)


def click_text(page, text):
    page.evaluate(
        "(t) => { const node = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === t); if (!node) throw new Error('missing ' + t); node.click(); }",
        text,
    )
    page.wait_for_timeout(400)


def click_containing(page, text):
    page.evaluate(
        "(t) => { const node = [...document.querySelectorAll('button')].find((b) => b.textContent.includes(t)); if (!node) throw new Error('missing ' + t); node.click(); }",
        text,
    )
    page.wait_for_timeout(400)


def fill_sale(page):
    """Opens a new sale and fills one line so the sheet shows real numbers."""
    page.wait_for_selector(".page-header__actions .button", timeout=8000)
    page.evaluate("() => document.querySelector('.page-header__actions .button').click()")
    page.wait_for_selector(".sheet--open", timeout=6000)
    js_click(page, ".sheet .picker", 0)
    page.wait_for_selector(".picker-list .list-row", timeout=6000)
    js_click(page, ".picker-list .list-row", 0)
    click_text(page, "إضافة سطر")
    js_click(page, ".sheet .picker", 1)
    page.wait_for_selector(".picker-list .list-row", timeout=6000)
    js_click(page, ".picker-list .list-row", 1)
    page.evaluate(
        "() => { const i = document.querySelectorAll('.sheet input.input--number')[1]; i.focus(); i.value = '25'; i.dispatchEvent(new Event('input', { bubbles: true })); }"
    )
    page.wait_for_timeout(500)


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    server = subprocess.Popen(
        [sys.executable, "-m", "http.server", str(PORT), "--directory", str(ROOT)],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    time.sleep(1.2)
    made = []
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(executable_path=CHROME, args=["--no-sandbox"])

            def new_page(width, height):
                ctx = browser.new_context(viewport={"width": width, "height": height}, locale="ar-EG")
                page = ctx.new_page()
                page.goto(f"http://localhost:{PORT}/index.html", wait_until="load")
                page.wait_for_timeout(800)
                page.evaluate("localStorage.setItem('pt-mode','demo'); localStorage.setItem('pt-theme','light')")
                page.evaluate(SEED)
                page.reload(wait_until="load")
                page.wait_for_timeout(2200)
                return page

            def shot(page, name, top=True):
                # every shot starts at the top of its screen, whatever the last click left behind
                if top:
                    page.evaluate("window.scrollTo(0, 0)")
                    page.wait_for_timeout(350)
                path = OUT / name
                page.screenshot(path=str(path))
                made.append(name)

            # ---------------- mobile 390x844, light ----------------
            page = new_page(390, 844)

            page.goto(f"http://localhost:{PORT}/index.html#/feed/dashboard", wait_until="load")
            page.wait_for_timeout(1600)
            shot(page, "mobile-01-division-dashboard.png")

            page.goto(f"http://localhost:{PORT}/index.html#/consolidated/dashboard", wait_until="load")
            page.wait_for_timeout(1600)
            shot(page, "mobile-02-consolidated-dashboard.png")

            page.goto(f"http://localhost:{PORT}/index.html#/feed/sales", wait_until="load")
            page.wait_for_timeout(1400)
            shot(page, "mobile-04-documents-list.png")

            page.goto(f"http://localhost:{PORT}/index.html#/feed/sales", wait_until="load")
            page.wait_for_timeout(1400)
            fill_sale(page)
            shot(page, "mobile-03-sale-invoice-sheet.png")
            page.keyboard.press("Escape")

            page.goto(f"http://localhost:{PORT}/index.html#/feed/customers", wait_until="load")
            page.wait_for_selector(".table tbody tr", timeout=8000)
            js_click(page, ".table tbody tr", 0)
            page.wait_for_timeout(1200)
            shot(page, "mobile-05-party-detail-statement-aging.png")

            page.goto(f"http://localhost:{PORT}/index.html#/feed/items", wait_until="load")
            page.wait_for_timeout(1400)
            shot(page, "mobile-06-items-list.png")

            page.goto(f"http://localhost:{PORT}/index.html#/consolidated/reports", wait_until="load")
            page.wait_for_selector(".accordion__header", timeout=8000)
            js_click(page, ".accordion__header", 0)
            page.wait_for_timeout(900)
            shot(page, "mobile-07-reports-one-open.png")

            # the same report scrolled to its totals row, where the old add button used to hide numbers
            page.evaluate("() => { const t = document.querySelector('.totals-summary'); if (t) t.scrollIntoView({ block: 'center' }); }")
            page.wait_for_timeout(700)
            shot(page, "mobile-09-reports-totals-row.png")

            page.goto(f"http://localhost:{PORT}/index.html#/consolidated/expenses", wait_until="load")
            page.wait_for_selector(".segmented__item", timeout=8000)
            click_text(page, "توزيع المشترك")
            page.wait_for_timeout(1000)
            shot(page, "mobile-08-expenses-allocation.png")

            # ---------------- desktop 1440x900, light ----------------
            page = new_page(1440, 900)

            page.goto(f"http://localhost:{PORT}/index.html#/consolidated/dashboard", wait_until="load")
            page.wait_for_timeout(1800)
            shot(page, "desktop-01-consolidated-dashboard.png")

            page.goto(f"http://localhost:{PORT}/index.html#/feed/sales", wait_until="load")
            page.wait_for_timeout(1400)
            shot(page, "desktop-03-documents-list.png")

            page.goto(f"http://localhost:{PORT}/index.html#/feed/sales", wait_until="load")
            page.wait_for_timeout(1400)
            fill_sale(page)
            shot(page, "desktop-02-sale-invoice-sheet.png")
            page.keyboard.press("Escape")

            page.goto(f"http://localhost:{PORT}/index.html#/consolidated/reports", wait_until="load")
            page.wait_for_selector(".accordion__header", timeout=8000)
            click_containing(page, "قائمة الدخل الشهرية")
            page.wait_for_selector(".accordion__body", timeout=6000)
            page.evaluate("() => document.querySelector('.accordion__body').scrollIntoView({ block: 'center' })")
            page.wait_for_timeout(800)
            shot(page, "desktop-04-report-open.png", top=False)

            page.goto(f"http://localhost:{PORT}/index.html#/consolidated/settings", wait_until="load")
            page.wait_for_timeout(1400)
            shot(page, "desktop-05-settings.png")

            browser.close()
    finally:
        server.terminate()
    print("\n".join(made))


if __name__ == "__main__":
    main()
