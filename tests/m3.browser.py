#!/usr/bin/env python3
"""Real-browser pass for M3: business rules, treasury, cheques, dashboards.

Runs the actual app in headless Chrome, seeds the deterministic demo data, then drives
the M3 flows through the UI with real values typed in, and finally visits every M3 screen
at four viewport sizes in both themes checking for console errors, horizontal overflow and
the two things M3 removed (allocation UI, treasury inside a division).

Usage: python3 tests/m3.browser.py
Screenshots: /downloads/m3-shots/ ; report: /tmp/m3-browser.json
"""
import json
import pathlib
import subprocess
import sys
import time

from playwright.sync_api import sync_playwright

ROOT = pathlib.Path(__file__).resolve().parent.parent
SHOTS = pathlib.Path("/downloads/m3-shots")
SHOTS.mkdir(parents=True, exist_ok=True)
PORT = 8793
BASE = f"http://localhost:{PORT}/index.html"
CHROME = "/usr/bin/google-chrome"

ROUTES = [
    "#/",
    "#/chicks/dashboard",
    "#/feed/dashboard",
    "#/meds/dashboard",
    "#/consolidated/dashboard",
    "#/feed/sales",
    "#/feed/purchases",
    "#/feed/payments",
    "#/feed/cheques",
    "#/consolidated/cheques",
    "#/feed/customers",
    "#/feed/items",
    "#/meds/items",
    "#/feed/expenses",
    "#/consolidated/expenses",
    "#/feed/reports",
    "#/consolidated/reports",
    "#/consolidated/accounts",
    "#/consolidated/settings",
    "#/consolidated/users",
    "#/consolidated/devices",
]

SEED_JS = """
async () => {
  const demo = await import('./js/demo.js');
  const dbmod = await import('./js/db.js');
  const storemod = await import('./js/store.js');
  const raw = await dbmod.openDatabase({ name: 'ptDemo' });
  const access = dbmod.createDbAccess(raw);
  const store = storemod.createAppStore({ db: access, deviceId: 'm3-device', userId: 'm3-owner' });
  await store.ensureMeta();
  let error = null;
  if (await store.isEmpty()) {
    try {
      await demo.generateDemoData(store);
    } catch (e) {
      error = String(e && e.stack ? e.stack : e);
    }
  }
  return { error, counts: await store.counts() };
}
"""

report = {"flows": {}, "screens": [], "console": []}


def log(name, value):
    report["flows"][name] = value
    print(f"{name}: {json.dumps(value, ensure_ascii=False)[:400]}", flush=True)


