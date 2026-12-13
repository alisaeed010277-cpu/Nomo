#!/usr/bin/env python3
"""Browser QA for the app (optional developer tool).

Runs the real app in headless Chrome, generates the demo data, then visits every screen at
four viewport sizes in both themes and records: console errors, horizontal overflow,
empty screens, and the sheet / Back-button behaviour. Screenshots land in tests/qa-shots/.

Requirements: python3, playwright (pip install playwright) and a local Chrome.
Usage: python3 tests/qa.browser.py
"""

import argparse
import json
import pathlib
import subprocess
import sys
import time

from playwright.sync_api import sync_playwright

ROOT = pathlib.Path(__file__).resolve().parent.parent
SHOTS = ROOT / "tests" / "qa-shots"
PORT = 8731
CHROME = "/usr/bin/google-chrome"

ALL_VIEWPORTS = {(360, 640), (390, 844), (768, 1024), (1440, 900)}
ROUTES = [
    "#/consolidated/dashboard",
    "#/feed/dashboard",
    "#/feed/sales",
    "#/feed/purchases",
    "#/chicks/returns",
    "#/feed/customers",
    "#/feed/suppliers",
    "#/meds/items",
    "#/feed/accounts",
    "#/consolidated/expenses",
    "#/meds/payments",
    "#/consolidated/reports",
    "#/consolidated/settings",
    "#/consolidated/backup",
]

