// M4 document engine: pagination, the Arabic amount words, ASCII file names, and the
// numbers being the same wherever they appear (plan -> PDF source -> Excel).

import test from 'node:test';
import assert from 'node:assert/strict';
import { buildInvoicePlan, buildReceiptPlan, buildStatementPlan, buildSummaryPlan, formatDate, partyLabelForRole, partyLabelForType } from '../js/docs/documents.js';
import { amountInWords } from '../js/docs/amount-words.js';
import { documentFileName, statementFileName, reportFileName, asciiSlug } from '../js/docs/files.js';
import { buildWorkbook, statementSheet, excelDate, crc32, zipStore } from '../js/docs/xlsx.js';

const settings = { public: { businessName: 'شركة النيل', activity: 'الكتاكيت والعلف والأدوية' } };

function saleDocument(lineCount) {
  const lines = [];
  for (let index = 0; index < lineCount; index += 1) {
    lines.push({ itemId: `i${index}`, qty3: 1000 * (index + 1), unitPrice: 10000 + index, unit: 'شيكارة', index });
  }
  return {
    id: 'doc1', type: 'sale', division: 'feed', number: 'FD-S-A-0001', date: '2026-12-13',
    partyId: 'p1', paidNow: 0, invoiceDiscount: { type: 'amount', value: 0 }, lines, createdBy: 'user_1',
  };
}

const items = Array.from({ length: 80 }, (unused, index) => ({ id: `i${index}`, division: 'feed', name: `علف ناهي ${index + 1}%` }));

test('one line and eighty lines both lay out on whole pages', () => {
  const one = buildInvoicePlan({ document: saleDocument(1), party: { name: 'أحمد' }, items, settings });
  const many = buildInvoicePlan({ document: saleDocument(80), party: { name: 'أحمد' }, items, settings });
  assert.equal(one.pages.length, 1);
  assert.ok(many.pages.length >= 2, 'eighty lines need more than one page');
  for (const page of many.pages) {
    assert.ok(page.ops.length > 0, 'no page is empty');
  }
});

test('the table header repeats on every page and every page is numbered', () => {
  const plan = buildInvoicePlan({ document: saleDocument(80), party: { name: 'أحمد' }, items, settings });
  const headerPages = plan.pages.filter((page) => page.ops.some((op) => op.type === 'text' && op.text === 'المنتج'));
  assert.ok(headerPages.length >= plan.pages.length - 1, 'the header repeats on every table page (last page may hold only the receiver signature)');
  plan.pages.forEach((page, index) => {
    const footer = page.ops.filter((op) => op.type === 'text').map((op) => op.text).join(' ');
    assert.match(footer, new RegExp(`صفحة ${index + 1} من ${plan.pages.length}`));
  });
});

test('a very long Arabic note does not overflow the page', () => {
  const document = saleDocument(2);
  document.notes = 'ملاحظة طويلة '.repeat(120);
  const plan = buildInvoicePlan({ document, party: { name: 'أحمد' }, items, settings });
  for (const page of plan.pages) {
    for (const op of page.ops.filter((entry) => entry.type === 'text')) {
      assert.ok(op.y >= 0 && op.y <= 2339, `text stays inside the page: ${op.text}`);
    }
  }
});

test('amounts in Arabic words', () => {
  assert.equal(amountInWords(123450), 'ألف ومئتان وأربعة وثلاثون جنيهاً وخمسون قرشاً');
  assert.equal(amountInWords(0), 'صفر جنيهاً');
  assert.equal(amountInWords(100), 'جنيه واحد');
  assert.equal(amountInWords(250), 'جنيهان وخمسون قرشاً');
  assert.equal(amountInWords(150000), 'ألف وخمسمئة جنيهاً');
});

test('file names are ASCII only', () => {
  assert.equal(documentFileName('invoice', 'CH-S-A-0001', 'pdf'), 'invoice_CH-S-A-0001.pdf');
  const statementName = statementFileName('party-1', '2026-12-01', '2026-12-31', 'pdf');
  assert.match(statementName, /^statement_party-1_2026-12_2026-12\.pdf$/);
  assert.notEqual(statementFileName('حسن', '2026-12-01', '2026-12-31'), statementFileName('منى', '2026-12-01', '2026-12-31'));
  assert.match(reportFileName('sales', '2026-12-01', '2026-12-31', 'xlsx'), /^report_sales_2026-12-01_2026-12-31\.xlsx$/);
  assert.equal(asciiSlug('حسن عبد الله'), asciiSlug('حسن عبد الله'));
  assert.ok(!/[^\x20-\x7e]/.test(asciiSlug('مزرعة النور ٢٠٢٦')));
  assert.notEqual(asciiSlug('مزرعة النور'), asciiSlug('مزرعة البركة'));
});