def main():
    mode = sys.argv[1] if len(sys.argv) > 1 else "all"
    sizes = [tuple(int(part) for part in arg.split("x")) for arg in sys.argv[2:]] or [(390, 844)]
    server = subprocess.Popen(
        [sys.executable, "-m", "http.server", str(PORT), "--directory", str(ROOT)],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    time.sleep(1.2)
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(executable_path=CHROME, args=["--no-sandbox", "--disable-dev-shm-usage"])
            context = browser.new_context(viewport={"width": 390, "height": 844}, locale="ar-EG")
            page = context.new_page()
            errors = []

            def on_console(message):
                if message.type == "error":
                    errors.append(f"console:{message.text}")

            page.on("console", on_console)
            page.on("pageerror", lambda error: errors.append(f"pageerror:{error}"))

            page.goto(BASE, wait_until="load")
            page.wait_for_timeout(1200)
            page.evaluate("localStorage.setItem('pt-mode','demo')")
            seeded = page.evaluate(SEED_JS)
            log("seeded", {"error": seeded["error"], "counts": seeded["counts"]})
            page.reload(wait_until="load")
            page.wait_for_timeout(3000)

            if mode in ("all", "flows"):
              # ------------------------------------------------------------- flows
              # 1. the launcher shows urgent badges when the demo data has alerts
             try:
                 page.goto(BASE + "#/", wait_until="load")
                 page.wait_for_selector(".launcher", timeout=6000)
                 page.wait_for_timeout(800)
                 badges = page.eval_on_selector_all(".tile__badge", "nodes => nodes.map(n => n.textContent)")
                 log("launcherBadges", badges)
                 page.screenshot(path=str(SHOTS / "launcher.png"), full_page=True)
             except Exception as error:  # noqa: BLE001
                 log("launcherBadgesError", str(error))

             # 2. a division screen must not offer the treasury; the consolidated one must
             try:
                 page.goto(BASE + "#/feed/dashboard", wait_until="load")
                 page.wait_for_selector(".kpi", timeout=6000)
                 page.wait_for_timeout(600)
                 division_nav = page.eval_on_selector_all(
                     "#app-nav .app-nav__label", "nodes => nodes.map(n => n.textContent)"
                 )
                 log("divisionNav", division_nav)
                 page.goto(BASE + "#/consolidated/dashboard", wait_until="load")
                 page.wait_for_timeout(900)
                 consolidated_nav = page.eval_on_selector_all(
                     "#app-nav .app-nav__label", "nodes => nodes.map(n => n.textContent)"
                 )
                 log("consolidatedNav", consolidated_nav)
             except Exception as error:  # noqa: BLE001
                 log("navError", str(error))

             # 3. the allocation UI is gone from every screen
             try:
                 found = []
                 for route in ["#/consolidated/expenses", "#/consolidated/reports", "#/feed/dashboard", "#/consolidated/dashboard"]:
                     page.goto(BASE + route, wait_until="load")
                     page.wait_for_timeout(700)
                     text = page.inner_text("#view")
                     for needle in ["توزيع", "المصاريف المشتركة لم", "سياسة التوزيع"]:
                         if needle in text:
                             found.append(f"{route}:{needle}")
                 log("allocationUiGone", found)
             except Exception as error:  # noqa: BLE001
                 log("allocationCheckError", str(error))

             # 4. medicines: a new item with a pack size shows its composed name
             try:
                 page.goto(BASE + "#/meds/items/new", wait_until="load")
                 page.wait_for_selector(".sheet--open", timeout=6000)
                 page.wait_for_timeout(500)
                 page.fill(".sheet .field input.input >> nth=0", "أموكسيسيلين تجريبي ٣")
                 # pack size (first number input inside the attributes block) and unit
                 numbers = page.query_selector_all(".sheet .field input.input--number")
                 if numbers:
                     numbers[0].fill("250")
                     numbers[0].dispatch_event("input")
                 select = page.query_selector(".sheet select.input")
                 if select:
                     select.select_option("مل")
                 page.wait_for_timeout(300)
                 page.screenshot(path=str(SHOTS / "item-meds-form.png"))
                 page.click(".sheet__footer .button--primary")
                 page.wait_for_timeout(1200)
                 if page.query_selector(".sheet--open"):
                     log("medsItemSheetError", page.inner_text(".sheet--open")[-300:])
                 body = page.inner_text("#view")
                 shown = page.evaluate("""async () => {
                   const dbmod = await import('./js/db.js');
                   const raw = await dbmod.openDatabase({ name: 'ptDemo' });
                   const access = dbmod.createDbAccess(raw);
                   const rows = await access.getAll('items');
                   const found = rows.filter((row) => String(row.name).includes('تجريبي'));
                   const cfg = await import('./js/config/divisions.js');
                   return found.map((row) => ({ name: row.name, attrs: row.attrs, shown: cfg.itemDisplayName(row) }));
                 }""")
                 log("medsItemComposedName", {"inList": "أموكسيسيلين تجريبي ٣ 250 مل" in body, "rows": shown})
             except Exception as error:  # noqa: BLE001
                 log("medsItemError", str(error))

             # 5. a medicine purchase without an expiry is refused while the setting is on
             try:
                 page.goto(BASE + "#/meds/purchases/new", wait_until="load")
                 page.wait_for_selector(".sheet--open", timeout=6000)
                 page.wait_for_timeout(600)
                 # party
                 page.click(".sheet .picker >> nth=0")
                 page.wait_for_timeout(400)
                 page.click(".sheet .picker-list .list-row >> nth=0")
                 page.wait_for_timeout(400)
                 # add the first line, then pick the item
                 for button in page.query_selector_all(".sheet .button"):
                     if "سطر" in (button.inner_text() or ""):
                         button.click()
                         break
                 page.wait_for_timeout(500)
                 page.click(".sheet .line-card .picker >> nth=0")
                 page.wait_for_timeout(400)
                 page.click(".sheet .picker-list .list-row >> nth=0")
                 page.wait_for_timeout(500)
                 line_inputs = page.query_selector_all(".sheet .line-card input.input--number")
                 if len(line_inputs) >= 2:
                     line_inputs[0].fill("10")
                     line_inputs[0].dispatch_event("input")
                     line_inputs[1].fill("90")
                     line_inputs[1].dispatch_event("input")
                 page.click(".sheet__footer .button--primary")
                 page.wait_for_timeout(900)
                 sheet_text = page.inner_text(".sheet--open") if page.query_selector(".sheet--open") else ""
                 log("medsPurchaseWithoutExpiryBlocked", {
                     "stillOpen": page.query_selector(".sheet--open") is not None,
                     "mentionsExpiry": "صلاحية" in sheet_text,
                 })
                 page.screenshot(path=str(SHOTS / "purchase-expiry-blocked.png"))
                 # now type the expiry month and save
                 month_fields = page.query_selector_all(".sheet input.input--date")
                 if month_fields:
                     month_fields[-1].fill("092027")
                     month_fields[-1].dispatch_event("input")
                     page.wait_for_timeout(300)
                 page.click(".sheet__footer .button--primary")
                 page.wait_for_timeout(1400)
                 still = page.query_selector(".sheet--open")
                 if still:
                     err = page.query_selector(".sheet--open .inline-error")
                     items = page.eval_on_selector_all(".sheet--open .error-list li", "nodes => nodes.map(n => n.textContent)")
                     log("medsPurchaseSheetError", {"generic": err.inner_text() if err else None, "items": items})
                 log("medsPurchaseWithExpirySaved", page.query_selector(".sheet--open") is None)
             except Exception as error:  # noqa: BLE001
                 log("medsPurchaseError", str(error))

             # 6. a cheque collection: saved pending, then cleared into the bank account
             try:
                 page.goto(BASE + "#/feed/payments/new", wait_until="load")
                 page.wait_for_selector(".sheet--open", timeout=6000)
                 page.wait_for_timeout(600)
                 page.click(".sheet .picker >> nth=0")
                 page.wait_for_timeout(400)
                 page.click(".sheet .picker-list .list-row >> nth=0")
                 page.wait_for_timeout(400)
                 amount = page.query_selector(".sheet .field input.input--number")
                 amount.fill("1500")
                 amount.dispatch_event("input")
                 # method: the second segmented group, fourth option (شيك)
                 page.click(".sheet .segmented >> nth=1 >> .segmented__item >> nth=3")
                 page.wait_for_timeout(500)
                 text_inputs = page.query_selector_all(".sheet input.input:not(.input--number):not(.input--date)")
                 if text_inputs:
                     text_inputs[0].fill("777555")
                     text_inputs[0].dispatch_event("input")
                 cheque_inputs = page.query_selector_all(".sheet input.input:not(.input--number):not(.input--date)")
                 if len(cheque_inputs) > 1:
                     cheque_inputs[1].fill("بنك مصر")
                     cheque_inputs[1].dispatch_event("input")
                 date_fields = page.query_selector_all(".sheet input.input--date")
                 if len(date_fields) >= 2:
                     date_fields[-2].fill("15022026")
                     date_fields[-2].dispatch_event("input")
                 page.wait_for_timeout(300)
                 page.screenshot(path=str(SHOTS / "cheque-form.png"))
                 page.click(".sheet__footer .button--primary")
                 page.wait_for_timeout(1500)
                 if page.query_selector(".sheet--open"):
                     err = page.query_selector(".sheet--open .inline-error")
                     log("chequeSheetError", err.inner_text() if err else "no inline error")
                 log("chequeSaved", page.query_selector(".sheet--open") is None)
                 page.goto(BASE + "#/feed/cheques", wait_until="load")
                 page.wait_for_timeout(1000)
                 cheque_text = page.inner_text("#view")
                 log("chequeAppearsInList", "777555" in cheque_text)
                 page.screenshot(path=str(SHOTS / "cheques-list.png"), full_page=True)
                 # clear it
                 cleared = False
                 for button in page.query_selector_all("#view .table button, #view .button"):
                     if "تحصيل" in (button.inner_text() or ""):
                         button.click()
                         break
                 page.wait_for_timeout(700)
                 if page.query_selector(".sheet--open"):
                     page.click(".sheet .picker >> nth=0")
                     page.wait_for_timeout(400)
                     page.click(".sheet .picker-list .list-row >> nth=0")
                     page.wait_for_timeout(300)
                     page.click(".sheet__footer .button--primary")
                     page.wait_for_timeout(1500)
                     cleared = page.query_selector(".sheet--open") is None
                 log("chequeCleared", cleared)
                 page.screenshot(path=str(SHOTS / "cheques-cleared.png"), full_page=True)
             except Exception as error:  # noqa: BLE001
                 log("chequeFlowError", str(error))

             # 7. the treasury reflects the cleared cheque and the dashboard shows the new cards
             try:
                 page.goto(BASE + "#/consolidated/accounts", wait_until="load")
                 page.wait_for_timeout(1200)
                 treasury_text = page.inner_text("#view")
                 log("treasuryShowsChequeKind", "شيك محصَّل" in treasury_text)
                 page.screenshot(path=str(SHOTS / "treasury.png"), full_page=True)
                 page.goto(BASE + "#/feed/dashboard", wait_until="load")
                 page.wait_for_timeout(1200)
                 dashboard_text = page.inner_text("#view")
                 log("dashboardHasDivisionProfit", "ربح القسم" in dashboard_text)
                 page.screenshot(path=str(SHOTS / "dashboard-feed.png"), full_page=True)
                 page.goto(BASE + "#/consolidated/dashboard", wait_until="load")
                 page.wait_for_timeout(1200)
                 consolidated_text = page.inner_text("#view")
                 log("dashboardHasCompanyNet", "صافي ربح المنشأة" in consolidated_text)
                 page.screenshot(path=str(SHOTS / "dashboard-consolidated.png"), full_page=True)
             except Exception as error:  # noqa: BLE001
                 log("treasuryError", str(error))

             # 8. the reports screen builds the M3 reports
             try:
                 page.goto(BASE + "#/meds/reports", wait_until="load")
                 page.wait_for_timeout(1200)
                 titles = page.eval_on_selector_all(".accordion__title", "nodes => nodes.map(n => n.textContent)")
                 log("reportTitles", titles)
                 opened = 0
                 for _ in range(3):
                     headers = page.query_selector_all(".accordion__header")
                     if not headers:
                         break
                     headers[min(2, len(headers) - 1)].click()
                     page.wait_for_timeout(900)
                     opened += 1
                     break
                 log("reportOpened", opened)
                 page.screenshot(path=str(SHOTS / "reports-meds.png"), full_page=True)
             except Exception as error:  # noqa: BLE001
                 log("reportsError", str(error))

            # ------------------------------------------------------- screen sweep
            if mode == "sweep" and not sys.argv[2:]:
                sizes = [(360, 640), (390, 844), (768, 1024), (1440, 900)]
            for width, height in sizes:
                page.set_viewport_size({"width": width, "height": height})
                for theme in ("light", "dark"):
                    page.evaluate(f"localStorage.setItem('pt-theme','{theme}')")
                    page.reload(wait_until="load")
                    page.wait_for_timeout(700)
                    for route in ROUTES:
                        errors.clear()
                        page.goto(BASE + route, wait_until="load")
                        try:
                            page.wait_for_selector(".card, .kpi, .empty-state, .accordion, .table-wrap, .launcher", timeout=5000)
                        except Exception:  # noqa: BLE001
                            pass
                        page.wait_for_timeout(250)
                        metrics = page.evaluate(
                            """() => {
                              const view = document.getElementById('view');
                              const overflow = view.scrollWidth - view.clientWidth;
                              const empty = view.innerText.trim().length < 20;
                              const sheets = document.querySelectorAll('.sheet--open').length;
                              return { overflow, empty, sheets, text: view.innerText.slice(0, 60) };
                            }"""
                        )
                        row = {
                            "route": route,
                            "viewport": f"{width}x{height}",
                            "theme": theme,
                            "overflow": metrics["overflow"],
                            "empty": metrics["empty"],
                            "errors": list(errors),
                        }
                        report["screens"].append(row)
                        if metrics["overflow"] > 2 or metrics["empty"] or errors:
                            name = f"{route.strip('#/').replace('/', '-') or 'launcher'}-{width}-{theme}"
                            page.screenshot(path=str(SHOTS / f"issue-{name}.png"), full_page=True)
            browser.close()
    finally:
        server.terminate()

    problems = [row for row in report["screens"] if row["overflow"] > 2 or row["empty"] or row["errors"]]
    report["problemCount"] = len(problems)
    pathlib.Path("/tmp/m3-browser.json").write_text(json.dumps(report, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"\nscreens checked: {len(report['screens'])}, problems: {len(problems)}")
    for row in problems[:25]:
        print(" -", row["route"], row["viewport"], row["theme"], "overflow", row["overflow"], "empty" if row["empty"] else "", row["errors"][:2])


if __name__ == "__main__":
    main()
