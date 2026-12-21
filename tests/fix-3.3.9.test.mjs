// 3.3.9: print/report defects from the live check. Totals were right on screen;
// the paper, the audit words and two today definitions were not.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { movementHistoricalBalance } from '../js/domain/ledger.js';
import {
  salesAndPurchasesReport, partyProfitabilityReport, todaySummaryReport, auditReport,
} from '../js/domain/reports.js';
import { todayFigures } from '../js/domain/treasury.js';
import { auditActionLabel, auditEntityLabel, auditSummaryLabel } from '../js/audit.js';
import { buildInvoicePlan } from '../js/docs/documents.js';
import { t } from '../js/i18n/ar.js';

const line = (unitPrice) => [{ itemId: 'i1', qty3: 1000, unit: 'k', unitPrice, discountType: 'amount', discountValue: 0 }];
const doc = (overrides) => ({
  deletedAt: null, status: 'posted', division: 'feed', partyId: 'p1', paidNow: 0, lines: line(10000), ...overrides,
});
const textsOf = (plan) => plan.pages.flatMap((page) => page.ops.filter((op) => op.type === 'text').map((op) => op.text));

test('printed previous balance is historical and later movements never change it', () => {
  // Supplier: purchase 5650.00 paid 2000.00, then a later payment and purchase.
  // The old backward computation printed -1282.50 as «previous» for this invoice.
  const documents = [
    doc({ id: 'pur1', type: 'purchase', date: '2026-12-20', createdAt: '2026-12-20T08:00:00Z', number: 'FD-P-A-0002', lines: line(565000), paidNow: 200000 }),
    doc({ id: 'pur2', type: 'purchase', date: '2026-12-21', createdAt: '2026-12-21T08:00:00Z', number: 'FD-P-A-0003', lines: line(100000) }),
  ];
  const payments = [{
    id: 'pay1', partyId: 'p1', role: 'supplier', direction: 'out', amount: 300000, discount: 0,
    date: '2026-12-21', createdAt: '2026-12-21T09:00:00Z',
  }];
  const balance = movementHistoricalBalance({
    partyId: 'p1', role: 'supplier', refId: 'pur1', documents, payments, openingBalances: [],
  });
  assert.deepEqual(balance, { previous: 0, current: 365000, side: 'supplier' });
  // The later voucher's own receipt lines are historical too.
  const receipt = movementHistoricalBalance({
    partyId: 'p1', role: 'supplier', refId: 'pay1', documents, payments, openingBalances: [],
  });
  assert.deepEqual(receipt, { previous: 465000, current: 165000, side: 'supplier' });

  // Customer: credit sale 196.80, then a partial sale, then a collection.
  // The partial invoice's previous is 196.80, not today's balance minus its rest.
  const sales = [
    doc({ id: 's1', type: 'sale', date: '2026-12-20', createdAt: '2026-12-20T08:00:00Z', number: 'S1', lines: line(19680) }),
    doc({ id: 's2', type: 'sale', date: '2026-12-21', createdAt: '2026-12-21T08:00:00Z', number: 'FD-S-A-0009', lines: line(14760), paidNow: 4760 }),
  ];
  const collections = [{
    id: 'c1', partyId: 'p1', role: 'customer', direction: 'in', amount: 9680, discount: 0,
    date: '2026-12-21', createdAt: '2026-12-21T09:00:00Z',
  }];
  const saleBalance = movementHistoricalBalance({
    partyId: 'p1', role: 'customer', refId: 's2', documents: sales, payments: collections, openingBalances: [],
  });
  assert.deepEqual(saleBalance, { previous: 19680, current: 29680, side: 'customer' });
});

test('report totals print and export for every report, not only summary reports', () => {
  const parties = [{ id: 'p1', name: 'عميل', division: 'feed', isCustomer: true }];
  const documents = [
    doc({ id: 's1', type: 'sale', date: '2026-12-21', number: 'S1', lines: line(451400), paidNow: 192000 }),
  ];
  const report = salesAndPurchasesReport({
    documents, range: { from: '2026-12-01', to: '2026-12-31' }, division: 'feed', type: 'sale', parties,
  });
  assert.equal(report.totals.total, 451400);
  assert.equal(report.totals.paidNow, 192000);
  assert.equal(report.totalsRow, undefined);
  const source = readFileSync(new URL('../js/ui/views/reports.js', import.meta.url), 'utf8');
  assert.equal(source.includes('report.totalsRow && report.totals'), false,
    'print/CSV totals must not be gated on totalsRow');
  assert.match(source, /refreshPeriodSummary\(\);\s*\n\s*renderBody\(\);/,
    'custom period title refreshes with the filter');
});

