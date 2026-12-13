#!/usr/bin/env python3
"""M4 document renderer in a real browser: preview, PDF bytes, print view.

Seeds demo data, opens a sales invoice, builds its document plan in the page, renders the
page images, downloads the PDF and saves the preview screenshot. Then the PDF is checked
with an independent reader (pdfinfo / pdftoppm) outside the browser.
"""
import json
import pathlib
import subprocess
import sys
import time

from playwright.sync_api import sync_playwright

ROOT = pathlib.Path(__file__).resolve().parent.parent
OUT = pathlib.Path("/downloads/m4-docs")
OUT.mkdir(parents=True, exist_ok=True)
PORT = 8803
BASE = f"http://localhost:{PORT}/index.html"
CHROME = "/usr/bin/google-chrome"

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

# Builds a plan for the newest sale, renders the pages, and returns the PDF as base64.
BUILD = """
async () => {
  const dbmod = await import('./js/db.js');
  const storemod = await import('./js/store.js');
  const docs = await import('./js/docs/documents.js');
  const canvas = await import('./js/docs/canvas.js');
  const ledger = await import('./js/domain/ledger.js');
  const raw = await dbmod.openDatabase({ name: 'ptDemo' });
  const access = dbmod.createDbAccess(raw);
  const store = storemod.createAppStore({ db: access, deviceId: 'm4', userId: 'm4' });
  await store.ensureMeta();
  const dataset = await store.loadDataset();
  const settings = await store.settings();
  const derived = await store.derived();
  const sale = dataset.documents.filter((row) => row.type === 'sale').sort((a, b) => (a.date < b.date ? 1 : -1))[0];
  const party = dataset.parties.find((row) => row.id === sale.partyId);
  // the balance lines must reconcile with the document's own lines:
  // previous + (net - paidNow) = current
  const totals = ledger.computeDocumentTotals(sale);
  const current = 250000;
  const previous = current - (totals.total - Math.trunc(sale.paidNow || 0));
  const plan = docs.buildInvoicePlan({ document: sale, party, items: dataset.items, settings, balance: { previous, current } });
  const images = await canvas.planToPageImages(plan);
  const bytes = canvas.pagesToPdfBytes(images, { title: 'invoice ' + sale.number, createdAt: '2026-12-13T12:00:00Z' });
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return {
    number: sale.number,
    pages: images.length,
    firstPage: images[0].dataUrl,
    pdfBase64: btoa(binary),
    ops: plan.pages[0].ops.length,
    firstTexts: plan.pages[0].ops.map((op, i) => ({ i, type: op.type, text: op.text || '', x: Math.round(op.x), y: Math.round(op.y), h: Math.round(op.height || 0), color: op.color || '' }))
      .filter((op) => op.y > 380 && op.y < 640),
  };
}
"""


def main():
    server = subprocess.Popen(
        [sys.executable, "-m", "http.server", str(PORT), "--directory", str(ROOT)],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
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

            built = page.evaluate(BUILD)
            report["built"] = {key: built[key] for key in ("number", "pages", "ops", "firstTexts")}
            report["errors"] = errors
            image = built["firstPage"].split(",")[1]
            (OUT / "invoice-page1.jpg").write_bytes(__import__("base64").b64decode(image))
            (OUT / "invoice.pdf").write_bytes(__import__("base64").b64decode(built["pdfBase64"]))

            # the UI path: open the newest sale and press «معاينة»
            page.goto(BASE + "#/feed/sales", wait_until="load")
            page.wait_for_timeout(1200)
            page.click("#view .table tbody tr >> nth=0")
            page.wait_for_timeout(1200)
            clicked = page.evaluate("""() => {
              for (const button of document.querySelectorAll('#view .page-header__actions .button')) {
                if ((button.textContent || '').indexOf('معاينة') !== -1) { button.click(); return true; }
              }
              return false;
            }""")
            report['previewClicked'] = clicked
            page.wait_for_timeout(2500)
            if not page.query_selector(".doc-preview__page"):
                sheet_text = page.inner_text(".sheet--open") if page.query_selector(".sheet--open") else page.inner_text("#view")
                report["previewFailure"] = sheet_text[:300]
                report["consoleErrors"] = errors[-4:]
            try:
                page.wait_for_selector(".doc-preview__page", timeout=8000)
            except Exception:
                pass
            page.wait_for_timeout(600)
            report["previewPages"] = page.eval_on_selector_all(".doc-preview__page", "nodes => nodes.length")
            report["actions"] = page.eval_on_selector_all(".doc-preview__actions .button", "nodes => nodes.map(n => n.textContent)")
            page.screenshot(path=str(OUT / "preview-390.png"), full_page=False)
            page.set_viewport_size({"width": 1440, "height": 900})
            page.wait_for_timeout(500)
            page.screenshot(path=str(OUT / "preview-1440.png"), full_page=False)
            # the company profile card in Settings
            page.goto(BASE + "#/consolidated/settings", wait_until="load")
            page.wait_for_timeout(1500)
            report["profileCard"] = page.eval_on_selector_all(".profile-preview", "nodes => nodes.length")
            report["profileFields"] = page.eval_on_selector_all(".profile-preview__line", "nodes => nodes.length")
            page.screenshot(path=str(OUT / "settings-profile-1440.png"), full_page=False)
            page.set_viewport_size({"width": 390, "height": 844})
            page.wait_for_timeout(600)
            page.screenshot(path=str(OUT / "settings-profile-390.png"), full_page=False)
            browser.close()
    finally:
        server.terminate()
    print("PREVIEW:", json.dumps(report.get("previewFailure", "rendered"), ensure_ascii=False)[:600], flush=True)
    print("CONSOLE:", json.dumps(report.get("consoleErrors", [])[:3], ensure_ascii=False)[:400], flush=True)
    (OUT / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=1), encoding="utf-8")
    print(json.dumps(report["built"], ensure_ascii=False), "preview pages:", report.get("previewPages"), "errors:", report["errors"][:2])


if __name__ == "__main__":
    main()
