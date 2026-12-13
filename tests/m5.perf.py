"""M5.3 performance. Stages: python3 tests/m5.perf.py base|bulk|measure
A persistent Chromium profile keeps the generated database between runs."""
import json, pathlib, subprocess, sys, time
from playwright.sync_api import sync_playwright

ROOT = pathlib.Path('/tmp/nomo-base')
OUT = pathlib.Path('/downloads/m5-perf'); OUT.mkdir(parents=True, exist_ok=True)
PROFILE = '/tmp/perf-profile'
PORT = 4261; CHROME = "/usr/bin/google-chrome"
BASE = f"http://localhost:{PORT}/index.html"
STAGE = sys.argv[1] if len(sys.argv) > 1 else 'measure'

STORE = """async () => {
  const dbmod = await import('./js/db.js'); const storemod = await import('./js/store.js');
  const raw = await dbmod.openDatabase({ name: 'ptApp' }); const access = dbmod.createDbAccess(raw);
  return { store: storemod.createAppStore({ db: access, deviceId: 'perf-device', userId: 'perf-owner' }), dbmod, access };
}"""

BASE_DATA = """async () => {
  const { store, access } = await (STORE)();
  await store.ensureMeta();
  const divisions = ['chicks', 'feed', 'meds'];
  const now = new Date().toISOString();
  const before = await store.counts();
  const party0 = await store.create('parties', { division: 'feed', name: 'طرف 0', nameNormalized: 'طرف 0', phone: '01000000000', address: '', notes: '', creditLimit: 5000000, isCustomer: true, isSupplier: true, linkGroupId: null });
  const item0 = await store.create('items', { division: 'feed', name: 'صنف 0', baseUnit: 'شيكارة', salePrice: 10000, cost: 8000, minStock: 10, tracksStock: true, active: true, attributes: {}, units: [] });
  const partyShape = { ...party0 }; const itemShape = { ...item0 };
  const t0 = performance.now();
  let p = before.parties || 0;
  while (p < 3000) {
    const rows = [];
    for (let k = 0; k < 500 && p < 3000; k += 1, p += 1) {
      rows.push({ ...partyShape, id: crypto.randomUUID(), division: divisions[p % 3], name: `طرف ${p}`, nameNormalized: `طرف ${p}`,
        phone: `010${10000000 + p}`, isCustomer: p % 2 === 0, isSupplier: p % 2 === 1, rev: 1, createdAt: now, updatedAt: now, deletedAt: null });
    }
    await access.tx(['parties'], 'readwrite', async (tx) => { for (const row of rows) await tx.put('parties', row); });
  }
  let it = before.items || 0;
  while (it < 1500) {
    const rows = [];
    for (let k = 0; k < 500 && it < 1500; k += 1, it += 1) {
      rows.push({ ...itemShape, id: crypto.randomUUID(), division: divisions[it % 3], name: `صنف ${it}`, rev: 1, createdAt: now, updatedAt: now, deletedAt: null });
    }
    await access.tx(['items'], 'readwrite', async (tx) => { for (const row of rows) await tx.put('items', row); });
  }
  const t1 = performance.now();
  const ds = await store.loadDataset();
  const item = ds.items[0];
  const party = ds.parties.find((row) => row.division === item.division && row.isCustomer) || ds.parties[0];
  const made = await store.createDocument({ type: 'sale', division: item.division, partyId: party.id, date: '2026-01-05',
    dueDate: '', sourceDocumentId: null, lines: [{ itemId: item.id, qty3: 1000, unitPrice: 50000, unit: item.baseUnit, index: 0 }],
    invoiceDiscount: { type: 'amount', value: 0 }, paidNow: 0, paidAccountId: null, paidMethod: 'cash', notes: '' });
  return { baseMs: Math.round(t1 - t0), counts: await store.counts(), shape: made.record };
}"""

