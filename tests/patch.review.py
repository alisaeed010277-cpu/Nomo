"""Reviewer round: sheet guard, payment overflow, today summary, division cash,
balance direction from a clean state, and the one-month chart."""
import json
import pathlib
import subprocess
import sys
import time
from playwright.sync_api import sync_playwright

ROOT = pathlib.Path('/tmp/nomo-base')
OUT = pathlib.Path('/downloads/patch-review')
OUT.mkdir(parents=True, exist_ok=True)
PORT = 4211
CHROME = "/usr/bin/google-chrome"
BASE = f"http://localhost:{PORT}/index.html"

STORE = """async () => {
  const dbmod = await import('./js/db.js');
  const storemod = await import('./js/store.js');
  const raw = await dbmod.openDatabase({ name: 'ptDemo' });
  const access = dbmod.createDbAccess(raw);
  return storemod.createAppStore({ db: access, deviceId: 'demo-device', userId: 'demo-owner' });
}"""

SEED = """async () => {
  const store = await (STORE)();
  const dataset = await store.loadDataset();
  const today = new Date().toISOString().slice(0, 10);
  const item = dataset.items.find((row) => row.division === 'feed' && row.active !== false);
  const account = dataset.accounts.find((row) => row.kind === 'cash');
  const customer = await store.create('parties', { division: 'feed', name: 'عميل اختبار الرصيد', nameNormalized: 'عميل اختبار الرصيد', phone: '', address: '', notes: '', creditLimit: null, isCustomer: true, isSupplier: false, linkGroupId: null });
  const supplier = await store.create('parties', { division: 'feed', name: 'مورد اختبار الرصيد', nameNormalized: 'مورد اختبار الرصيد', phone: '', address: '', notes: '', creditLimit: null, isCustomer: false, isSupplier: true, linkGroupId: null });
  const line = [{ itemId: item.id, qty3: 1000, unitPrice: 50000, unit: item.baseUnit, index: 0 }];
  const sale = await store.createDocument({ type: 'sale', division: 'feed', partyId: customer.id, date: today, dueDate: '', lines: line, invoiceDiscount: { type: 'amount', value: 0 }, paidNow: 0, paidAccountId: null, paidMethod: 'cash', notes: '', sourceDocumentId: null });
  const purchase = await store.createDocument({ type: 'purchase', division: 'feed', partyId: supplier.id, date: today, dueDate: '', lines: line, invoiceDiscount: { type: 'amount', value: 0 }, paidNow: 0, paidAccountId: null, paidMethod: 'cash', notes: '', sourceDocumentId: null });
  const derived = await store.derived();
  return { customerId: customer.id, supplierId: supplier.id, sale: sale.record.number, purchase: purchase.record.number, accountId: account ? account.id : null, balances: { customer: derived.partyBalances.get(customer.id), supplier: derived.partyBalances.get(supplier.id) } };
}"""

PAY = """async ({ customerId, accountId }) => {
  const store = await (STORE)();
  const today = new Date().toISOString().slice(0, 10);
  await store.create('payments', { division: 'feed', partyId: customerId, role: 'customer', direction: 'in', amount: 90000, discount: 0, accountId, method: 'cash', cheque: null, date: today, note: '' });
  const derived = await store.derived();
  return derived.partyBalances.get(customerId) || null;
}"""

# the store factory is inlined into both snippets (no eval of a python string inside the page)
def with_store(snippet):
    return snippet.replace('await (STORE)();', """await (async () => {
    const dbmod = await import('./js/db.js');
    const storemod = await import('./js/store.js');
    const raw = await dbmod.openDatabase({ name: 'ptDemo' });
    const access = dbmod.createDbAccess(raw);
    return storemod.createAppStore({ db: access, deviceId: 'demo-device', userId: 'demo-owner' });
  })();""")