test('audit report speaks Arabic: actions, entities and summaries', () => {
  assert.equal(auditActionLabel('create'), 'إنشاء');
  assert.equal(auditActionLabel('update'), 'تعديل');
  assert.equal(auditEntityLabel('documents'), 'المستندات');
  assert.equal(auditEntityLabel('payments'), 'السندات');
  assert.equal(auditSummaryLabel('purchaseReturn FD-PR-A-0001'), 'مرتجع مشتريات FD-PR-A-0001');
  assert.equal(auditSummaryLabel('delete parties: أحمد'), 'حذف الأطراف: أحمد');
  assert.match(auditSummaryLabel('import documents:10 payments:2'), /المستندات: 10/);
  assert.equal(auditSummaryLabel('الشيكات: bounce'), 'الشيكات: ارتجاع شيك');
  assert.equal(auditSummaryLabel('الشيكات: cancel'), 'الشيكات: إلغاء شيك');
  assert.equal(auditSummaryLabel('payment in 12345'), 'سند تحصيل 123.45');
  assert.equal(auditActionLabel('futureAction'), 'إجراء آخر');
  assert.equal(auditEntityLabel('futureStore'), 'سجل آخر');
  const report = auditReport({
    auditLog: [{
      at: '2026-12-21T10:00:00Z', userId: 'local-owner', action: 'create', entity: 'documents',
      entityId: 'd1', division: 'feed', summary: 'sale FD-S-A-0001',
    }],
    range: { from: '2026-12-01', to: '2026-12-31' }, division: 'feed', userNames: {},
  });
  assert.deepEqual(
    report.rows.map((row) => [row.action, row.entity, row.summary]),
    [['إنشاء', 'المستندات', 'فاتورة بيع FD-S-A-0001']],
  );
});

test('a cheque received and cleared the same day still counts as received today', () => {
  const cheque = {
    id: 'ch1', division: 'feed', partyId: 'p1', role: 'customer', direction: 'in', amount: 6000,
    discount: 0, method: 'cheque', date: '2026-12-21',
    cheque: { number: '60', bankName: 'بنك', dueDate: '2026-12-28', status: 'cleared', statusDate: '2026-12-21' },
  };
  const figures = todayFigures({ documents: [], payments: [cheque], asOf: '2026-12-21' });
  assert.equal(figures.chequesReceivedToday, 6000);
  assert.equal(figures.chequesClearedIn, 6000);
  assert.equal(figures.collected, 6000);
  const cancelled = { ...cheque, cheque: { ...cheque.cheque, status: 'cancelled', statusDate: '2026-12-21' } };
  assert.equal(todayFigures({ documents: [], payments: [cancelled], asOf: '2026-12-21' }).chequesReceivedToday, 0);
});

test('today summary counts an old cheque cleared today as today collection', () => {
  const oldCheque = {
    id: 'ch0', division: 'feed', partyId: 'p1', role: 'customer', direction: 'in', amount: 30000,
    discount: 0, method: 'cheque', date: '2026-12-14',
    cheque: { number: '1', bankName: 'بنك', dueDate: '2026-12-21', status: 'cleared', statusDate: '2026-12-21' },
  };
  const report = todaySummaryReport({
    documents: [], payments: [oldCheque], accounts: [], accountBalances: null,
    asOf: '2026-12-21', division: 'feed',
  });
  const byKey = Object.fromEntries(report.rows.map((row) => [row.key, row.amount]));
  assert.equal(byKey.collected, 30000);
  assert.equal(byKey.chequesClearedIn, 30000);
  assert.equal(byKey.chequesReceived, 0);
  assert.match(t('reports.lines.paidToday'), /للموردين فقط/);
});

test('party reports hide the other side and supplier movement names its columns', () => {
  const parties = [
    { id: 'c1', name: 'عميل', division: 'feed', isCustomer: true, isSupplier: false },
    { id: 's1', name: 'مورد', division: 'feed', isCustomer: false, isSupplier: true },
    { id: 'c2', name: 'عميل بلا حركة', division: 'feed', isCustomer: true, isSupplier: false },
  ];
  const documents = [
    doc({ id: 'a', type: 'sale', partyId: 'c1', date: '2026-12-21', lines: line(20000) }),
    doc({ id: 'b', type: 'purchase', partyId: 's1', date: '2026-12-21', lines: line(50000) }),
    doc({ id: 'c', type: 'purchaseReturn', partyId: 's1', date: '2026-12-21', lines: line(5000) }),
  ];
  const range = { from: '2026-12-01', to: '2026-12-31' };
  const customers = partyProfitabilityReport({ parties, documents, docCosts: new Map(), range, division: 'feed', role: 'customer' });
  assert.deepEqual(customers.rows.map((row) => row.partyId), ['c1']);
  const suppliers = partyProfitabilityReport({ parties, documents, docCosts: new Map(), range, division: 'feed', role: 'supplier' });
  assert.deepEqual(suppliers.rows.map((row) => row.partyId), ['s1']);
  assert.deepEqual(suppliers.columns.map((column) => column.key), ['name', 'documents', 'purchases', 'returns', 'net']);
  assert.equal(suppliers.rows[0].purchases, 50000);
  assert.equal(suppliers.rows[0].returns, 5000);
  assert.equal(suppliers.rows[0].net, 45000);
  assert.equal(suppliers.totals.net, 45000);
});

test('both returns print an explicit remaining line', () => {
  const items = [{ id: 'i1', name: 'علف', baseUnit: 'k' }];
  for (const type of ['saleReturn', 'purchaseReturn']) {
    const plan = buildInvoicePlan({
      document: doc({ id: 'r1', type, date: '2026-12-21', number: 'R1', lines: line(52125), paidNow: 20000 }),
      party: { name: 'طرف' }, items, settings: { public: {} },
    });
    const texts = textsOf(plan);
    const at = texts.indexOf('المتبقي');
    assert.ok(at >= 0, `${type} prints المتبقي`);
    assert.equal(texts[at + 1], '321.25');
  }
  const compensation = buildInvoicePlan({
    document: doc({ id: 'r2', type: 'compensation', date: '2026-12-21', number: 'C1', lines: line(52125) }),
    party: { name: 'طرف' }, items, settings: { public: {} },
  });
  assert.equal(textsOf(compensation).includes('المتبقي'), false);
});