BULK = """async (shape) => {
  const { store, access } = await (STORE)();
  const ds = await store.loadDataset();
  const divisions = ['chicks', 'feed', 'meds'];
  const byDivision = {};
  for (const division of ['chicks', 'feed', 'meds']) {
    byDivision[division] = {
      customers: ds.parties.filter((row) => row.division === division && row.isCustomer),
      suppliers: ds.parties.filter((row) => row.division === division && row.isSupplier),
      items: ds.items.filter((row) => row.division === division),
    };
  }
  const before = await store.counts();
  const have = before.documents || 0;
  const target = 10000;
  const day = (n) => new Date(Date.UTC(2023, 11, 1) + n * 86400000).toISOString().slice(0, 10);
  const now = new Date().toISOString();
  let made = have;
  const t0 = performance.now();
  while (made < target) {
    const batch = [];
    for (let k = 0; k < 200 && made < target; k += 1, made += 1) {
      const i = made;
      const division = divisions[i % 3];
      const pool = byDivision[division];
      const type = i % 17 === 0 ? 'saleReturn' : i % 11 === 0 ? 'purchase' : 'sale';
      const item = pool.items[i % pool.items.length];
      const party = (type === 'purchase' ? pool.suppliers : pool.customers)[i % Math.max(1, (type === 'purchase' ? pool.suppliers : pool.customers).length)];
      batch.push({ ...shape, id: crypto.randomUUID(), type, division, partyId: party.id,
        date: day(i % 1095), number: `PF-${i}`, rev: 1, createdAt: now, updatedAt: now, deletedAt: null,
        lines: [{ itemId: item.id, qty3: 1000 * (1 + (i % 5)), unitPrice: 9000 + (i % 900), unit: item.baseUnit, index: 0 }] });
    }
    await access.tx(['documents'], 'readwrite', async (tx) => { for (const row of batch) await tx.put('documents', row); });
  }
  const t1 = performance.now();
  return { documentsMs: Math.round(t1 - t0), counts: await store.counts() };
}"""

def with_store(snippet):
    return snippet.replace('await (STORE)();', """await (async () => {
    const dbmod = await import('./js/db.js'); const storemod = await import('./js/store.js');
    const raw = await dbmod.openDatabase({ name: 'ptApp' }); const access = dbmod.createDbAccess(raw);
    return { store: storemod.createAppStore({ db: access, deviceId: 'perf-device', userId: 'perf-owner' }), dbmod, access };
  })();""")

PAYMENTS = """async () => {
  const { store } = await (STORE)();
  const ds = await store.loadDataset();
  const before = await store.counts();
  const cash = ds.accounts.find((row) => row.kind === 'cash') || ds.accounts[0];
  const day = (n) => new Date(Date.UTC(2023, 11, 1) + n * 86400000).toISOString().slice(0, 10);
  let made = before.payments || 0;
  const t0 = performance.now();
  while (made < 3000) {
    const jobs = [];
    for (let k = 0; k < 100 && made < 3000; k += 1, made += 1) {
      const division = ['chicks', 'feed', 'meds'][made % 3];
      const pool = ds.parties.filter((row) => row.division === division && row.isCustomer);
      const isCheque = made % 6 === 0;
      jobs.push(store.create('payments', { division, partyId: pool[made % pool.length].id, role: 'customer', direction: 'in',
        amount: 50000, discount: 0, accountId: isCheque ? null : cash.id, method: isCheque ? 'cheque' : 'cash',
        cheque: isCheque ? { number: String(100000 + made), bankName: 'بنك', dueDate: day(made % 1095), status: made % 12 === 0 ? 'cleared' : 'pending', statusDate: made % 12 === 0 ? day(made % 1095) : null, clearedAccountId: null } : null,
        date: day(made % 1095), note: '' }));
    }
    await Promise.all(jobs);
  }
  return { paymentsMs: Math.round(performance.now() - t0), counts: await store.counts() };
}"""