SEED = with_store(SEED)
PAY = with_store(PAY)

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
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.goto(BASE, wait_until="load")
        page.wait_for_timeout(700)
        page.evaluate("localStorage.setItem('pt-mode','demo')")
        page.reload(wait_until="load")
        page.wait_for_timeout(7000)

        report["seeded"] = page.evaluate(SEED)
        page.goto(BASE + "#/feed/customers", wait_until="load")
        page.wait_for_timeout(1600)
        find_row = """(name) => {
          const row = [...document.querySelectorAll('#view .list-row, #view tbody tr')].find((node) => node.innerText.includes(name));
          return row ? row.innerText.replace(/\\n/g, ' | ') : 'not found';
        }"""
        report["customerOwes500"] = page.evaluate(find_row, "عميل اختبار الرصيد")
        page.screenshot(path=str(OUT / "customer-owes-390.png"))

        page.goto(BASE + "#/feed/dashboard", wait_until="load")
        page.wait_for_timeout(1800)
        report["feedDashboard"] = page.evaluate("() => document.getElementById('view').innerText.replace(/\\n/g,' | ').slice(0, 420)")
        page.goto(BASE + "#/chicks/dashboard", wait_until="load")
        page.wait_for_timeout(1800)
        report["chicksDashboard"] = page.evaluate("() => document.getElementById('view').innerText.replace(/\\n/g,' | ').slice(0, 420)")

        page.goto(BASE + "#/feed/reports", wait_until="load")
        page.wait_for_timeout(1500)
        page.evaluate("""() => {
          const head = [...document.querySelectorAll('#view button')].find((n) => n.innerText.includes('ملخص اليوم'));
          if (head) head.click();
        }""")
        page.wait_for_timeout(1500)
        report["todaySummary"] = page.evaluate("() => document.getElementById('view').innerText.replace(/\\n/g,' | ').slice(0, 700)")
        report["periodSelectorVisible"] = page.evaluate("() => Boolean(document.querySelector('#view .segmented'))")
        page.screenshot(path=str(OUT / "today-summary-390.png"))

        page.goto(BASE + "#/feed/payments", wait_until="load")
        page.wait_for_timeout(1600)
        page.evaluate("""() => { const b = [...document.querySelectorAll('#view button')].find((n) => n.innerText.trim() === 'سند جديد'); if (b) b.click(); }""")
        page.wait_for_timeout(1200)
        report["segmented"] = page.evaluate("""() => [...document.querySelectorAll('.sheet .segmented')].map((node) => ({
          clientWidth: node.clientWidth,
          scrollWidth: node.scrollWidth,
          items: [...node.children].map((item) => { const r = item.getBoundingClientRect(); return { label: item.innerText.trim(), left: Math.round(r.left), right: Math.round(r.right) }; }),
        }))""")
        page.screenshot(path=str(OUT / "payment-sheet-390.png"))
        page.keyboard.press("Escape")
        page.wait_for_timeout(600)

        page.goto(BASE + "#/feed/sales", wait_until="load")
        page.wait_for_timeout(1600)
        page.evaluate("""() => { const b = [...document.querySelectorAll('#view button')].find((n) => n.innerText.trim().includes('فاتورة مبيعات جديدة')); if (b) b.click(); }""")
        page.wait_for_timeout(1200)
        page.evaluate("() => { location.hash = '#/feed/items'; }")
        page.wait_for_timeout(1300)
        report["cleanSheetAfterNav"] = {
            "hash": page.evaluate("() => location.hash"),
            "sheets": page.evaluate("() => document.querySelectorAll('.sheet').length"),
            "heading": page.evaluate("() => { const h = document.querySelector('#view h1, #view .page-header__title'); return h ? h.innerText : ''; }"),
        }
        page.goto(BASE + "#/feed/sales", wait_until="load")
        page.wait_for_timeout(1500)
        page.evaluate("""() => { const b = [...document.querySelectorAll('#view button')].find((n) => n.innerText.trim().includes('فاتورة مبيعات جديدة')); if (b) b.click(); }""")
        page.wait_for_timeout(1200)
        page.evaluate("() => { const input = document.querySelector('.sheet textarea, .sheet input'); if (input) { input.value = 'ملاحظة'; input.dispatchEvent(new Event('input', { bubbles: true })); } }")
        page.wait_for_timeout(400)
        page.evaluate("() => { location.hash = '#/feed/items'; }")
        page.wait_for_timeout(1300)
        report["dirtySheetAfterNav"] = {
            "hash": page.evaluate("() => location.hash"),
            "sheets": page.evaluate("() => document.querySelectorAll('.sheet').length"),
            "toast": page.evaluate("() => { const t = document.querySelector('.toast'); return t ? t.innerText : ''; }"),
        }
        page.screenshot(path=str(OUT / "dirty-guard-390.png"))
        page.keyboard.press("Escape")
        page.wait_for_timeout(600)

        page.goto(BASE + "#/feed/dashboard", wait_until="load")
        page.wait_for_timeout(1800)
        report["chart"] = page.evaluate("""() => {
          const svg = document.querySelector('#view .chart');
          if (!svg) return 'no chart';
          return {
            values: [...svg.querySelectorAll('.chart__value')].map((n) => n.textContent),
            max: svg.querySelector('.chart__label--max') ? svg.querySelector('.chart__label--max').textContent : '',
            bars: svg.querySelectorAll('.chart__bar').length,
            line: svg.querySelectorAll('.chart__line').length,
          };
        }""")
        page.screenshot(path=str(OUT / "chart-390.png"))
        page.set_viewport_size({"width": 1440, "height": 900})
        page.wait_for_timeout(900)
        page.screenshot(path=str(OUT / "chart-1440.png"))

        report["afterPayment"] = page.evaluate(PAY, {"customerId": report["seeded"]["customerId"], "accountId": report["seeded"]["accountId"]})
        page.goto(BASE + "#/feed/customers", wait_until="load")
        page.wait_for_timeout(1600)
        report["customerInCredit400"] = page.evaluate(find_row, "عميل اختبار الرصيد")
        page.goto(BASE + "#/feed/suppliers", wait_until="load")
        page.wait_for_timeout(1500)
        report["supplierOwed500"] = page.evaluate(find_row, "مورد اختبار الرصيد")
        report["errors"] = errors[:6]
        browser.close()
finally:
    server.terminate()
    (OUT / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=1), encoding="utf-8")
    print(json.dumps(report, ensure_ascii=False, indent=1)[:4500])