test('the statement numbers are the same in the page and in the Excel sheet', () => {
  const movements = [
    { date: '2026-12-01', label: 'فاتورة بيع', reference: 'FD-S-A-0001', kind: 'sale', debit: 150000, credit: 0, balance: 150000 },
    { date: '2026-12-05', label: 'تحصيل', reference: 'RC-1', kind: 'payment', debit: 0, credit: 50000, balance: 100000 },
    { date: '2026-12-09', label: 'فاتورة بيع', reference: 'FD-S-A-0002', kind: 'sale', debit: 25500, credit: 0, balance: 125500 },
  ];
  const closing = 125500;
  const plan = buildStatementPlan({
    party: { name: 'حسن عبد الله' }, movements, settings, period: 'من 01/12/2026 إلى 09/12/2026',
    opening: 0, closing,
  });
  const texts = plan.pages.flatMap((page) => page.ops.filter((op) => op.type === 'text').map((op) => op.text));
  // 3.3.18 reference form: summary cards (invoices/paid/due) + closing total;
  // the same numbers as Excel, presented as the reference presents them
  assert.ok(texts.includes('1,755.00'), 'total invoices card on the page');
  assert.ok(texts.includes('500.00'), 'total paid card on the page');
  assert.ok(texts.includes('1,255.00'), 'closing balance on the page');

  const sheet = statementSheet({ party: { name: 'حسن عبد الله' }, movements, opening: 0, closing });
  const workbook = buildWorkbook({ sheets: [sheet], title: 'كشف حساب' });
  const bytes = Buffer.from(workbook);
  const text = bytes.toString('latin1');
  assert.ok(bytes.length > 2000, 'the workbook has content');
  assert.equal(bytes.slice(0, 2).toString(), 'PK', 'a real zip container');
  // 1500.00 and 500.00 and 1255.00 in pounds, as numbers
  assert.ok(text.includes('>1500<'), 'debit 1,500.00 as a number');
  assert.ok(text.includes('>500<'), 'credit 500 as a number');
  assert.ok(text.includes('>1255<'), 'closing 1,255.00 as a number');
  // An independent derivation: the documented serial for 1970-01-01 is 25569, so any
  // date's serial is its whole days since then plus that anchor. openpyxl reads the same
  // cells back as real dates, which is the outside check on the same number.
  const serial = (iso) => Math.round(Date.parse(`${iso}T00:00:00Z`) / 86400000) + 25569;
  for (const iso of ['2026-12-01', '2026-02-28', '2027-01-01', '2026-06-15']) {
    assert.equal(excelDate(iso), serial(iso), iso);
  }
  assert.equal(excelDate('2026-12-02') - excelDate('2026-12-01'), 1);
});

test('the zip writer is deterministic and self-consistent', () => {
  const files = [{ name: 'a.txt', bytes: new TextEncoder().encode('hello') }];
  const first = zipStore(files);
  const second = zipStore(files);
  assert.deepEqual(Array.from(first), Array.from(second));
  assert.equal(crc32(new TextEncoder().encode('hello')), 0x3610a686);
});

test('«ملخص اليوم» computes its own net and prints the formula', () => {
  const rows = [{ name: 'العلف', sales: 20000000, purchases: 15000000, expenses: 900000, net: 1 }];
  const plan = buildSummaryPlan({ settings, day: '2026-12-13', rows, totals: { sales: 20000000, purchases: 15000000, expenses: 900000 } });
  const texts = plan.pages[0].ops.filter((op) => op.type === 'text').map((op) => op.text);
  assert.ok(texts.includes('41,000.00'), 'net is sales - purchases - expenses, not the passed value');
  assert.ok(texts.includes('الصافي = المبيعات − المشتريات − المصروفات'));
});

test('dates print as dd/mm/yyyy with western digits', () => {
  assert.equal(formatDate('2026-12-03'), '03/12/2026');
  assert.equal(formatDate(''), '');
});

test('the invoice prints its own «المتبقي» in every state, and it is the same number the screen shows', () => {
  const summaryOf = (plan) => {
    const texts = plan.pages.flatMap((page) => page.ops.filter((op) => op.type === 'text').map((op) => op.text));
    const line = texts.find((text) => text.startsWith('المتبقي:'));
    assert.ok(line, 'the المتبقي label is printed');
    return line.replace('المتبقي: ', '').replace(' جنيه', '');
  };
  const document = saleDocument(1); // one line: qty3 1000 × unitPrice 10000 / 1000 = 10000 piasters
  const total = '100.00';

  // nothing paid: the paper still says what is owed on this invoice
  const unpaid = buildInvoicePlan({ document, party: { name: 'أحمد' }, items, settings });
  assert.equal(summaryOf(unpaid), total);

  // part paid
  const part = buildInvoicePlan({ document: { ...document, paidNow: 2500 }, party: { name: 'أحمد' }, items, settings });
  assert.equal(summaryOf(part), '75.00');

  // fully paid: the line is there and reads zero
  const paid = buildInvoicePlan({ document: { ...document, paidNow: 10000 }, party: { name: 'أحمد' }, items, settings });
  assert.equal(summaryOf(paid), '0.00');

  // settled by a voucher instead of cash: total − paidNow − allocations
  const allocated = buildInvoicePlan({ document, party: { name: 'أحمد' }, items, settings, allocated: 4000 });
  assert.equal(summaryOf(allocated), '60.00');

  // a purchase invoice with nothing paid prints it too — the supplier-facing case
  const purchase = buildInvoicePlan({ document: { ...document, type: 'purchase', number: 'FD-P-A-0001' }, party: { name: 'المورد' }, items, settings });
  assert.equal(summaryOf(purchase), total);
});

