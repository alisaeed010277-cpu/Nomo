#!/usr/bin/env python3
"""Navigation QA for the launcher build: back chain, reload, fresh open,
one-division user, and the launcher / division / consolidated screenshots.

Usage: python3 tests/qa.nav.py
Needs playwright + a local Chrome. Uses the demo database only.
"""

import json
import pathlib
import subprocess
import sys
import time

from playwright.sync_api import sync_playwright

ROOT = pathlib.Path(__file__).resolve().parent.parent
OUT = ROOT / "screenshots" / "nav"
PORT = 8771
CHROME = "/usr/bin/google-chrome"

SEED = """
async () => {
  const demo = await import('./js/demo.js');
  const dbmod = await import('./js/db.js');
  const storemod = await import('./js/store.js');
  const raw = await dbmod.openDatabase({ name: 'ptDemo' });
  const access = dbmod.createDbAccess(raw);
  const store = storemod.createAppStore({ db: access, deviceId: 'nav', userId: 'nav' });
  await store.ensureMeta();
  if (await store.isEmpty()) await demo.generateDemoData(store);
  return (await store.counts()).documents;
}
"""

SCREENS = [
    ("launcher", "#/"),
    ("chicks-home", "#/chicks/dashboard"),
    ("feed-home", "#/feed/dashboard"),
    ("meds-home", "#/meds/dashboard"),
    ("consolidated-home", "#/consolidated/dashboard"),
]

VIEWPORTS = [(360, 640), (390, 844), (768, 1024), (1440, 900)]


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    server = subprocess.Popen(
        [sys.executable, "-m", "http.server", str(PORT), "--directory", str(ROOT)],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    time.sleep(1.2)
    result = {"screens": [], "tests": {}}
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(executable_path=CHROME, args=["--no-sandbox"])
            ctx = browser.new_context(viewport={"width": 390, "height": 844}, locale="ar-EG")
            page = ctx.new_page()
            errors = []
            page.on("pageerror", lambda e: errors.append(str(e)))
            page.on("console", lambda m: errors.append(f"console:{m.text}") if m.type == "error" else None)
            page.goto(f"http://localhost:{PORT}/index.html", wait_until="load")
            page.wait_for_timeout(700)
            page.evaluate("localStorage.setItem('pt-mode','demo'); localStorage.setItem('pt-theme','light')")
            result["documents"] = page.evaluate(SEED)
            page.reload(wait_until="load")
            page.wait_for_timeout(2000)

            # --- fresh open with no hash shows the launcher -------------------
            page.goto(f"http://localhost:{PORT}/index.html", wait_until="load")
            page.wait_for_timeout(1800)
            result["tests"]["freshOpenShowsLauncher"] = page.evaluate(
                "() => ({ hash: location.hash, tiles: document.querySelectorAll('.tile').length, name: document.querySelector('.launcher__name')?.innerText })"
            )

            # --- reload on a division route stays there ----------------------
            page.goto(f"http://localhost:{PORT}/index.html#/feed/sales", wait_until="load")
            page.wait_for_timeout(1500)
            page.reload(wait_until="load")
            page.wait_for_timeout(1800)
            result["tests"]["reloadKeepsDivisionRoute"] = page.evaluate(
                "() => ({ hash: location.hash, rows: document.querySelectorAll('.table tbody tr, .table tbody .table__row').length })"
            )

            # --- back chain: sheet -> detail -> division home -> launcher ----
            chain = {}
            page.goto(f"http://localhost:{PORT}/index.html#/", wait_until="load")
            page.wait_for_timeout(1500)
            page.evaluate("() => document.querySelector('.tile--feed').click()")
            page.wait_for_timeout(1200)
            chain["afterTile"] = page.evaluate("() => location.hash")
            page.goto(f"http://localhost:{PORT}/index.html#/feed/sales", wait_until="load")
            page.wait_for_timeout(1400)
            page.evaluate("() => document.querySelector('.table tbody tr, .table tbody .table__row').click()")
            page.wait_for_timeout(1200)
            chain["afterDetail"] = page.evaluate("() => location.hash")
            page.evaluate("() => document.querySelector('.page-header__actions .button')?.click()")
            page.wait_for_timeout(900)
            chain["sheetOpen"] = page.evaluate("() => document.querySelectorAll('.sheet--open').length")
            page.keyboard.press("Escape")
            page.wait_for_timeout(600)
            chain["afterEscape"] = page.evaluate("() => ({ sheets: document.querySelectorAll('.sheet--open').length, hash: location.hash })")
            page.go_back()
            page.wait_for_timeout(1200)
            chain["back1"] = page.evaluate("() => location.hash")
            page.go_back()
            page.wait_for_timeout(1200)
            chain["back2"] = page.evaluate("() => location.hash")
            page.go_back()
            page.wait_for_timeout(1200)
            chain["back3"] = page.evaluate("() => ({ hash: location.hash, url: location.href })")
            result["tests"]["backChain"] = chain

            # --- a one-division user skips the launcher ----------------------
            page.goto(f"http://localhost:{PORT}/index.html#/feed/sales", wait_until="load")
            page.wait_for_timeout(1500)
            page.evaluate("""async () => {
              const perms = await import('./js/auth/permissions.js');
              perms.setPermissions({
                role: 'clerk', all: false,
                divisions: { chicks: { view: true, createSales: true, createReturns: true, collect: true } },
                global: {},
              });
            }""")
            page.evaluate("() => { location.hash = '#/'; }")
            page.wait_for_timeout(1600)
            result["tests"]["oneDivisionSkipsLauncher"] = page.evaluate(
                "() => ({ hash: location.hash, backButton: document.querySelectorAll('.back-button').length, tiles: document.querySelectorAll('.tile').length })"
            )
            result["errors"] = errors

            # --- screenshots: 5 screens x 4 viewports x 2 themes -------------
            for width, height in VIEWPORTS:
                page.set_viewport_size({"width": width, "height": height})
                for theme in ("light", "dark"):
                    page.evaluate(f"localStorage.setItem('pt-theme','{theme}')")
                    page.reload(wait_until="load")
                    page.wait_for_timeout(900)
                    for name, route in SCREENS:
                        page.goto(f"http://localhost:{PORT}/index.html{route}", wait_until="load")
                        page.wait_for_timeout(1500)
                        path = OUT / f"{name}-{width}x{height}-{theme}.png"
                        page.screenshot(path=str(path))
                        result["screens"].append({
                            "name": name, "route": route, "viewport": f"{width}x{height}", "theme": theme,
                            "hash": page.evaluate("() => location.hash"),
                            "overflow": page.evaluate("() => document.documentElement.scrollWidth - window.innerWidth"),
                            "file": str(path.relative_to(ROOT)),
                        })
            browser.close()
    finally:
        server.terminate()
    print(json.dumps(result, ensure_ascii=False, indent=1))


if __name__ == "__main__":
    main()
