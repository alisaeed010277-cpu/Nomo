"""M4: the customer statement as a document, with the Excel download."""
import base64, json, pathlib, subprocess, sys, time
from pathlib import Path
from playwright.sync_api import sync_playwright

CHROME = "/usr/bin/google-chrome"
PORT = 8803
ROOT = pathlib.Path(__file__).resolve().parent.parent
BASE = f"http://localhost:{PORT}/index.html"
OUT = Path("/downloads/m4-statement")
OUT.mkdir(parents=True, exist_ok=True)

SEED = """
async () => {
  const demo = await import('./js/demo.js');
  const dbmod = await import('./js/db.js');
  const storemod = await import('./js/store.js');
  const raw = await dbmod.openDatabase({ name: 'ptDemo' });
  const access = dbmod.createDbAccess(raw);
  const store = storemod.createAppStore({ db: access, deviceId: 'm4', userId: 'm4' });
  await store.ensureMeta();
  if (await store.isEmpty()) await demo.generateDemoData(store);
  return true;
}
"""


def main():
    server = subprocess.Popen([sys.executable, "-m", "http.server", str(PORT), "--directory", str(ROOT)],
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    time.sleep(1.2)
    report = {}
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(executable_path=CHROME, args=["--no-sandbox", "--disable-dev-shm-usage"])
            context = browser.new_context(viewport={"width": 390, "height": 844}, locale="ar-EG", accept_downloads=True)
            page = context.new_page()
            errors = []
            page.on("pageerror", lambda error: errors.append(str(error)))
            page.goto(BASE, wait_until="load")
            page.wait_for_timeout(800)
            page.evaluate("localStorage.setItem('pt-mode','demo')")
            page.evaluate(SEED)
            page.reload(wait_until="load")
            page.wait_for_timeout(2600)

            page.goto(BASE + "#/consolidated/customers", wait_until="load")
            page.wait_for_timeout(1200)
            page.click("#view .table tbody tr >> nth=0")
            page.wait_for_timeout(1200)
            clicked = page.evaluate("""() => {
              for (const button of document.querySelectorAll('#view .page-header__actions .button')) {
                if ((button.textContent || '').indexOf('كشف حساب') !== -1) { button.click(); return true; }
              }
              return false;
            }""")
            report["clicked"] = clicked
            try:
                page.wait_for_selector(".doc-preview__page", timeout=12000)
            except Exception as error:
                report["previewFailure"] = str(error)[:300]
            page.wait_for_timeout(700)
            report["pages"] = page.eval_on_selector_all(".doc-preview__page", "nodes => nodes.length")
            report["actions"] = page.eval_on_selector_all(".doc-preview__actions .button", "nodes => nodes.map(n => n.textContent.trim())")
            page.screenshot(path=str(OUT / "statement-390.png"), full_page=False)
            images = page.eval_on_selector_all(".doc-preview__page", "n => n.map(i => i.src)")
            import base64 as _b64
            for index, source in enumerate(images):
                (OUT / f"statement-page{index + 1}.jpg").write_bytes(_b64.b64decode(source.split(",")[1]))
            report["savedPages"] = len(images)
            page.set_viewport_size({"width": 1440, "height": 900})
            page.wait_for_timeout(500)
            page.screenshot(path=str(OUT / "statement-1440.png"), full_page=False)
            page.set_viewport_size({"width": 390, "height": 844})
            page.wait_for_timeout(400)

            try:
                with page.expect_download(timeout=8000) as info:
                    page.click(".doc-preview__actions .button:has-text('Excel')")
                download = info.value
                target = OUT / "statement.xlsx"
                download.save_as(str(target))
                report["xlsx"] = str(target)
                report["xlsxBytes"] = target.stat().st_size
            except Exception as error:
                report["xlsxFailure"] = str(error)[:300]
            report["errors"] = errors
            browser.close()
    finally:
        server.terminate()
        (OUT / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=1), encoding="utf-8")
        print(json.dumps(report, ensure_ascii=False)[:700])


main()