test('returns print «المتبقي»; a compensation and a supplier credit note do not', () => {
  const document = saleDocument(1);
  for (const type of ['saleReturn', 'purchaseReturn', 'compensation', 'purchaseCredit']) {
    const plan = buildInvoicePlan({
      document: { ...document, type, number: `CH-${type}-0001` },
      party: { name: 'أحمد' },
      items,
      settings,
      balance: { previous: -87451, current: -89451 },
    });
    const texts = plan.pages.flatMap((page) => page.ops.filter((op) => op.type === 'text').map((op) => op.text));
    const isReturn = type === 'saleReturn' || type === 'purchaseReturn';
    assert.equal(texts.some((text) => text.startsWith('المتبقي:')), isReturn, `${type} remaining line`);
    // the balance lines stay, and they are the ones that move on this document
    assert.ok(texts.includes('الرصيد السابق') && texts.includes('الرصيد الحالي'), `${type} keeps the balance lines`);
    // money is printed with directional marks around a negative value, so match the digits
    assert.ok(texts.some((text) => text.includes('874.51')) && texts.some((text) => text.includes('894.51')), `${type} prints both balance values`);
    // and the money still adds up: قبل الخصم then الصافي
    assert.ok(texts.some((text) => text.startsWith('الإجمالي:')));
  }
});

test('the printed sheet names the party by the side of the document', () => {
  const textsOf = (plan) => plan.pages.flatMap((page) => page.ops.filter((op) => op.type === 'text').map((op) => op.text));
  const document = saleDocument(1);
  const expected = {
    sale: 'العميل',
    saleReturn: 'العميل',
    compensation: 'العميل',
    purchase: 'المورد',
    purchaseReturn: 'المورد',
    purchaseCredit: 'المورد',
  };
  for (const [type, label] of Object.entries(expected)) {
    const texts = textsOf(buildInvoicePlan({ document: { ...document, type, number: `X-${type}` }, party: { name: 'أحمد' }, items, settings }));
    assert.equal(texts.some((text) => text.startsWith(`${label}:`)), true, `${type} names ${label}`);
    assert.equal(texts.includes(label === 'العميل' ? 'المورد' : 'العميل'), false, `${type} does not name the other side`);
    assert.equal(texts.includes('الطرف'), false, `${type} no longer says الطرف`);
  }
  assert.equal(partyLabelForType('sale'), 'العميل');
  assert.equal(partyLabelForType('purchase'), 'المورد');

  // a voucher follows the party's own side, not just the money direction
  const receipt = (extra) => textsOf(buildReceiptPlan({
    payment: { id: 'p1', number: 'RC-1', date: '2026-12-13', direction: 'in', method: 'cash', amount: 100000, division: 'feed', partyId: 'p1', ...extra },
    party: { name: 'أحمد' }, settings, balanceBefore: 0, balanceAfter: 100000, accountName: 'الخزنة',
  }));
  assert.equal(receipt({ role: 'customer' }).some((text) => text.startsWith('العميل:')), true);
  assert.equal(receipt({ role: 'supplier', direction: 'out' }).some((text) => text.startsWith('المورد:')), true);
  assert.equal(receipt({ direction: 'out' }).some((text) => text.startsWith('المورد:')), true, 'direction decides when the role is missing');
  assert.equal(receipt({}).includes('الطرف'), false);

  // and a statement follows the side it was opened for
  const statement = (extra) => textsOf(buildStatementPlan({
    party: { name: 'أحمد' }, movements: [], settings, period: 'ديسمبر', opening: 0, closing: 0, ...extra,
  }));
  assert.equal(statement({ role: 'supplier' }).some((text) => text.startsWith('كشف حساب مورد:')), true, 'supplier statement title');
  assert.equal(statement({ role: 'customer' }).some((text) => text.startsWith('كشف حساب:')), true);
  assert.equal(statement({ party: { name: 'أحمد', isSupplier: true, isCustomer: false } }).some((text) => text.startsWith('كشف حساب مورد:')), true, 'the party flags decide when no role is given');
  assert.equal(statement({}).includes('الطرف'), false);
  assert.equal(partyLabelForRole(''), 'العميل');
  assert.equal(partyLabelForRole('supplier'), 'المورد');
});
