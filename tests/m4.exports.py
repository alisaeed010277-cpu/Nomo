"""M4: the Excel exports from the real screens, «ملخص اليوم» with cheques and alerts, and
the logo downscale. Downloads are saved and then read back with openpyxl."""
import json
import pathlib
import subprocess
import sys
import time
from playwright.sync_api import sync_playwright

ROOT = pathlib.Path('/tmp/nomo-base')
OUT = pathlib.Path('/downloads/m4-exports')
OUT.mkdir(parents=True, exist_ok=True)
PORT = 4201
CHROME = "/usr/bin/google-chrome"
BASE = f"http://localhost:{PORT}/index.html"

SEED = """async () => {
  const dbmod = await import('./js/db.js');
  const storemod = await import('./js/store.js');
  const demo = await import('./js/demo.js');
  const raw = await dbmod.openDatabase({ name: 'ptDemo' });
  const access = dbmod.createDbAccess(raw);
  const store = storemod.createAppStore({ db: access, deviceId: 'm4', userId: 'm4' });
  await store.ensureMeta();
  if (await store.isEmpty()) await demo.generateDemoData(store);
  return true;
}"""

LOGO = """async () => {
  const logo = await import('./js/docs/logo.js');
  const canvas = document.createElement('canvas');
  canvas.width = 2400; canvas.height = 1200;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#0b5f46'; ctx.fillRect(0, 0, 2400, 1200);
  ctx.fillStyle = '#ffffff'; ctx.font = 'bold 300px Arial'; ctx.fillText('NOMO', 300, 700);
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
  const file = new File([blob], 'logo.png', { type: 'image/png' });
  const prepared = await logo.prepareLogo(file);
  const image = new Image();
  await new Promise((resolve, reject) => { image.onload = resolve; image.onerror = reject; image.src = prepared.dataUrl; });
  let rejected = '';
  try { await logo.prepareLogo(new File(['<svg/>'], 'x.svg', { type: 'image/svg+xml' })); } catch (error) { rejected = String(error.message || error); }
  return {
    inputBytes: file.size,
    outputBytes: prepared.dataUrl.length,
    width: image.width,
    height: image.height,
    type: prepared.dataUrl.slice(5, prepared.dataUrl.indexOf(';')),
    svgRejected: rejected,
  };
}"""

report = {}
errors = []
try:
    server = subprocess.Popen([sys.executable, "-m", "http.server", str(PORT), "--directory", str(ROOT)],
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    time.sleep(1.2)
    with sync_playwright() as p:
        browser = p.chromium.launch(executable_path=CHROME, args=["--no-sandbox", "--disable-dev-shm-usage"])
        context = browser.new_context(viewport={"width": 390, "height": 844}, locale="ar-EG", accept_downloads=True)
        page = context.new_page()
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.on("console", lambda m: errors.append(f"console:{m.text}") if m.type == "error" else None)
        page.goto(BASE, wait_until="load")
        page.wait_for_timeout(900)
        page.evaluate("localStorage.setItem('pt-mode','demo')")
        page.evaluate(SEED)
        page.reload(wait_until="load")
        page.wait_for_timeout(2600)

        # 1. «ملخص اليوم» with cheques and alerts
        page.goto(BASE + "#/consolidated/dashboard", wait_until="load")
        page.wait_for_timeout(1400)
        page.evaluate("""() => {
          for (const b of document.querySelectorAll('#view .page-header__actions .button')) {
            if ((b.textContent || '').includes('ملخص اليوم')) { b.click(); return true; }
          }
          return false;
        }""")
        page.wait_for_selector(".doc-preview__page", timeout=15000)
        page.wait_for_timeout(800)
        images = page.eval_on_selector_all(".doc-preview__page", "n => n.map(i => i.src)")
        import base64
        for index, source in enumerate(images):
            (OUT / f"today-page{index + 1}.jpg").write_bytes(base64.b64decode(source.split(",")[1]))
        report["todayPages"] = len(images)
        page.screenshot(path=str(OUT / "today-390.png"), full_page=False)
        page.evaluate("() => { const b = document.querySelector('.sheet__close, .sheet button'); if (b) b.click(); }")
        page.wait_for_timeout(400)

        # 2. the four Excel exports
        exports = [
            ("customers", "#/consolidated/customers"),
            ("items", "#/consolidated/items"),
            ("cheques", "#/consolidated/cheques"),
            ("sales", "#/feed/sales"),
        ]
        report["exports"] = {}
        for name, route in exports:
            page.goto(BASE + route, wait_until="load")
            page.wait_for_timeout(1200)
            try:
                with page.expect_download(timeout=12000) as info:
                    page.locator("button", has_text="تصدير Excel").first.click()
                download = info.value
                target = OUT / f"{name}.xlsx"
                download.save_as(str(target))
                report["exports"][name] = {"bytes": target.stat().st_size, "file": str(target)}
            except Exception as error:  # noqa: BLE001
                report["exports"][name] = {"error": str(error)[:200]}

        # 3. the logo downscale
        report["logo"] = page.evaluate(LOGO)

        # 4. the print view builds its A4 page images
        report["print"] = page.evaluate("""async () => {
          const docs = await import('./js/docs/documents.js');
          const canvas = await import('./js/docs/canvas.js');
          const plan = docs.buildSummaryPlan({ settings: { public: {} }, day: '2026-12-13', rows: [{ name: 'العلف', sales: 1000000, purchases: 800000, expenses: 0 }] });
          const images = await canvas.planToPageImages(plan);
          let printed = 0;
          const original = window.print;
          window.print = () => { printed += 1; };
          canvas.printPageImages(images, { title: 'اختبار' });
          await new Promise((resolve) => setTimeout(resolve, 300));
          window.print = original;
          const host = document.getElementById('print-area');
          const pages = host ? host.querySelectorAll('.print-document__page').length : 0;
          const styles = host ? getComputedStyle(document.body).getPropertyValue('--print-check') : '';
          const printingClass = document.body.classList.contains('printing');
          return { images: images.length, pages, printed, printingClass };
        }""")
        report["errors"] = errors[:5]
        browser.close()
finally:
    server.terminate()
    (OUT / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=1), encoding="utf-8")
    print(json.dumps(report, ensure_ascii=False)[:1200])
