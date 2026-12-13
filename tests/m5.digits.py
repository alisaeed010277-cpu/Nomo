"""Proof for the owner's decision: Western digits everywhere, separators included."""
import base64, json, subprocess, sys, time
from playwright.sync_api import sync_playwright

PORT = 4291; CHROME = "/usr/bin/google-chrome"; BASE = f"http://localhost:{PORT}/index.html"
OUT = "/downloads/m5-digits"
ARABIC = '٠١٢٣٤٥٦٧٨٩'
report = {}
srv = subprocess.Popen([sys.executable, "-m", "http.server", str(PORT), "--directory", "/tmp/nomo-base"],
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
time.sleep(1.2)
def has_arabic(text):
    return any(ch in ARABIC for ch in text or '')
try:
    with sync_playwright() as p:
        b = p.chromium.launch(executable_path=CHROME, args=["--no-sandbox", "--disable-dev-shm-usage"])
        ctx = b.new_context(viewport={"width": 390, "height": 844}, locale="ar-EG", accept_downloads=True)
        pg = ctx.new_page()
        pg.goto(BASE, wait_until="load"); pg.wait_for_timeout(700)
        pg.evaluate("localStorage.setItem('pt-mode','demo')"); pg.reload(wait_until="load"); pg.wait_for_timeout(7000)
        screens = [
            ("لوحة المجمّع", "#/consolidated/dashboard"),
            ("الخزنة", "#/consolidated/accounts"),
            ("التقارير", "#/consolidated/reports"),
            ("فحص سلامة البيانات", "#/consolidated/integrity"),
            ("قائمة المبيعات", "#/feed/sales"),
            ("الأصناف", "#/feed/items"),
            ("العملاء", "#/feed/customers"),
        ]
        report["screens"] = {}
        for name, hash_ in screens:
            pg.evaluate(f"() => {{ location.hash = '{hash_}'; }}"); pg.wait_for_timeout(2200)
            text = pg.evaluate("() => document.getElementById('view').innerText")
            sample = [line for line in text.split('\n') if any(c.isdigit() or c in ARABIC for c in line)][:6]
            report["screens"][name] = {"arabicDigits": has_arabic(text), "sample": sample}
        pg.screenshot(path=f"{OUT}/dashboard-390.png")
        # the income statement inside the reports screen
        pg.evaluate("() => { location.hash = '#/consolidated/reports'; }"); pg.wait_for_timeout(1800)
        pg.evaluate("""() => { const b=[...document.querySelectorAll('#view button')].find(n=>n.innerText.includes('قائمة الدخل')); if(b) b.click(); }""")
        pg.wait_for_timeout(1800)
        text = pg.evaluate("() => document.getElementById('view').innerText")
        report["screens"]["قائمة الدخل"] = {"arabicDigits": has_arabic(text), "sample": [l for l in text.split('\n') if any(c.isdigit() for c in l)][:6]}
        # a PDF and an Excel file, straight from the app's own writers
        files = pg.evaluate("""async () => {
          const d = await import('./js/docs/documents.js'); const c = await import('./js/docs/canvas.js');
          const x = await import('./js/docs/xlsx.js'); const f = await import('./js/ui/format.js');
          const lines = Array.from({ length: 6 }, (unused, i) => ({ itemId: 'i' + i, qty3: 1000 * (i + 1), unitPrice: 12345 + i * 100, unit: 'شيكارة', index: i }));
          const plan = d.buildInvoicePlan({ document: { id: 'x', type: 'sale', division: 'feed', number: 'FD-S-A-0001', date: '2026-12-14', partyId: 'p', paidNow: 100000, invoiceDiscount: { type: 'amount', value: 0 }, lines },
            party: { name: 'حسن عبد الله' }, items: lines.map((l) => ({ id: l.itemId, division: 'feed', name: 'علف' })), settings: { public: { businessName: 'شركة النيل' } }, balance: { previous: 500000, current: 1234567 } });
          const texts = plan.pages.flatMap((page) => page.ops.filter((op) => op.type === 'text').map((op) => op.text));
          const images = await c.planToPageImages(plan);
          const pdf = c.pagesToPdfBytes(images, { title: 'invoice', createdAt: new Date().toISOString() });
          const rows = lines.map((l, i) => [ 'FD-S-A-' + String(i + 1).padStart(4, '0'), '2026-12-14', 'علف', 12345 + i * 100 ]);
          const book = x.buildWorkbook({ sheets: [{ name: 'المبيعات', columns: [{ label: 'الرقم' }, { label: 'التاريخ' }, { label: 'الصنف' }, { label: 'الإجمالي' }], rows }] });
          return { texts: texts.slice(0, 40), pdf: btoa(String.fromCharCode(...pdf.slice(0, 0))), pdfSize: pdf.length,
                   pdfB64: btoa(Array.from(pdf).map((b) => String.fromCharCode(b)).join('')),
                   xlsxSize: book.length, money: f.money(123456), digits: f.digits('1234') };
        }""")
        report["planHasArabicDigits"] = has_arabic("\n".join(files["texts"]))
        report["planSample"] = [t for t in files["texts"] if any(ch.isdigit() for ch in t)][:8]
        report["money"] = files["money"]; report["digits"] = files["digits"]
        report["pdfSize"] = files["pdfSize"]; report["xlsxSize"] = files["xlsxSize"]
        open(f"{OUT}/invoice.pdf", "wb").write(base64.b64decode(files["pdfB64"]))
        b.close()
finally:
    srv.terminate()
    print(json.dumps(report, ensure_ascii=False, indent=1)[:2600])