MEASURE = """async () => {
  const out = {};
  const t = async (label, fn) => { const start = performance.now(); const value = await fn(); out[label] = Math.round(performance.now() - start); return value; };
  const store = (await (async () => {
    const dbmod = await import('./js/db.js'); const storemod = await import('./js/store.js');
    const raw = await dbmod.openDatabase({ name: 'ptApp' }); const access = dbmod.createDbAccess(raw);
    return storemod.createAppStore({ db: access, deviceId: 'perf-device', userId: 'perf-owner' });
  })());
  const dataset = await t('loadDataset', () => store.loadDataset());
  out.counts = { documents: dataset.documents.length, parties: dataset.parties.length, items: dataset.items.length };
  await t('derivedRebuild', () => store.derived());
  out.heapMB = Math.round((performance.memory ? performance.memory.usedJSHeapSize : 0) / 1048576);
  // the biggest customer: a statement with hundreds of rows
  const perParty = new Map();
  for (const doc of dataset.documents) perParty.set(doc.partyId, (perParty.get(doc.partyId) || 0) + 1);
  const busiest = [...perParty.entries()].sort((a, b) => b[1] - a[1])[0];
  out.busiestPartyRows = busiest[1];
  const party = dataset.parties.find((row) => row.id === busiest[0]);
  const docs = await import('./js/docs/documents.js');
  const canvas = await import('./js/docs/canvas.js');
  const settings = { public: { businessName: 'شركة النيل' } };
  const movements = dataset.documents.filter((doc) => doc.partyId === party.id).slice(0, 200).map((doc, index) => ({
    date: doc.date, label: 'فاتورة مبيعات', reference: doc.number, debit: 50000 * (index + 1), credit: 0, balance: 50000 * (index + 1),
  }));
  await t('pdfStatement200', async () => {
    const plan = docs.buildStatementPlan({ party, movements, settings, period: '2023 - 2026', opening: 0, closing: 0 });
    const images = await canvas.planToPageImages(plan);
    const bytes = canvas.pagesToPdfBytes(images, { title: 'statement', createdAt: new Date().toISOString() });
    out.pdfStatement = { pages: images.length, bytes: bytes.length };
  });
  await t('pdfInvoice60', async () => {
    const lines = Array.from({ length: 60 }, (unused, index) => ({ itemId: 'i', qty3: 1000 * (index + 1), unitPrice: 10000 + index, unit: 'شيكارة', index }));
    const plan = docs.buildInvoicePlan({ document: { id: 'x', type: 'sale', division: 'feed', number: 'FD-S-A-0001', date: '2026-12-14', partyId: party.id, paidNow: 0, invoiceDiscount: { type: 'amount', value: 0 }, lines }, party, items: dataset.items.slice(0, 60), settings, balance: { previous: 0, current: 100000 } });
    const images = await canvas.planToPageImages(plan);
    const bytes = canvas.pagesToPdfBytes(images, { title: 'invoice', createdAt: new Date().toISOString() });
    out.pdfInvoice = { pages: images.length, bytes: bytes.length };
  });
  await t('xlsxSales', async () => {
    const xlsx = await import('./js/docs/xlsx.js');
    const rows = dataset.documents.slice(0, 5000).map((doc) => [doc.number, doc.date, doc.division, 50000]);
    const bytes = xlsx.buildWorkbook({ sheets: [{ name: 'المبيعات', columns: [{ label: 'الرقم' }, { label: 'التاريخ' }, { label: 'القسم' }, { label: 'الإجمالي' }], rows }] });
    out.xlsxBytes = bytes.length;
  });
  return out;
}"""

