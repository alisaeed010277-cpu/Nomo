// M4 layout regression set: six sample documents. Each snapshot records what the layout
// engine produced (page count, per-page op counts, the ordered text, and every text y with
// a tolerance) so a change in pagination or placement shows up as a diff.
//
// The rendered pixels are reviewed by hand (the images live in the M4 report); these
// snapshots catch the layout moving underneath us without a browser in the loop.

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  buildInvoicePlan, buildReceiptPlan, buildStatementPlan, buildSummaryPlan, buildLinesPlan,
} from '../js/docs/documents.js';

const DIR = resolve(import.meta.dirname, 'snapshots');
const TOLERANCE = 2; // layout units (200 dpi pixels) a text line may move and still match
const WRITE = process.env.M4_WRITE_SNAPSHOTS === '1';

const settings = { public: { businessName: 'شركة النيل لتجارة مستلزمات الدواجن', activity: 'الكتاكيت والعلف والأدوية', phone: '01000000000', address: 'العاشر من رمضان - الشرقية' } };
const party = { name: 'حسن عبد الله', phone: '01056934001', address: 'العاشر من رمضان' };

function saleLines(count) {
  return Array.from({ length: count }, (unused, index) => ({
    itemId: `i${index}`, qty3: 1000 * (index + 1), unitPrice: 10000 + index, unit: 'شيكارة', index,
  }));
}
const items = Array.from({ length: 80 }, (unused, index) => ({ id: `i${index}`, division: 'feed', name: `علف ناهي ${index + 1}%` }));

const CASES = {
  'invoice-1-line': () => buildInvoicePlan({
    document: { id: 'd1', type: 'sale', division: 'feed', number: 'FD-S-A-0001', date: '2026-12-13', partyId: 'p1', paidNow: 0, invoiceDiscount: { type: 'amount', value: 0 }, lines: saleLines(1) },
    party, items, settings, balance: { previous: 100000, current: 148250 },
  }),
  'invoice-60-lines': () => buildInvoicePlan({
    document: { id: 'd2', type: 'sale', division: 'feed', number: 'FD-S-A-0002', date: '2026-12-13', partyId: 'p1', paidNow: 50000, invoiceDiscount: { type: 'amount', value: 1000 }, lines: saleLines(60), notes: 'ملاحظة على الفاتورة' },
    party, items, settings,
  }),
  // A return prints «المتبقي» (still to refund/credit); a compensation does not.
  'return-invoice': () => buildInvoicePlan({
    document: { id: 'd3', type: 'saleReturn', division: 'feed', number: 'CH-SR-A-0001', date: '2026-12-13', partyId: 'p1', paidNow: 0, invoiceDiscount: { type: 'amount', value: 0 }, lines: saleLines(2) },
    party, items, settings, balance: { previous: -87451, current: -89451 },
  }),
  'compensation-invoice': () => buildInvoicePlan({
    document: { id: 'd4', type: 'compensation', division: 'feed', number: 'CH-CP-A-0001', date: '2026-12-13', partyId: 'p1', paidNow: 0, invoiceDiscount: { type: 'amount', value: 0 }, lines: saleLines(1) },
    party, items, settings, balance: { previous: -87451, current: -89451 },
  }),
  receipt: () => buildReceiptPlan({
    payment: { id: 'pay1', number: 'RC-1', date: '2026-12-13', direction: 'in', method: 'cash', amount: 250000, division: 'feed', partyId: 'p1' },
    party, settings, balanceBefore: 500000, balanceAfter: 250000, accountName: 'الخزنة الرئيسية',
  }),
  statement: () => buildStatementPlan({
    party,
    movements: saleLines(3).map((line, index) => ({
      date: `2026-12-0${index + 1}`, label: 'فاتورة بيع', reference: `FD-S-A-000${index + 1}`,
      debit: 100000 * (index + 1), credit: index === 1 ? 50000 : 0, balance: 100000 * (index + 1),
    })),
    settings, period: 'من 01/12/2026 إلى 03/12/2026', opening: 0, closing: 350000,
    overdue: { amount: 120000, maxDays: 21 },
    pendingCheques: [{ number: '123456', bank: 'البنك الأهلي', dueDate: '2026-12-20', amount: 75000 }],
  }),
  summary: () => buildSummaryPlan({
    settings, day: '2026-12-13',
    rows: [
      { name: 'الكتاكيت', sales: 12500000, purchases: 8000000, expenses: 500000 },
      { name: 'العلف', sales: 20000000, purchases: 15000000, expenses: 900000 },
    ],
    totals: { sales: 32500000, purchases: 23000000, expenses: 1400000 },
  }),
  report: () => buildLinesPlan({
    settings, title: 'المبيعات حسب الفترة', subtitle: 'كل الأقسام · 2026-12-01 - 2026-12-31',
    columns: [
      { key: 'number', label: 'المرجع', width: 2.2, align: 'left' },
      { key: 'date', label: 'التاريخ', width: 1.6 },
      { key: 'party', label: 'الطرف', width: 2.6, align: 'left' },
      { key: 'total', label: 'الإجمالي', width: 1.8 },
    ],
    rows: [
      { number: 'FD-S-A-0001', date: '01/12/2026', party: 'حسن عبد الله', total: '1,500.00' },
      { number: 'FD-S-A-0002', date: '03/12/2026', party: 'مزرعة البركة', total: '2,250.00' },
    ],
  }),
};

function signature(plan) {
  // The statement stamps today's date; normalize it so the snapshot does
  // not become a time bomb that fails the day after it was written.
  const norm = (text) => String(text).replace(/تاريخ الكشف: \d{4}-\d{2}-\d{2}/, 'تاريخ الكشف: <today>');
  return {
    pages: plan.pages.length,
    ops: plan.pages.map((page) => page.ops.length),
    text: plan.pages.map((page) => page.ops.filter((op) => op.type === 'text').map((op) => norm(op.text))),
    positions: plan.pages.map((page) => page.ops.filter((op) => op.type === 'text').map((op) => [norm(op.text), Math.round(op.y)])),
  };
}

if (!existsSync(DIR)) mkdirSync(DIR, { recursive: true });

for (const [name, build] of Object.entries(CASES)) {
  test(`snapshot: ${name}`, () => {
    const actual = signature(build());
    const path = join(DIR, `${name}.json`);
    if (WRITE || !existsSync(path)) {
      writeFileSync(path, `${JSON.stringify(actual, null, 1)}\n`, 'utf8');
      assert.ok(true, `wrote ${name}.json`);
      return;
    }
    const expected = JSON.parse(readFileSync(path, 'utf8').replace(/تاريخ الكشف: \d{4}-\d{2}-\d{2}/g, 'تاريخ الكشف: <today>'));
    assert.equal(actual.pages, expected.pages, 'page count');
    assert.deepEqual(actual.ops, expected.ops, 'ops per page');
    assert.deepEqual(actual.text, expected.text, 'text on each page');
    assert.equal(actual.positions.length, expected.positions.length);
    actual.positions.forEach((page, pageIndex) => {
      page.forEach(([text, y], lineIndex) => {
        const [expectedText, expectedY] = expected.positions[pageIndex][lineIndex];
        assert.equal(text, expectedText);
        assert.ok(Math.abs(y - expectedY) <= TOLERANCE, `${text} moved from ${expectedY} to ${y}`);
      });
    });
  });
}
