#!/usr/bin/env python3
"""M3 real-browser verification of the two flows the first pass could not drive:
a medicine purchase with a month/year expiry (setting ON and OFF, then FEFO consumption)
and the full cheque lifecycle with its effect on the party balance and the treasury.

Everything is typed into the actual screens. Values are read back from the app's own
derived data (store.derived()) so the assertions are the app's numbers, not mine.

Usage: python3 tests/m3.flows.py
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
PORT = 8797
BASE = f"http://localhost:{PORT}/index.html"
CHROME = "/usr/bin/google-chrome"

results = []


def check(name, ok, detail=""):
    results.append({"check": name, "ok": bool(ok), "detail": detail})
    print(("PASS " if ok else "FAIL ") + name + (f" :: {detail}" if detail else ""), flush=True)


SETUP_JS = """
async () => {
  const demo = await import('./js/demo.js');
  const dbmod = await import('./js/db.js');
  const storemod = await import('./js/store.js');
  const raw = await dbmod.openDatabase({ name: 'ptDemo' });
  const access = dbmod.createDbAccess(raw);
  const store = storemod.createAppStore({ db: access, deviceId: 'm3f', userId: 'm3f' });
  await store.ensureMeta();
  if (await store.isEmpty()) await demo.generateDemoData(store);
  return true;
}
"""

# Creates a deterministic medicine item and returns its id (setup only, the flows below are UI).
MAKE_ITEM_JS = """
async () => {
  const dbmod = await import('./js/db.js');
  const storemod = await import('./js/store.js');
  const raw = await dbmod.openDatabase({ name: 'ptDemo' });
  const access = dbmod.createDbAccess(raw);
  const store = storemod.createAppStore({ db: access, deviceId: 'm3f', userId: 'm3f' });
  await store.ensureMeta();
  const items = await store.list('items');
  const found = items.find((row) => row.name === 'دواء اختبار الصلاحية');
  if (found) return found.id;
  const created = await store.create('items', {
    division: 'meds', name: 'دواء اختبار الصلاحية', nameNormalized: 'دواء اختبار الصلاحية',
    baseUnit: 'عبوة', altUnits: [], defaultSalePrice: 20000, defaultCost: 10000,
    minStock: 0, tracksStock: true, active: true,
    attrs: { packSize: 250, packUnit: 'مل' },
  });
  return created.id;
}
"""

STATE_JS = """
async (itemId) => {
  const dbmod = await import('./js/db.js');
  const storemod = await import('./js/store.js');
  const stock = await import('./js/domain/stock.js');
  const raw = await dbmod.openDatabase({ name: 'ptDemo' });
  const access = dbmod.createDbAccess(raw);
  const store = storemod.createAppStore({ db: access, deviceId: 'm3f', userId: 'm3f' });
  await store.ensureMeta();
  const derived = await store.derived();
  const dataset = await store.loadDataset();
  const accounts = {};
  for (const [id, entry] of derived.accountBalances.accounts) accounts[id] = entry.balance;
  const parties = {};
  for (const [id, entry] of derived.partyBalances) parties[id] = { customer: entry.customer, supplier: entry.supplier };
  const buckets = itemId ? stock.expiryRows(derived.stock.expiry, itemId) : [];
  return {
    accounts,
    parties,
    buckets,
    chequeMode: derived.chequeBalanceAt,
    cheques: dataset.payments.filter((row) => row.method === 'cheque').map((row) => ({ id: row.id, partyId: row.partyId, amount: row.amount, status: row.cheque.status, date: row.date, dueDate: row.cheque.dueDate })),
    partiesList: dataset.parties.filter((row) => row.division === 'feed' && row.isCustomer).map((row) => ({ id: row.id, name: row.name })),
    items: dataset.items.filter((row) => row.division === 'meds').map((row) => ({ id: row.id, name: row.name })),
  };
}
"""

SET_SETTING_JS = """
async (patch) => {
  const dbmod = await import('./js/db.js');
  const storemod = await import('./js/store.js');
  const raw = await dbmod.openDatabase({ name: 'ptDemo' });
  const access = dbmod.createDbAccess(raw);
  const store = storemod.createAppStore({ db: access, deviceId: 'm3f', userId: 'm3f' });
  await store.ensureMeta();
  await store.saveSettings('private', patch);
  return (await store.settings()).private;
}
"""


def field_by_label(page, label):
    """The input inside the sheet field whose label matches exactly."""
    return page.evaluate_handle(
        """(label) => {
          for (const field of document.querySelectorAll('.sheet .field')) {
            const name = (field.querySelector('.field__label') || {}).textContent || '';
            if (name.trim() === label) return field;
          }
          return null;
        }""",
        label,
    )


def fill_label(page, label, value, index=0):
    handle = page.evaluate_handle(
        """([label, index]) => {
          const fields = [...document.querySelectorAll('.sheet .field')].filter(
            (field) => ((field.querySelector('.field__label') || {}).textContent || '').trim() === label);
          const field = fields[index];
          if (!field) return null;
          return field.querySelector('input, textarea');
        }""",
        [label, index],
    )
    element = handle.as_element()
    if element is None:
        raise RuntimeError(f"no field labelled {label}[{index}]")
    element.fill(value)
    element.dispatch_event("input")
    page.wait_for_timeout(120)
    return element


def pick(page, label, row=0, index=0):
    """Opens the searchable picker inside the field with this label and picks a row."""
    button = page.evaluate_handle(
        """([label, index]) => {
          const fields = [...document.querySelectorAll('.sheet .field')].filter(
            (field) => ((field.querySelector('.field__label') || {}).textContent || '').trim() === label);
          const field = fields[index];
          return field ? field.querySelector('.picker') : null;
        }""",
        [label, index],
    ).as_element()
    if button is None:
        raise RuntimeError(f"no picker labelled {label}")
    button.click()
    page.wait_for_selector(".sheet .picker-list .list-row", timeout=6000)
    page.wait_for_timeout(250)
    rows = page.query_selector_all(".sheet .picker-list .list-row")
    rows[row].click()
    page.wait_for_timeout(300)


def sheet_error(page):
    node = page.query_selector(".sheet--open .inline-error")
    items = page.eval_on_selector_all(".sheet--open .error-list li", "nodes => nodes.map(n => n.textContent)")
    return {"generic": node.inner_text() if node else None, "items": items}


def save(page):
    page.click(".sheet__footer .button--primary")
    page.wait_for_timeout(1200)


def click_row_action(page, needle, label):
    """Clicks a button inside the table row that contains `needle`."""
    return page.evaluate(
        """([needle, label]) => {
          const rows = [...document.querySelectorAll('#view tr, #view .list-row, #view .alert-row')];
          for (const row of rows) {
            if (!row.innerText || row.innerText.indexOf(needle) === -1) continue;
            for (const button of row.querySelectorAll('button')) {
              if ((button.innerText || '').indexOf(label) !== -1) { button.click(); return true; }
            }
          }
          return false;
        }""",
        [needle, label],
    )


def main():
    server = subprocess.Popen(
        [sys.executable, "-m", "http.server", str(PORT), "--directory", str(ROOT)],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    time.sleep(1.2)
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(executable_path=CHROME, args=["--no-sandbox", "--disable-dev-shm-usage"])
            context = browser.new_context(viewport={"width": 390, "height": 844}, locale="ar-EG")
            page = context.new_page()
            page.on("pageerror", lambda error: print("PAGEERROR", error, flush=True))
            page.goto(BASE, wait_until="load")
            page.wait_for_timeout(900)
            page.evaluate("localStorage.setItem('pt-mode','demo')")
            page.evaluate(SETUP_JS)
            page.reload(wait_until="load")
            page.wait_for_timeout(2600)

            item_id = page.evaluate(MAKE_ITEM_JS)
            page.evaluate(SET_SETTING_JS, {"medsExpiryRequired": True})
            page.reload(wait_until="load")
            page.wait_for_timeout(2000)

            # =============================================== 1. medicine purchase
            # 1a. without an expiry: refused while the setting is ON
            page.goto(BASE + "#/meds/purchases/new", wait_until="load")
            page.wait_for_selector(".sheet--open", timeout=8000)
            page.wait_for_timeout(500)
            pick(page, "الطرف", 0)
            page.click(".sheet .button:has-text('سطر')")
            page.wait_for_timeout(400)
            # the line's item picker is the first picker inside the line card
            page.click(".sheet .line-card .picker >> nth=0")
            page.wait_for_selector(".sheet .picker-list .list-row", timeout=6000)
            page.wait_for_timeout(250)
            rows = page.query_selector_all(".sheet .picker-list .list-row")
            target = None
            for row in rows:
                if "اختبار الصلاحية" in (row.inner_text() or ""):
                    target = row
                    break
            (target or rows[0]).click()
            page.wait_for_timeout(400)
            line_numbers = page.query_selector_all(".sheet .line-card input.input--number")
            line_numbers[0].fill("10")
            line_numbers[0].dispatch_event("input")
            line_numbers[1].fill("100")
            line_numbers[1].dispatch_event("input")
            page.wait_for_timeout(200)
            save(page)
            blocked = sheet_error(page)
            check("purchase without expiry is refused (setting ON)",
                  page.query_selector(".sheet--open") is not None and any("صلاحية" in (item or "") for item in blocked["items"]),
                  json.dumps(blocked, ensure_ascii=False))
            page.screenshot(path=str(SHOTS / "flow-purchase-expiry-required.png"))

            # 1b. with a month/year expiry: saved, and the stock lands in that month's bucket
            month_input = page.evaluate_handle(
                """() => {
                  const inputs = [...document.querySelectorAll('.sheet input.input--date')];
                  return inputs[inputs.length - 1] || null;
                }"""
            ).as_element()
            month_input.fill("092027")
            month_input.dispatch_event("input")
            page.wait_for_timeout(300)
            save(page)
            saved = page.query_selector(".sheet--open") is None
            state = page.evaluate(STATE_JS, item_id)
            bucket = [row for row in state["buckets"] if row.get("expiry") == "2027-09-30"]
            check("purchase with 09/2027 is saved and stocked in that bucket",
                  saved and bucket and bucket[0]["qty3"] == 10000,
                  json.dumps({"saved": saved, "buckets": state["buckets"]}, ensure_ascii=False))

            # 1c. a sale consumes that bucket FEFO
            page.goto(BASE + "#/meds/sales/new", wait_until="load")
            page.wait_for_selector(".sheet--open", timeout=8000)
            page.wait_for_timeout(500)
            pick(page, "الطرف", 0)
            page.click(".sheet .button:has-text('سطر')")
            page.wait_for_timeout(400)
            page.click(".sheet .line-card .picker >> nth=0")
            page.wait_for_selector(".sheet .picker-list .list-row", timeout=6000)
            page.wait_for_timeout(250)
            rows = page.query_selector_all(".sheet .picker-list .list-row")
            target = None
            for row in rows:
                if "اختبار الصلاحية" in (row.inner_text() or ""):
                    target = row
                    break
            (target or rows[0]).click()
            page.wait_for_timeout(500)
            hint_text = page.inner_text(".sheet")
            check("the sale line shows the nearest available expiry",
                  "09/2027" in hint_text, hint_text[-160:].replace("\n", " "))
            page.screenshot(path=str(SHOTS / "flow-sale-nearest-expiry.png"))
            line_numbers = page.query_selector_all(".sheet .line-card input.input--number")
            line_numbers[0].fill("4")
            line_numbers[0].dispatch_event("input")
            line_numbers[1].fill("200")
            line_numbers[1].dispatch_event("input")
            page.wait_for_timeout(200)
            save(page)
            after_sale = page.evaluate(STATE_JS, item_id)
            bucket = [row for row in after_sale["buckets"] if row.get("expiry") == "2027-09-30"]
            check("the sale consumed the 2027-09 bucket FEFO",
                  bucket and bucket[0]["qty3"] == 6000,
                  json.dumps(after_sale["buckets"], ensure_ascii=False))

            # 1d. setting OFF: a purchase without an expiry is accepted into the undated group
            page.evaluate(SET_SETTING_JS, {"medsExpiryRequired": False})
            page.reload(wait_until="load")
            page.wait_for_timeout(2000)
            page.goto(BASE + "#/meds/purchases/new", wait_until="load")
            page.wait_for_selector(".sheet--open", timeout=8000)
            page.wait_for_timeout(500)
            pick(page, "الطرف", 0)
            page.click(".sheet .button:has-text('سطر')")
            page.wait_for_timeout(400)
            page.click(".sheet .line-card .picker >> nth=0")
            page.wait_for_selector(".sheet .picker-list .list-row", timeout=6000)
            page.wait_for_timeout(250)
            rows = page.query_selector_all(".sheet .picker-list .list-row")
            target = None
            for row in rows:
                if "اختبار الصلاحية" in (row.inner_text() or ""):
                    target = row
                    break
            (target or rows[0]).click()
            page.wait_for_timeout(400)
            line_numbers = page.query_selector_all(".sheet .line-card input.input--number")
            line_numbers[0].fill("3")
            line_numbers[0].dispatch_event("input")
            line_numbers[1].fill("100")
            line_numbers[1].dispatch_event("input")
            save(page)
            allowed = page.query_selector(".sheet--open") is None
            undated = page.evaluate(STATE_JS, item_id)
            undated_rows = [row for row in undated["buckets"] if row.get("undated")]
            check("with the setting OFF a purchase without expiry is accepted (undated group)",
                  allowed and undated_rows and undated_rows[0]["qty3"] == 3000,
                  json.dumps({"saved": allowed, "buckets": undated["buckets"]}, ensure_ascii=False))
            page.evaluate(SET_SETTING_JS, {"medsExpiryRequired": True})

            # =============================================== 2. cheque lifecycle
            before = page.evaluate(STATE_JS, None)
            customer = before["partiesList"][0]
            customer_before = before["parties"].get(customer["id"], {"customer": 0})["customer"]
            bank_before = before["accounts"].get("bank", 0)
            treasury_before = sum(before["accounts"].values())
            print("cheque customer", customer, "balance", customer_before, "bank", bank_before, flush=True)

            page.goto(BASE + "#/feed/payments/new", wait_until="load")
            page.wait_for_selector(".sheet--open", timeout=8000)
            page.wait_for_timeout(500)
            # the party picker: pick the customer we measured by name
            page.click(".sheet .field:has-text('الطرف') .picker")
            page.wait_for_selector(".sheet .picker-list .list-row", timeout=6000)
            page.wait_for_timeout(250)
            rows = page.query_selector_all(".sheet .picker-list .list-row")
            chosen = None
            for row in rows:
                if customer["name"] in (row.inner_text() or ""):
                    chosen = row
                    break
            (chosen or rows[0]).click()
            page.wait_for_timeout(400)
            fill_label(page, "المبلغ", "1500")
            page.click(".sheet .segmented >> nth=1 >> .segmented__item >> nth=3")
            page.wait_for_timeout(400)
            fill_label(page, "رقم الشيك", "777555")
            fill_label(page, "بنك الشيك", "بنك مصر")
            fill_label(page, "تاريخ استحقاق الشيك", "15022027")
            page.wait_for_timeout(200)
            page.screenshot(path=str(SHOTS / "flow-cheque-form.png"))
            save(page)
            err = sheet_error(page)
            saved = page.query_selector(".sheet--open") is None
            check("a cheque collection is saved from the payment screen", saved, json.dumps(err, ensure_ascii=False))
            pending_state = page.evaluate(STATE_JS, None)
            cheque = [row for row in pending_state["cheques"] if row["status"] == "pending"][-1] if pending_state["cheques"] else None
            pending_balance = pending_state["parties"].get(customer["id"], {"customer": 0})["customer"]
            check("receipt mode: a pending cheque already reduces the party balance",
                  pending_balance == customer_before - 150000, f"{customer_before} -> {pending_balance}")
            check("a pending cheque does not touch any account",
                  pending_state["accounts"].get("bank", 0) == bank_before,
                  f"bank {bank_before} -> {pending_state['accounts'].get('bank', 0)}")

            # clear it from the cheques screen
            page.goto(BASE + "#/feed/cheques", wait_until="load")
            page.wait_for_timeout(1000)
            page.screenshot(path=str(SHOTS / "flow-cheques-pending.png"), full_page=True)
            clicked = click_row_action(page, "777555", "تحصيل")
            check("the cheques screen offers «تحصيل / صرف» for a pending cheque", clicked)
            page.wait_for_timeout(700)
            if clicked:
                page.click(".sheet .picker >> nth=0")
                page.wait_for_selector(".sheet .picker-list .list-row", timeout=6000)
                page.wait_for_timeout(250)
                bank_row = None
                for row in page.query_selector_all(".sheet .picker-list .list-row"):
                    if "بنك مصر" in (row.inner_text() or ""):
                        bank_row = row
                        break
                (bank_row or page.query_selector_all(".sheet .picker-list .list-row")[0]).click()
                page.wait_for_timeout(300)
                save(page)
            cleared_state = page.evaluate(STATE_JS, None)
            cleared_balance = cleared_state["parties"].get(customer["id"], {"customer": 0})["customer"]
            check("clearing puts the money into a treasury account",
                  sum(cleared_state["accounts"].values()) == treasury_before + 150000,
                  f"treasury {treasury_before} -> {sum(cleared_state['accounts'].values())}")
            check("clearing leaves the party balance unchanged",
                  cleared_balance == customer_before - 150000, f"{cleared_balance}")
            page.screenshot(path=str(SHOTS / "flow-cheques-cleared.png"), full_page=True)

            # a cleared cheque cannot bounce directly: undo first, then bounce
            undone = click_row_action(page, "777555", "إرجاع")
            page.wait_for_timeout(600)
            if undone:
                typed = page.query_selector(".sheet input.input")
                if typed:
                    typed.fill("777555")
                    typed.dispatch_event("input")
                confirm = page.query_selector(".sheet__footer .button--primary")
                if confirm:
                    confirm.click()
                page.wait_for_timeout(1200)
            undo_state = page.evaluate(STATE_JS, None)
            check("undo returns a cleared cheque to pending (typed confirmation)",
                  any(row["status"] == "pending" for row in undo_state["cheques"]) and undone)
            check("undo takes the money back out of the treasury",
                  sum(undo_state["accounts"].values()) == treasury_before,
                  f"treasury {sum(undo_state['accounts'].values())} vs {treasury_before}")

            # bounce it: the debt comes back
            bounced_clicked = click_row_action(page, "777555", "مرتد")
            page.wait_for_timeout(600)
            confirm = page.query_selector(".sheet__footer .button--primary")
            if confirm:
                confirm.click()
            page.wait_for_timeout(1200)
            bounced_state = page.evaluate(STATE_JS, None)
            bounced_balance = bounced_state["parties"].get(customer["id"], {"customer": 0})["customer"]
            check("a bounced cheque brings the debt back", bounced_clicked and bounced_balance == customer_before,
                  f"{bounced_balance} vs {customer_before}")

            # undo the bounce, then cancel: the debt comes back again
            undone = click_row_action(page, "777555", "إرجاع")
            page.wait_for_timeout(600)
            if undone:
                typed = page.query_selector(".sheet input.input")
                if typed:
                    typed.fill("777555")
                    typed.dispatch_event("input")
                confirm = page.querySelector if False else page.query_selector(".sheet__footer .button--primary")
                if confirm:
                    confirm.click()
                page.wait_for_timeout(1200)
            cancelled_clicked = click_row_action(page, "777555", "إلغاء")
            page.wait_for_timeout(600)
            confirm = page.query_selector(".sheet__footer .button--primary")
            if confirm:
                confirm.click()
            page.wait_for_timeout(1200)
            cancelled_state = page.evaluate(STATE_JS, None)
            cancelled_balance = cancelled_state["parties"].get(customer["id"], {"customer": 0})["customer"]
            check("cancelling the cheque brings the debt back", cancelled_clicked and cancelled_balance == customer_before,
                  f"{cancelled_balance} vs {customer_before}")
            page.screenshot(path=str(SHOTS / "flow-cheques-cancelled.png"), full_page=True)

            browser.close()
    finally:
        server.terminate()

    failures = [row for row in results if not row["ok"]]
    pathlib.Path("/tmp/m3-flows.json").write_text(json.dumps(results, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"\nchecks: {len(results)}, failed: {len(failures)}")
    for row in failures:
        print(" -", row["check"], row["detail"][:200])


if __name__ == "__main__":
    main()