SEED_JS = """
async () => {
  const demo = await import('./js/demo.js');
  const dbmod = await import('./js/db.js');
  const storemod = await import('./js/store.js');
  const raw = await dbmod.openDatabase({ name: 'ptDemo' });
  const access = dbmod.createDbAccess(raw);
  const store = storemod.createAppStore({ db: access, deviceId: 'qa-device', userId: 'qa-owner' });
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


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--viewport", action="append", help="WIDTHxHEIGHT, repeatable")
    parser.add_argument("--themes", default="light,dark")
    parser.add_argument("--shots", action="store_true")
    args = parser.parse_args()
    viewports = []
    for item in args.viewport or []:
        width, height = item.lower().split("x")
        viewports.append((int(width), int(height)))
    if not viewports:
        viewports = [(390, 844), (1440, 900)]
    themes = [item.strip() for item in args.themes.split(",") if item.strip()]
    SHOTS.mkdir(parents=True, exist_ok=True)
    server = subprocess.Popen(
        [sys.executable, "-m", "http.server", str(PORT), "--directory", str(ROOT)],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    time.sleep(1.2)
    report = {"console": [], "screens": [], "flows": []}
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(executable_path=CHROME, args=["--no-sandbox", "--disable-dev-shm-usage"])
            context = browser.new_context(viewport={"width": 390, "height": 844}, locale="ar-EG")
            page = context.new_page()
            errors = []
            page.on("console", lambda m: errors.append(f"console:{m.type}:{m.text}") if m.type == "error" else None)
            page.on("pageerror", lambda e: errors.append(f"pageerror:{e}"))

            page.goto(f"http://localhost:{PORT}/index.html", wait_until="load")
            page.wait_for_timeout(1200)
            page.evaluate("localStorage.setItem('pt-mode','demo')")
            seeded = page.evaluate(SEED_JS)
            print("seeded:", json.dumps(seeded, ensure_ascii=False)[:600])
            page.reload(wait_until="load")
            page.wait_for_timeout(3500)

            # --- flows on a phone viewport -------------------------------------
            page.goto(f"http://localhost:{PORT}/index.html#/feed/sales", wait_until="load")
            page.wait_for_timeout(2000)
            flows = {}
            try:
                page.click(".page-header__actions .button", timeout=5000)
                page.wait_for_selector(".sheet--open", timeout=5000)
                flows["saleSheetOpens"] = True
                page.wait_for_timeout(400)
                page.screenshot(path=str(SHOTS / "flow-sale-sheet.png"))
                page.keyboard.press("Escape")
                page.wait_for_timeout(400)
                flows["escapeClosesSheet"] = page.query_selector(".sheet--open") is None
                page.click(".page-header__actions .button", timeout=5000)
                page.wait_for_selector(".sheet--open", timeout=5000)
                page.go_back()
                page.wait_for_timeout(500)
                flows["backClosesSheetWithoutLeaving"] = (
                    page.query_selector(".sheet--open") is None and "sales" in page.url
                )
            except Exception as error:  # noqa: BLE001
                flows["error"] = str(error)
            report["flows"].append(flows)

            # global search sheet
            try:
                page.keyboard.press("Control+k")
                page.wait_for_selector(".sheet--open", timeout=4000)
                page.fill(".sheet input[type=search]", "احمد")
                page.wait_for_timeout(600)
                flows["searchResults"] = page.eval_on_selector_all(".sheet .list-row", "nodes => nodes.length")
                page.screenshot(path=str(SHOTS / "flow-search.png"))
                page.keyboard.press("Escape")
            except Exception as error:  # noqa: BLE001
                flows["searchError"] = str(error)

            # launcher gear -> settings: the new screen must replace the launcher,
            # not stack underneath it (closing the sheet pops history asynchronously,
            # which used to race the navigation and re-render the launcher)
            try:
                page.goto(f"http://localhost:{PORT}/index.html#/", wait_until="load")
                page.wait_for_selector(".launcher", timeout=5000)
                page.click(".launcher-gear", timeout=5000)
                page.wait_for_selector(".sheet--open", timeout=5000)
                page.click(".sheet .list-row", timeout=5000)
                page.wait_for_timeout(900)
                flows["gearToSettingsHash"] = "#/consolidated/settings" in page.url
                # the launcher must be gone: it used to stay on screen with the
                # settings page rendered underneath it
                flows["gearToSettingsSingleScreen"] = page.eval_on_selector_all(
                    "#view .launcher", "nodes => nodes.length"
                ) == 0
                page.screenshot(path=str(SHOTS / "flow-gear-settings.png"))
            except Exception as error:  # noqa: BLE001
                flows["gearError"] = str(error)

            # --- every screen at every viewport and theme ----------------------
            for width, height in viewports:
                page.set_viewport_size({"width": width, "height": height})
                for theme in themes:
                    page.evaluate(f"localStorage.setItem('pt-theme','{theme}')")
                    # a hash-only navigation does not reload, so the theme would never be re-applied
                    page.reload(wait_until="load")
                    page.wait_for_timeout(600)
                    for route in ROUTES:
                        errors.clear()
                        page.goto(f"http://localhost:{PORT}/index.html{route}", wait_until="load")
                        try:
                            page.wait_for_selector(".card, .kpi, .empty-state, .accordion, .table-wrap", timeout=4000)
                        except Exception:  # noqa: BLE001
                            pass
                        page.wait_for_timeout(150)
                        metrics = page.evaluate(
                            """() => {
                              const root = document.documentElement;
                              const view = document.getElementById('view');
                              const lineHeight = (n) => {
                                const cs = getComputedStyle(n);
                                return parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.4;
                              };
                              // how many lines of text the node's box actually needs
                              // (getClientRects is useless here: bidi runs split into rects)
                              const wrapped = (n) => {
                                const cs = getComputedStyle(n);
                                const r = n.getBoundingClientRect();
                                const inner = r.height
                                  - parseFloat(cs.paddingTop || 0) - parseFloat(cs.paddingBottom || 0)
                                  - parseFloat(cs.borderTopWidth || 0) - parseFloat(cs.borderBottomWidth || 0);
                                return inner > lineHeight(n) * 1.5;
                              };
                              // a money figure must never wrap and never clip
                              const bad = [];
                              for (const n of view.querySelectorAll('.kpi__value, .totals-bar__row strong, .summary-row strong, .table td.align-end')) {
                                if (!n.getClientRects().length) continue;
                                const r = n.getBoundingClientRect();
                                if (!r.width) continue;
                                if (wrapped(n)) bad.push('wrapped:' + n.textContent.trim().slice(0, 24));
                                if (n.scrollWidth > n.clientWidth + 1) bad.push('clipped:' + n.textContent.trim().slice(0, 24));
                              }
                              // a 9-figure amount is the widest string the app can show
                              const probe = [...view.querySelectorAll('.kpi__value')];
                              const saved = probe.map((n) => n.textContent);
                              probe.forEach((n) => { n.textContent = '1,234,567,890.12'; });
                              const nineFigure = [];
                              for (const n of probe) {
                                const r = n.getBoundingClientRect();
                                if (wrapped(n)) nineFigure.push('wrapped');
                                if (n.scrollWidth > n.clientWidth + 1) nineFigure.push('clipped');
                              }
                              probe.forEach((n, i) => { n.textContent = saved[i]; });
                              const nativeFile = [...document.querySelectorAll('input[type=file]')]
                                .filter((n) => n.offsetParent !== null && n.getBoundingClientRect().width > 2).length;
                              const scrollWidth = root.scrollWidth;
                              // nothing may sit behind the fixed bottom bar once the page is
                              // scrolled to its end
                              const nav = document.querySelector('.app-nav');
                              const navRect = nav ? nav.getBoundingClientRect() : null;
                              const bottomBar = navRect && navRect.top > window.innerHeight / 2 ? navRect : null;
                              const hidden = [];
                              if (bottomBar) {
                                window.scrollTo(0, document.body.scrollHeight);
                                for (const n of view.querySelectorAll('*')) {
                                  if (n.children.length || !n.textContent.trim()) continue;
                                  const r = n.getBoundingClientRect();
                                  if (!r.width || !r.height) continue;
                                  if (r.top > window.innerHeight) continue;
                                  if (r.bottom > bottomBar.top + 1 && r.top < bottomBar.bottom) hidden.push(n.textContent.trim().slice(0, 24));
                                }
                                window.scrollTo(0, 0);
                              }
                              return {
                                scrollWidth,
                                innerWidth: window.innerWidth,
                                blocks: view ? view.querySelectorAll('.card, .kpi, .table-wrap, .empty-state, .accordion').length : 0,
                                text: view ? view.innerText.slice(0, 120) : '',
                                theme: document.documentElement.dataset.theme,
                                badFigures: bad,
                                hiddenUnderNav: hidden,
                                nineFigure,
                                nativeFile,
                              };
                            }"""
                        )
                        name = route.strip("#/").replace("/", "-")
                        shot = SHOTS / f"{name}-{width}x{height}-{theme}.png"
                        if args.shots and width in (390, 1440):
                            page.screenshot(path=str(shot), full_page=False)
                        report["screens"].append({
                            "route": route,
                            "viewport": f"{width}x{height}",
                            "theme": theme,
                            "overflow": metrics["scrollWidth"] - metrics["innerWidth"],
                            "blocks": metrics["blocks"],
                            "themeApplied": metrics["theme"],
                            "badFigures": metrics["badFigures"],
                            "hiddenUnderNav": metrics["hiddenUnderNav"],
                            "nineFigure": metrics["nineFigure"],
                            "nativeFile": metrics["nativeFile"],
                            "errors": list(errors),
                            "shot": str(shot.relative_to(ROOT)) if args.shots and width in (390, 1440) else None,
                        })
            report["console"] = errors
            browser.close()
    finally:
        server.terminate()

    problems = [
        s for s in report["screens"]
        if s["overflow"] > 1 or s["blocks"] == 0 or s["errors"] or s["badFigures"]
        or s["hiddenUnderNav"] or s["nineFigure"] or s["nativeFile"]
    ]
    print(json.dumps({"screens": len(report["screens"]), "problems": problems[:20], "flows": report["flows"]}, ensure_ascii=False, indent=2))
    (ROOT / "tests" / "qa-report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print("problems:", len(problems))


if __name__ == "__main__":
    main()