report = {}
cdp = None
srv = subprocess.Popen([sys.executable, "-m", "http.server", str(PORT), "--directory", str(ROOT)],
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
time.sleep(1.2)
try:
    with sync_playwright() as p:
        ctx = p.chromium.launch_persistent_context(PROFILE, executable_path=CHROME,
                                                   args=["--no-sandbox", "--disable-dev-shm-usage"],
                                                   viewport={"width": 1440, "height": 900}, locale="ar-EG")
        pg = ctx.pages[0] if ctx.pages else ctx.new_page()
        cdp = ctx.new_cdp_session(pg)
        cdp.send("Emulation.setCPUThrottlingRate", {"rate": 4})
        nav_start = time.time()
        pg.goto(BASE, wait_until="load")
        pg.wait_for_selector("#view .launcher, #view .page-header", timeout=60000)
        report["coldStartMs"] = round((time.time() - nav_start) * 1000)
        if STAGE == 'ui':
            ui = {"coldStartMs": report["coldStartMs"]}
            t0 = time.time(); pg.evaluate("() => { location.hash = '#/feed/dashboard'; }")
            pg.wait_for_selector("#view .kpi", timeout=60000); ui["divisionHomeMs"] = round((time.time() - t0) * 1000)
            t0 = time.time(); pg.evaluate("() => { location.hash = '#/feed/sales'; }")
            pg.wait_for_selector("#view table tbody tr", timeout=60000); ui["salesListMs"] = round((time.time() - t0) * 1000)
            t0 = time.time()
            pg.evaluate("""() => { const b=[...document.querySelectorAll('#view button')].find(n=>n.innerText.includes('فاتورة مبيعات جديدة')); if(b) b.click(); }""")
            pg.wait_for_selector(".sheet", timeout=60000); ui["invoiceSheetMs"] = round((time.time() - t0) * 1000)
            pg.keyboard.press("Escape"); pg.wait_for_timeout(500)
            t0 = time.time()
            pg.evaluate("""() => { const s=document.querySelector('#view input[type=search], #view .search input, #view input'); if(s){ s.focus(); s.value='طرف 7'; s.dispatchEvent(new Event('input',{bubbles:true})); } }""")
            pg.wait_for_timeout(1200); ui["searchMs"] = round((time.time() - t0) * 1000)
            t0 = time.time(); pg.evaluate("() => { location.hash = '#/consolidated/reports'; }")
            pg.wait_for_selector("#view button", timeout=60000); ui["reportsScreenMs"] = round((time.time() - t0) * 1000)
            t0 = time.time()
            pg.evaluate("""() => { const b=[...document.querySelectorAll('#view button')].find(n=>n.innerText.includes('المبيعات حسب الفترة')); if(b) b.click(); }""")
            pg.wait_for_timeout(2500); ui["salesReportMs"] = round((time.time() - t0) * 1000)
            ui["heapMB"] = pg.evaluate("() => Math.round((performance.memory?performance.memory.usedJSHeapSize:0)/1048576)")
            report["ui"] = ui
        if STAGE == 'base':
            report = pg.evaluate(with_store(BASE_DATA))
            (OUT / "shape.json").write_text(json.dumps(report.get("shape"), ensure_ascii=False, indent=1), encoding="utf-8")
        elif STAGE == 'measure':
            report = pg.evaluate(MEASURE)
        elif STAGE == 'payments':
            report = pg.evaluate(with_store(PAYMENTS))
        elif STAGE == 'bulk':
            shape = json.loads((OUT / "shape.json").read_text(encoding="utf-8"))
            report = pg.evaluate(with_store(BULK), shape)
        elif STAGE == 'counts':
            report = pg.evaluate("""async () => { const b=await import('./js/db.js'); const raw=await b.openDatabase({name:'ptApp'}); const a=b.createDbAccess(raw);
              const s=(await import('./js/store.js')).createAppStore({db:a,deviceId:'x',userId:'y'}); return s.counts(); }""")
        ctx.close()
finally:
    srv.terminate()
    (OUT / f"{STAGE}.json").write_text(json.dumps(report, ensure_ascii=False, indent=1), encoding="utf-8")
    print(json.dumps({k: v for k, v in report.items() if k != 'shape'}, ensure_ascii=False)[:600])
