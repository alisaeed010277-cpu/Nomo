import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseMoney, formatMoney, lineTotal, roundHalfUp } from '../js/domain/money.js';
import { parseQty, formatQty } from '../js/domain/qty.js';
import { normalizeArabic } from '../js/domain/search.js';
import { splitLargestRemainder, allocateMonth } from '../js/domain/allocation.js';
import { replayStock, documentTotals, distributeInvoiceDiscount } from '../js/domain/stock.js';
import { partyBalance, agingBuckets, accountBalances } from '../js/domain/ledger.js';
import { profitReport } from '../js/domain/profit.js';

let seq = 0;
const base = (o) => ({ id: 'id' + (++seq), createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', createdBy: 'owner', updatedBy: 'owner', deviceId: 'dev', deletedAt: null, rev: 1, ...o });
const emptyData = () => ({ parties: [], openingBalances: [], items: [], documents: [], payments: [], accounts: [], transfers: [], expenses: [], allocationPolicies: [] });

test('money parse/format incl Arabic-Indic digits and separators', () => {
  assert.equal(parseMoney('١٢٣٤٫٥٦'), 123456);
  assert.equal(parseMoney('1,234.5'), 123450);
  assert.equal(parseMoney('١٬٢٣٤'), 123400);
  assert.equal(parseMoney(''), null);
  assert.equal(parseMoney('abc'), null);
  assert.equal(formatMoney(123456), '1,234.56');
  assert.equal(formatMoney(100000), '1,000');
  assert.equal(lineTotal(1500, 333), 500); // 1.5 * 3.33 = 4.995 -> 500 piasters half-up
  assert.equal(roundHalfUp(2.5), 3);
});
test('qty parse/format', () => {
  assert.equal(parseQty('٢٫٥'), 2500);
  assert.equal(parseQty('0.125'), 125);
  assert.equal(formatQty(2500), '2.5');
  assert.equal(formatQty(1000000), '1,000');
});
test('arabic normalisation', () => {
  assert.equal(normalizeArabic('أحمدٌ عليّ'), 'احمد علي');
  assert.equal(normalizeArabic('مدرسة'), 'مدرسه');
  assert.equal(normalizeArabic('موسى'), 'موسي');
});
test('allocation largest remainder sums exactly with awkward remainders', () => {
  const s = splitLargestRemainder(10001, { chicks: 3333, feed: 3333, meds: 3334 });
  assert.equal(s.chicks + s.feed + s.meds, 10001);
  const s2 = splitLargestRemainder(1, { chicks: 1, feed: 1, meds: 1 });
  assert.equal(s2.chicks + s2.feed + s2.meds, 1);
  const s3 = splitLargestRemainder(900000, { chicks: 5000, feed: 3000, meds: 2000 });
  assert.deepEqual(s3, { chicks: 450000, feed: 270000, meds: 180000 });
});
test('allocation effectiveFrom + per-category override', () => {
  const policies = [
    base({ scope: 'default', method: 'equal', basisPoints: null, effectiveFrom: '2026-01' }),
    base({ scope: 'default', method: 'fixedPercent', basisPoints: { chicks: 10000, feed: 0, meds: 0 }, effectiveFrom: '2026-03' }),
    base({ scope: 'إيجار', method: 'fixedPercent', basisPoints: { chicks: 0, feed: 10000, meds: 0 }, effectiveFrom: '2026-01' }),
  ];
  const feb = allocateMonth(policies, '2026-02', [{ category: 'رواتب', amount: 30000 }, { category: 'إيجار', amount: 10000 }], {});
  assert.deepEqual(feb.shares, { chicks: 10000, feed: 20000, meds: 10000 });
  const mar = allocateMonth(policies, '2026-03', [{ category: 'رواتب', amount: 30000 }], {});
  assert.deepEqual(mar.shares, { chicks: 30000, feed: 0, meds: 0 });
  const none = allocateMonth([], '2026-02', [{ category: 'إيجار', amount: 5000 }], {});
  assert.equal(none.hasPolicy, false);
  assert.equal(none.unallocated, 5000);
});

function item(division, o = {}) {
  return base({ division, name: 'صنف', nameNormalized: 'صنف', baseUnit: 'وحدة', altUnits: [], defaultSalePrice: 0, defaultCost: 0, minStock: 0, tracksStock: true, active: true, attrs: {}, ...o });
}
function doc(type, division, partyId, date, lines, o = {}) {
  return base({ type, division, partyId, number: 'X-' + seq, date, dueDate: date, lines, invoiceDiscount: 0, paidNow: 0, paidAccountId: null, notes: '', status: 'posted', ...o });
}
const line = (itemId, qty, pricePiasters, o = {}) => ({ itemId, qty3: qty * 1000, qtyInUnit3: qty * 1000, unit: 'وحدة', unitPrice: pricePiasters, discountType: 'none', discountValue: 0, lotNo: '', expiry: '', linkedDocId: null, ...o });

test('weighted average cost incl back-dated purchase and negative stock', () => {
  const it = item('feed');
  const items = new Map([[it.id, it]]);
  const saleEarly = doc('sale', 'feed', 'c1', '2026-01-05', [line(it.id, 10, 2000)]);
  const buy1 = doc('purchase', 'feed', 's1', '2026-01-01', [line(it.id, 100, 1000)]);
  const buy2 = doc('purchase', 'feed', 's1', '2026-01-10', [line(it.id, 100, 2000)]);
  const sale2 = doc('sale', 'feed', 'c1', '2026-01-15', [line(it.id, 50, 3000)]);
  let r = replayStock([saleEarly, buy1, buy2, sale2], items);
  assert.equal(r.cogsByDoc.get(saleEarly.id), 10000); // avg 1000 at that date (back-dated buy counts)
  // after saleEarly: 90 units value 90000; +100@2000 => 190 units 290000; avg=1526.31; sale 50 => 76316
  assert.equal(r.cogsByDoc.get(sale2.id), 76316);
  assert.equal(r.items.get(it.id).qty3, 140000);
  // negative stock with provisional cost from defaultCost
  const it2 = item('chicks', { defaultCost: 500 });
  const s = doc('sale', 'chicks', 'c1', '2026-01-01', [line(it2.id, 4, 900)]);
  r = replayStock([s], new Map([[it2.id, it2]]));
  assert.equal(r.cogsByDoc.get(s.id), 2000);
  assert.ok(r.provisionalDocs.has(s.id));
  assert.equal(r.items.get(it2.id).qty3, -4000);
});
test('sale return re-enters at original sale cost; purchase return leaves at purchase cost', () => {
  const it = item('meds');
  const items = new Map([[it.id, it]]);
  const buy = doc('purchase', 'meds', 's1', '2026-01-01', [line(it.id, 10, 1000)]);
  const sale = doc('sale', 'meds', 'c1', '2026-01-02', [line(it.id, 10, 2000)]);
  const buy2 = doc('purchase', 'meds', 's1', '2026-01-03', [line(it.id, 10, 3000)]);
  const ret = doc('saleReturn', 'meds', 'c1', '2026-01-04', [line(it.id, 2, 2000, { linkedDocId: sale.id })]);
  const pret = doc('purchaseReturn', 'meds', 's1', '2026-01-05', [line(it.id, 1, 3000)]);
  const r = replayStock([buy, sale, buy2, ret, pret], items);
  // stock: 0 after sale; +10@3000=30000; return +2@1000(original)=32000 qty12; pret -1@3000 => 29000 qty11
  assert.equal(r.items.get(it.id).qty3, 11000);
  assert.equal(r.items.get(it.id).value, 29000);
  assert.equal(r.cogsByDoc.get(ret.id), -2000);
});
test('invoice discount distribution sums exactly', () => {
  const lines = [line('a', 1, 3333), line('b', 1, 3333), line('c', 1, 3334)];
  const shares = distributeInvoiceDiscount(lines, 1000);
  assert.equal(shares.reduce((a, b) => a + b, 0), 1000);
  const d = doc('sale', 'feed', 'c1', '2026-01-01', lines, { invoiceDiscount: 1000, paidNow: 2000 });
  assert.equal(documentTotals(d).total, 9000);
  assert.equal(documentTotals(d).remaining, 7000);
});
test('balances incl returns, discounts, opening; never netted roles', () => {
  const data = emptyData();
  const p = base({ division: 'feed', name: 'أحمد', isCustomer: true, isSupplier: true });
  data.parties.push(p);
  data.openingBalances.push(base({ partyId: p.id, role: 'customer', amount: 5000, date: '2026-01-01' }));
  data.openingBalances.push(base({ partyId: p.id, role: 'supplier', amount: 7000, date: '2026-01-01' }));
  const it = item('feed'); data.items.push(it);
  data.documents.push(doc('sale', 'feed', p.id, '2026-01-02', [line(it.id, 10, 1000)], { paidNow: 3000 }));
  data.documents.push(doc('saleReturn', 'feed', p.id, '2026-01-03', [line(it.id, 1, 1000)]));
  data.documents.push(doc('purchase', 'feed', p.id, '2026-01-02', [line(it.id, 10, 800)], { paidNow: 1000 }));
  data.payments.push(base({ division: 'feed', partyId: p.id, direction: 'in', role: 'customer', amount: 4000, discount: 500, accountId: 'a1', method: 'cash', date: '2026-01-04', allocations: [] }));
  data.payments.push(base({ division: 'feed', partyId: p.id, direction: 'out', role: 'supplier', amount: 6000, discount: 0, accountId: 'a1', method: 'cash', date: '2026-01-04', allocations: [] }));
  // customer: 5000 + (10000-3000) - 1000 - 4500 = 6500
  assert.equal(partyBalance(p.id, 'customer', data), 6500);
  // supplier: 7000 + (8000-1000) - 6000 = 8000
  assert.equal(partyBalance(p.id, 'supplier', data), 8000);
});
test('aging FIFO applies unallocated credit to oldest first', () => {
  const data = emptyData();
  const p = base({ division: 'chicks', name: 'عميل', isCustomer: true, isSupplier: false });
  data.parties.push(p);
  const it = item('chicks'); data.items.push(it);
  const old = doc('sale', 'chicks', p.id, '2025-10-01', [line(it.id, 10, 1000)], { dueDate: '2025-10-15' });
  const recent = doc('sale', 'chicks', p.id, '2026-01-20', [line(it.id, 10, 1000)], { dueDate: '2026-02-01' });
  data.documents.push(old, recent);
  data.payments.push(base({ division: 'chicks', partyId: p.id, direction: 'in', role: 'customer', amount: 10000, discount: 0, accountId: 'a1', method: 'cash', date: '2026-01-25', allocations: [] }));
  const b = agingBuckets(p.id, 'customer', data, '2026-01-31');
  assert.equal(b.d90plus, 0); // oldest fully covered by FIFO credit
  assert.equal(b.notDue, 10000);
  assert.equal(b.total, 10000);
});
test('account balances and transfer invariant', () => {
  const data = emptyData();
  data.accounts.push(base({ name: 'خزينة', kind: 'cash', scope: 'shared', openingBalance: 10000, active: true }));
  data.accounts.push(base({ name: 'بنك', kind: 'bank', scope: 'shared', openingBalance: 5000, active: true }));
  const [a1, a2] = data.accounts;
  const before = [...accountBalances(data).values()].reduce((x, y) => x + y, 0);
  data.transfers.push(base({ fromAccountId: a1.id, toAccountId: a2.id, amount: 3000, date: '2026-01-02', note: '' }));
  const after = accountBalances(data);
  assert.equal([...after.values()].reduce((x, y) => x + y, 0), before);
  assert.equal(after.get(a1.id), 7000);
  assert.equal(after.get(a2.id), 8000);
});
test('profit identity: company net independent of allocation method', () => {
  const build = (method, bp) => {
    const data = emptyData();
    const items = new Map();
    for (const div of ['chicks', 'feed', 'meds']) {
      const it = item(div); data.items.push(it); items.set(it.id, it);
      data.documents.push(doc('purchase', div, 's', '2026-01-02', [line(it.id, 100, 1000)]));
      data.documents.push(doc('sale', div, 'c', '2026-01-10', [line(it.id, 50, 2000)]));
      data.expenses.push(base({ scope: div, category: 'نقل', amount: 5000, date: '2026-01-12', accountId: 'a', note: '' }));
    }
    data.expenses.push(base({ scope: 'shared', category: 'إيجار', amount: 90001, date: '2026-01-15', accountId: 'a', note: '' }));
    if (method) data.allocationPolicies.push(base({ scope: 'default', method, basisPoints: bp, effectiveFrom: '2026-01' }));
    const r = replayStock(data.documents, items);
    return profitReport(data, r.cogsByDoc, '2026-01-01', '2026-01-31');
  };
  const results = [
    build('equal'), build('salesShare'),
    build('fixedPercent', { chicks: 3333, feed: 3333, meds: 3334 }),
    build(null),
  ];
  const nets = results.map((r) => r.companyNetProfit);
  assert.ok(nets.every((n) => n === nets[0]), `company net differs: ${nets}`);
  // each division: netSales 100000, cogs 50000, gross 50000, direct 5000, contribution 45000
  // company = 135000 - 90001 = 44999
  assert.equal(nets[0], 44999);
  for (const r of results.slice(0, 3)) {
    const sumDivNet = ['chicks', 'feed', 'meds'].reduce((a, d) => a + r.divisions[d].netProfit, 0);
    assert.equal(sumDivNet, r.companyNetProfit);
    const allocSum = ['chicks', 'feed', 'meds'].reduce((a, d) => a + r.divisions[d].allocatedShared, 0);
    assert.equal(allocSum, 90001);
  }
  assert.equal(results[3].hasPolicy, false);
});
test('replay after edit and delete reflects changes', () => {
  const it = item('feed');
  const items = new Map([[it.id, it]]);
  const buy = doc('purchase', 'feed', 's', '2026-01-01', [line(it.id, 10, 1000)]);
  const sale = doc('sale', 'feed', 'c', '2026-01-02', [line(it.id, 5, 2000)]);
  let r = replayStock([buy, sale], items);
  assert.equal(r.items.get(it.id).qty3, 5000);
  const editedSale = { ...sale, lines: [line(it.id, 8, 2000)] };
  r = replayStock([buy, editedSale], items);
  assert.equal(r.items.get(it.id).qty3, 2000);
  const deletedSale = { ...sale, deletedAt: '2026-01-03T00:00:00Z' };
  r = replayStock([buy, deletedSale], items);
  assert.equal(r.items.get(it.id).qty3, 10000);
});
