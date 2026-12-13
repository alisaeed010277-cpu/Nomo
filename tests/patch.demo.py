"""Patch proof: demo mode recovers from a half-seeded database, and a detail route with no
id shows a not-found state instead of throwing."""
import json
import pathlib
import subprocess
import sys
import time
from playwright.sync_api import sync_playwright

ROOT = pathlib.Path('/tmp/nomo-base')
OUT = pathlib.Path('/downloads/patch-demo')
OUT.mkdir(parents=True, exist_ok=True)
PORT = 4203
CHROME = "/usr/bin/google-chrome"
BASE = f"http://localhost:{PORT}/index.html"

HALF_SEED = """async () => {
  const dbmod = await import('./js/db.js');
  const storemod = await import('./js/store.js');
  const raw = await dbmod.openDatabase({ name: 'ptDemo' });
  const access = dbmod.createDbAccess(raw);
  const store = storemod.createAppStore({ db: access, deviceId: 'demo-device', userId: 'demo-owner' });
  await store.ensureMeta();
  // the exact broken state a first run that threw partway leaves behind
  await store.create('parties', { division: 'feed', name: 'طرف ناقص', nameNormalized: 'طرف ناقص', phone: '', address: '', notes: '', creditLimit: null, isCustomer: true, isSupplier: false, linkGroupId: null });
  const counts = await store.counts();
  return counts;
}"""

COUNTS = """async () => {
  const dbmod = await import('./js/db.js');
  const storemod = await import('./js/store.js');
  const raw = await dbmod.openDatabase({ name: 'ptDemo' });
  const access = dbmod.createDbAccess(raw);
  const store = storemod.createAppStore({ db: access, deviceId: 'demo-device', userId: 'demo-owner' });
  return store.counts();
}"""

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

        # 1. a half-seeded demo database, then boot in demo mode
        page.goto(BASE, wait_until="load")
        page.wait_for_timeout(900)
        report["halfSeeded"] = page.evaluate(HALF_SEED)
        page.evaluate("localStorage.setItem('pt-mode','demo')")
        page.reload(wait_until="load")
        page.wait_for_timeout(6000)
        report["afterBoot"] = page.evaluate(COUNTS)
        page.screenshot(path=str(OUT / "demo-recovered-390.png"), full_page=False)

        # the screens must show real data, not zeros
        page.goto(BASE + "#/consolidated/dashboard", wait_until="load")
        page.wait_for_timeout(1800)
        report["dashboardText"] = page.evaluate("() => document.getElementById('view').innerText.slice(0, 120)")
        page.screenshot(path=str(OUT / "demo-dashboard-390.png"), full_page=False)

        # 2. leave demo and come back: the dataset must not be rebuilt or doubled
        page.evaluate("localStorage.setItem('pt-mode','real')")
        page.reload(wait_until="load")
        page.wait_for_timeout(2500)
        page.evaluate("localStorage.setItem('pt-mode','demo')")
        page.reload(wait_until="load")
        page.wait_for_timeout(4000)
        report["afterReenter"] = page.evaluate(COUNTS)

        # 3. a detail route with no id
        page.goto(BASE + "#/feed/documents", wait_until="load")
        page.wait_for_timeout(1500)
        report["noIdText"] = page.evaluate("() => document.getElementById('view').innerText.slice(0, 120)")
        page.screenshot(path=str(OUT / "documents-no-id-390.png"), full_page=False)

        report["errors"] = errors[:5]
        browser.close()
finally:
    server.terminate()
    (OUT / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=1), encoding="utf-8")
    print(json.dumps(report, ensure_ascii=False)[:900])
