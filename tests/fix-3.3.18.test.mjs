// 3.3.18: the «صديقك المحاسبي» print form on every printed/PDF document in
// نمو (invoices, returns, receipts, statements, summaries, reports), footer
// signature = small Almustaqbal logo beside «المستقبل للدواجن والأعلاف», and
// the feed conversion hint follows the typed quantity.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  buildInvoicePlan, buildReceiptPlan, buildStatementPlan, buildSummaryPlan, buildLinesPlan, BRAND_LOGO,
} from '../js/docs/documents.js';

const settings = { public: { businessName: 'نشاط العميلة', phone: '01000000000', logoDataUrl: 'data:image/png;base64,AAAA' } };
const party = { name: 'طرف وهمي', phone: '01011111111' };
const items = [{ id: 'i1', division: 'feed', name: 'علف وهمي' }];
const invoice = {
  id: 'd1', type: 'sale', division: 'feed', number: 'FD-S-A-0001', date: '2026-12-22',
  partyId: 'p1', paidNow: 0, invoiceDiscount: { type: 'amount', value: 0 },
  lines: [{ itemId: 'i1', qty3: 2000, unitPrice: 100000, unit: 'شيكارة', index: 0 }],
};
const textsOf = (plan) => plan.pages.flatMap((page) => page.ops.filter((op) => op.type === 'text').map((op) => op.text));

function assertForm(plan, label) {
  for (const page of plan.pages) {
    assert.ok(page.ops.some((op) => op.type === 'line' && op.color === '#1a5276' && op.width === 6), `${label}: header rule`);
    assert.ok(page.ops.some((op) => op.type === 'rect' && op.fill === '#d6e6f2'), `${label}: pale blue table head or balance cell`);
    assert.ok(page.ops.some((op) => op.type === 'image' && op.source === BRAND_LOGO), `${label}: footer logo`);
    assert.ok(page.ops.some((op) => op.type === 'text' && op.text === 'المستقبل للدواجن والأعلاف'), `${label}: footer name`);
    assert.ok(!textsOf(plan).some((text) => text.includes('صديقك المحاسبي')), `${label}: no reference signature`);
  }
}

test('invoice form: header, info, table, total, balance box, receiver', () => {
  const plan = buildInvoicePlan({ document: invoice, party, items, settings, balance: { previous: 50000, current: 250000 } });
  assertForm(plan, 'invoice');
  const texts = textsOf(plan);
  assert.ok(texts.includes('العميل: طرف وهمي'));
  assert.ok(texts.includes('المنتج') && texts.includes('الوحدة') && texts.includes('الكمية'));
  assert.ok(texts.includes('الإجمالي: 2,000.00 جنيه'));
  assert.ok(texts.includes('الرصيد السابق') && texts.includes('500.00 جنيه'));
  assert.ok(texts.includes('الرصيد الحالي') && texts.includes('2,500.00 جنيه'));
  assert.ok(texts.includes('المستلم'));
  assert.ok(plan.pages[0].ops.some((op) => op.type === 'line' && op.dash), 'dotted receiver line');
});

test('statement form: cards, detail box, debit/credit colours, due total', () => {
  const movements = [
    {
      date: '2026-12-20', label: 'فاتورة مبيعات', reference: 'FD-S-A-0001', kind: 'sale',
      debit: 200000, credit: 0, balance: 200000,
      details: [{ name: 'علف وهمي', qty3: 2000, unit: 'شيكارة', unitPrice: 100000, discount: 0, net: 200000 }],
    },
    { date: '2026-12-21', label: 'تحصيل', reference: 'RC-1', kind: 'payment', debit: 0, credit: 50000, balance: 150000 },
  ];
  const plan = buildStatementPlan({ party, movements, settings, period: '', opening: 0, closing: 150000, role: 'customer' });
  assertForm(plan, 'statement');
  const texts = textsOf(plan);
  assert.ok(texts.includes('إجمالي الفواتير') && texts.includes('2,000.00'));
  assert.ok(texts.includes('إجمالي المدفوع') && texts.includes('500.00'));
  assert.ok(texts.includes('مستحق عليه') && texts.includes('1,500.00'));
  assert.ok(texts.includes('علف وهمي (شيكارة)'));
  assert.ok(texts.some((text) => text.includes('2 × 1,000.00 = 2,000.00 ج')));
  assert.ok(texts.includes('مستحق عليه: 1,500.00 جنيه'));
  const ops = plan.pages[0].ops;
  assert.ok(ops.some((op) => op.type === 'text' && op.color === '#c0392b'), 'debit red');
  assert.ok(ops.some((op) => op.type === 'text' && op.color === '#1e8449'), 'credit green');
  assert.ok(ops.some((op) => op.type === 'rect' && op.fill === '#f2f6fa'), 'detail box fill');
});

test('receipt, summary and report carry the same form', () => {
  const receipt = buildReceiptPlan({
    payment: { id: 'pay1', number: 'RC-1', date: '2026-12-22', direction: 'in', method: 'cash', amount: 50000, division: 'feed', partyId: 'p1' },
    party, settings, balanceBefore: 200000, balanceAfter: 150000, accountName: 'الخزنة',
  });
  assertForm(receipt, 'receipt');
  assert.ok(textsOf(receipt).includes('المستلم'));
  const summary = buildSummaryPlan({
    settings, day: '2026-12-22',
    rows: [{ name: 'العلف', sales: 200000, purchases: 100000, expenses: 10000 }],
    totals: { sales: 200000, purchases: 100000, expenses: 10000 },
  });
  assertForm(summary, 'summary');
  const report = buildLinesPlan({
    settings, title: 'تقرير وهمي', rows: [{ label: 'بند', amount: 12300 }],
  });
  assertForm(report, 'report');
});

test('conversion hint updates live with the typed quantity', () => {
  const source = readFileSync(new URL('../js/ui/views/documents.js', import.meta.url), 'utf8');
  assert.match(source, /line\._hintNode\.textContent/);
  assert.match(source, /documents\.tonsHint/);
  assert.match(source, /documents\.kilosHint/);
});
