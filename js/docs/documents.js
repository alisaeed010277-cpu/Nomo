// Document builders: they turn business records into a page plan for the one renderer.
// The plan is the single source of truth for the preview, the PDF and the print view.

import { DIVISIONS, PURCHASE_TYPES, divisionNameAr } from '../config/divisions.js';
import { computeDocumentTotals, isOpenInvoiceType } from '../domain/ledger.js';
import { createLayout, canvasMeasure, DIVISION_COLOR, DOC_BLUE, DOC_TITLE, PAGE, moneyText } from './renderer.js';
import { amountInWords } from './amount-words.js';
import { toWesternDigits } from '../domain/money.js';
import { chequeStatusLabelKey } from '../domain/cheques.js';
import { cairoDayOf } from '../domain/stock.js';
import { t } from '../i18n/ar.js';

/** Arabic label for a stored cheque status; the raw code is never printed. */
export function chequeStatusText(status) {
  const key = chequeStatusLabelKey(status);
  const label = t(key);
  return label === key ? '—' : label;
}

const METHOD_LABEL = {
  cash: 'نقدي',
  transfer: 'تحويل بنكي',
  postal: 'تحويل بريد',
  cheque: 'شيك',
};

const TYPE_LABEL = {
  sale: 'فاتورة مبيعات',
  purchase: 'فاتورة مشتريات',
  saleReturn: 'مرتجع مبيعات',
  purchaseReturn: 'مرتجع مشتريات',
  compensation: 'تعويض',
  purchaseCredit: 'إشعار خصم من مورد',
};

export function documentTitle(type) {
  return TYPE_LABEL[type] || type;
}

// The printed sheet names the party the way the document's own side does: a customer document
// names «العميل», a supplier document names «المورد». Only the printed wording follows the
// type — the stored record, the totals and the layout are untouched.
const PARTY_ROLE_LABEL = { customer: 'العميل', supplier: 'المورد' };

export function partyLabelForRole(role) {
  return PARTY_ROLE_LABEL[role === 'supplier' ? 'supplier' : 'customer'];
}

/** A purchase, a purchase return and a supplier discount note all name «المورد». */
export function partyLabelForType(type) {
  return partyLabelForRole(PURCHASE_TYPES.includes(type) ? 'supplier' : 'customer');
}

function companyLines(profile) {
  const phones = [];
  if (profile.phone) phones.push(profile.phone);
  for (const phone of profile.phones || []) if (phone) phones.push(phone);
  if (profile.whatsapp) phones.push(`واتساب ${profile.whatsapp}`);
  return phones.join(' · ');
}

/**
 * Page header exactly as the reference form: company logo and name on the
 * right, document title on the left (statements carry it in the info lines
 * instead), then the 3px deep-blue rule.
 */
function drawHeader(layout, { profile, title, meta = '' }) {
  const { page, contentWidth } = layout;
  const top = page.margin;
  const logoSize = 104;
  // No company logo set: the brand mark, never an empty grey box or the
  // product logo (3.3.19 live note). The client's own logo wins as before.
  const logo = profile.logoDataUrl || BRAND_LOGO;
  let textWidth = contentWidth;
  if (logo) {
    textWidth = contentWidth - logoSize - 25;
    layout.image(logo, { x: page.margin + contentWidth - logoSize, y: top, width: logoSize, height: logoSize });
  }
  if (meta) {
    layout.textAt(meta, { x: page.margin, y: top + 30, width: contentWidth * 0.4, size: 31, weight: 700, color: '#1c2833', align: 'left' });
  }
  const nameSize = 50;
  layout.textAt(profile.businessName || 'المستقبل للدواجن والأعلاف', {
    x: page.margin, y: top, width: textWidth, size: nameSize, weight: 700, color: DOC_TITLE,
  });
  let cursor = top + 72;
  if (profile.activity) {
    cursor += layout.textAt(profile.activity, { x: page.margin, y: cursor, width: textWidth, size: 27, weight: 700, color: '#717d7e' });
  }
  const contact = companyLines(profile);
  if (contact) cursor += layout.textAt(contact, { x: page.margin, y: cursor, width: textWidth, size: 25, weight: 700, color: '#717d7e' });
  if (profile.address) cursor += layout.textAt(profile.address, { x: page.margin, y: cursor, width: textWidth, size: 25, weight: 700, color: '#717d7e' });
  const headerHeight = Math.max(logoSize, cursor - top) + 29;
  layout.space(headerHeight);
  layout.line({ color: DOC_BLUE, width: 6 });
  layout.space(38);
  return headerHeight;
}

/** Bold info lines (.doc-info): «العميل: …» one per line. */
function infoLines(layout, lines) {
  for (const line of lines) {
    if (!line) continue;
    layout.text(line, { size: 35, weight: 700, color: '#000000', lineHeight: 54 });
    layout.space(4);
  }
  layout.space(14);
}

/** Sales invoice, purchase invoice and both returns: one layout. */
export function buildInvoicePlan({ document, party, items, settings, balance, digits = 'western', creatorName = '', allocated = 0, returnCredit = null }) {
  const profile = settings.public || {};
  const division = document.division;
  const layout = createLayout({ division, digits }).start();
  const title = documentTitle(document.type);
  const totals = computeDocumentTotals(document);
  const itemById = new Map((items || []).map((item) => [item.id, item]));

  drawHeader(layout, { profile, title, meta: `${title} ${document.number || ''}`.trim() });

  const paidInFull = totals.total > 0 && Math.trunc(document.paidNow || 0) >= totals.total;
  infoLines(layout, [
    `${partyLabelForType(document.type)}: ${party ? party.name : '—'}`,
    party && party.phone ? `الهاتف: ${party.phone}` : '',
    `التاريخ: ${formatDate(document.date)}`,
    document.dueDate ? `تاريخ الاستحقاق: ${formatDate(document.dueDate)}` : '',
    paidInFull ? 'نوع الفاتورة: كاش — مسددة بالكامل' : '',
  ]);

  layout.table({
    columns: [
      { key: 'item', label: 'المنتج', width: 4, render: (row) => (itemById.get(row.itemId) ? itemName(itemById.get(row.itemId)) : '—') },
      { key: 'unit', label: 'الوحدة', width: 1.4, render: (row) => row.unit || '—' },
      { key: 'qty', label: 'الكمية', width: 1.3, render: (row) => toWesternDigits(qtyText(row.qty3)) },
      { key: 'price', label: 'السعر', width: 1.7, render: (row) => moneyText(row.unitPrice, digits) },
      { key: 'total', label: 'الإجمالي', width: 1.9, render: (row) => moneyText(row.netAfterInvoiceDiscount, digits) },
    ],
    rows: totals.lines,
  });
  layout.space(10);

  const extras = [];
  if (totals.discountTotal) {
    // totals.subtotal is already net of any legacy line discount, so the
    // gross before EVERY discount is subtotal + lineDiscountTotal; printing
    // subtotal alone read «قبل الخصم 900 / الخصم −100 / الإجمالي 900».
    extras.push(`الإجمالي قبل الخصم: ${moneyText(totals.subtotal + totals.lineDiscountTotal, digits)} جنيه`);
    extras.push(`الخصم: -${moneyText(totals.discountTotal, digits)} جنيه`);
  }
  if (extras.length) infoLines(layout, extras);
  layout.docTotal(`الإجمالي: ${moneyText(totals.total, digits)} جنيه`);

  // Summary cards as in the reference form (3.3.19): total / paid / remaining.
  const cards = [{ value: moneyText(totals.total, digits), label: 'الإجمالي' }];
  if (document.paidNow) cards.push({ value: moneyText(document.paidNow, digits), label: `مدفوع الآن (${METHOD_LABEL[document.paidMethod || 'cash'] || ''})` });
  if (allocated) cards.push({ value: moneyText(allocated, digits), label: 'مسدّد بسندات' });
  const settled = [];
  if (isOpenInvoiceType(document.type) || document.type === 'saleReturn' || document.type === 'purchaseReturn') {
    const remaining = totals.total - Math.trunc(document.paidNow || 0) - Math.trunc(allocated || 0);
    cards.push({ value: moneyText(remaining, digits), label: 'المتبقي' });
    if (returnCredit && returnCredit.linked) {
      settled.push(`مرتجعات مرتبطة بهذه الفاتورة: ${moneyText(returnCredit.linked, digits)} جنيه`);
      settled.push(`صافي المستحق بعد المرتجعات المرتبطة: ${moneyText(remaining - returnCredit.linked, digits)} جنيه`);
    }
    if (returnCredit && returnCredit.unallocated) {
      settled.push(`${document.type === 'purchase'
        ? 'مرتجعات غير مخصصة للمورد (تخصم من مستحقه الكلي)'
        : 'مرتجعات غير مخصصة للعميل (تخصم من رصيده الكلي)'}: ${moneyText(returnCredit.unallocated, digits)} جنيه`);
    }
  }
  layout.summaryCards(cards);
  if (settled.length) infoLines(layout, settled);

  if (balance && profile.showInvoiceBalances !== false) {
    layout.balanceBox([
      { label: 'الرصيد السابق', value: `${moneyText(balance.previous, digits)} جنيه` },
      { label: 'الرصيد الحالي', value: `${moneyText(balance.current, digits)} جنيه` },
    ]);
  }

  if (document.notes) {
    infoLines(layout, [`ملاحظات: ${document.notes}`]);
  }
  if (profile.invoiceTerms) {
    layout.text(profile.invoiceTerms, { size: 27, weight: 700, color: '#2c3e50' });
    layout.space(10);
  }
  if (creatorName) {
    layout.text(`أنشأها: ${creatorName}`, { size: 25, weight: 700, color: '#717d7e' });
  }
  layout.receiverSignature(profile.signatureReceiver || 'المستلم');
  return layout.finish({ footerNote: profile.footerNote || '', brandLogo: BRAND_LOGO });
}

/** A receipt for one collection or payment, with the amount in words. */
export function buildReceiptPlan({ payment, party, settings, balanceBefore, balanceAfter, accountName, digits = 'western' }) {
  const profile = settings.public || {};
  const division = payment.division;
  const layout = createLayout({ division, digits }).start();
  const isCollection = payment.direction === 'in';
  drawHeader(layout, { profile, title: isCollection ? 'سند تحصيل' : 'سند سداد', meta: isCollection ? 'سند تحصيل' : 'سند سداد' });

  infoLines(layout, [
    `${partyLabelForRole(payment.role || (isCollection ? 'customer' : 'supplier'))}: ${party ? party.name : '—'}`,
    `رقم السند: ${payment.number || payment.id.slice(0, 8)}`,
    `التاريخ: ${formatDate(payment.date)}`,
    `طريقة الدفع: ${METHOD_LABEL[payment.method || 'cash'] || ''}`,
  ]);
  layout.summaryCards([
    { value: moneyText(payment.amount, digits), label: 'المبلغ رقماً' },
    ...(payment.discount ? [{ value: moneyText(payment.discount, digits), label: 'خصم مسموح' }] : []),
  ]);
  infoLines(layout, [`المبلغ كتابةً: ${amountInWords(payment.amount)}`]);

  const details = [];
  if (accountName) details.push({ label: 'الحساب', value: accountName });
  if (payment.method === 'cheque' && payment.cheque) {
    details.push({ label: 'رقم الشيك', value: payment.cheque.number || '—' });
    details.push({ label: 'البنك', value: payment.cheque.bankName || '—' });
    details.push({ label: 'استحقاق الشيك', value: formatDate(payment.cheque.dueDate) });
    // The paper used to print the stored code — «bounced» — in the middle of an Arabic
    // receipt the owner hands to a customer. The label comes from the same i18n keys the
    // cheque screens use, so the paper and the screen can never disagree.
    details.push({ label: 'حالة الشيك', value: chequeStatusText(payment.cheque.status) });
  }
  if (details.length) infoLines(layout, details.map((row) => `${row.label}: ${row.value}`));
  layout.balanceBox([
    { label: 'الرصيد قبل', value: `${moneyText(balanceBefore, digits)} جنيه` },
    { label: 'الرصيد بعد', value: `${moneyText(balanceAfter, digits)} جنيه` },
  ]);
  if (payment.note) infoLines(layout, [`ملاحظة: ${payment.note}`]);
  layout.receiverSignature(profile.signatureReceiver || 'المستلم');
  return layout.finish({ footerNote: profile.footerNote || '', brandLogo: BRAND_LOGO });
}

/**
 * A customer or supplier statement: opening balance, every movement in order with a
 * running balance, then the closing balance. Used for the on-screen «كشف حساب» and for
 * the one-tap monthly statement from the party screen.
 */
export function buildStatementPlan({
  party, movements = [], settings, period, opening = 0, closing = 0, scope = 'كافة الأقسام',
  overdue = null, pendingCheques = [], digits = 'western', role = '', totals = null,
  statementDate = '',
}) {
  const partyRole = role === 'supplier' || role === 'customer'
    ? role
    : (party && party.isSupplier && !party.isCustomer ? 'supplier' : 'customer');
  const profile = settings.public || {};
  const layout = createLayout({ division: 'consolidated', digits }).start();
  drawHeader(layout, { profile, title: 'كشف حساب' });

  infoLines(layout, [
    `كشف حساب${partyRole === 'supplier' ? ' مورد' : ''}: ${party ? party.name : '—'}`,
    party && party.phone ? `الهاتف: ${party.phone}` : '',
    `تاريخ الكشف: ${statementDate || cairoDayOf(new Date().toISOString())}`,
    period ? `الفترة: ${period}` : '',
    scope ? `النطاق: ${scope}` : '',
  ]);

  // Summary cards exactly as the reference: invoices / paid / returns / due.
  // «المدفوع» is only money that settles this side (a customer collection or a
  // supplier payment, including paid-with-invoice); money handed BACK — a
  // refund voucher or a return's paidNow — is not paid, it gets its own card
  // when present. The returns card carries every deduction of the side:
  // returns, a supplier discount notice (at its applied amount, as the row
  // shows) and a customer compensation, so the cards reconcile with the
  // closing balance instead of implying a different due.
  const kindOf = (movement) => movement.kind
    || (String(movement.label || '').includes('افتتاحي') ? 'opening'
      : (movement.details || []).length
        ? (partyRole === 'supplier' ? 'purchase' : 'sale')
        : 'payment');
  const sumKind = (kinds) => movements
    .filter((movement) => kinds.includes(kindOf(movement)))
    .reduce((sum, movement) => sum + Math.max(movement.debit || 0, movement.credit || 0), 0);
  const totalInvoices = sumKind(['sale', 'purchase']);
  const cashMovements = movements.filter((movement) => ['paidNow', 'payment'].includes(kindOf(movement)));
  const settlingSide = partyRole === 'supplier' ? 'debit' : 'credit';
  const refundSide = partyRole === 'supplier' ? 'credit' : 'debit';
  const totalPaid = cashMovements.reduce((sum, movement) => sum + (movement[settlingSide] || 0), 0);
  const totalRefunded = cashMovements.reduce((sum, movement) => sum + (movement[refundSide] || 0), 0);
  const totalReturnsOnly = sumKind(['saleReturn', 'purchaseReturn']);
  const totalDiscountNotices = sumKind(['purchaseCredit']);
  const totalCompensations = sumKind(['compensation']);
  const totalReturns = totalReturnsOnly + totalDiscountNotices + totalCompensations;
  const balLabel = closing > 0
    ? (partyRole === 'supplier' ? 'مستحق للمورد' : 'مستحق عليه')
    : closing < 0 ? 'له رصيد' : 'الحساب صافي';
  // The opening balance is its own card under its own name: it is not money
  // refunded or paid, and the cards must read opening + invoices - paid
  // - returns + refunded = closing.
  const openingMovements = movements.filter((movement) => kindOf(movement) === 'opening');
  const totalOpening = openingMovements.length
    ? openingMovements.reduce((sum, movement) => sum + (partyRole === 'supplier'
      ? (movement.credit || 0) - (movement.debit || 0)
      : (movement.debit || 0) - (movement.credit || 0)), 0)
    : Math.trunc(opening || 0);
  const cards = [];
  if (totalOpening !== 0) {
    cards.push({ value: moneyText(totalOpening, digits), label: 'الرصيد الافتتاحي' });
  }
  cards.push(
    { value: moneyText(totalInvoices, digits), label: partyRole === 'supplier' ? 'إجمالي المشتريات' : 'إجمالي الفواتير' },
    { value: moneyText(totalPaid, digits), label: 'إجمالي المدفوع' },
  );
  if (totalReturns > 0) {
    const returnsLabel = partyRole === 'supplier'
      ? (totalDiscountNotices > 0 ? 'إجمالي المردود وإشعارات الخصم' : 'إجمالي مردود المشتريات')
      : (totalCompensations > 0 ? 'إجمالي المرتجع والتعويضات' : 'إجمالي المرتجع');
    cards.push({ value: moneyText(totalReturns, digits), label: returnsLabel });
  }
  if (totalRefunded > 0) {
    cards.push({
      value: moneyText(totalRefunded, digits),
      label: partyRole === 'supplier' ? 'إجمالي المردود من المورد' : 'إجمالي المردود للعميل',
    });
  }
  cards.push({ value: moneyText(Math.abs(closing), digits), label: balLabel });
  layout.summaryCards(cards);

  const rows = movements.map((movement) => ({
    date: movement.date || '',
    label: (movement.reference && movement.reference !== '—'
      ? `${movement.label || ''} ${movement.reference}`
      : (movement.label || ''))
      + (movement.chequeAmount && !movement.debit && !movement.credit
        ? ` — ${moneyText(movement.chequeAmount, digits)} جنيه (لا يؤثر في الرصيد)` : ''),
    debit: movement.debit ? moneyText(movement.debit, digits) : '—',
    credit: movement.credit ? moneyText(movement.credit, digits) : '—',
    balance: movement.balance === null || movement.balance === undefined ? '' : moneyText(movement.balance, digits),
    detailItems: (movement.details || []).map((detail) => ({
      name: detail.unit ? `${detail.name} (${detail.unit})` : detail.name,
      calc: `${toWesternDigits(qtyText(detail.qty3))} × ${moneyText(detail.unitPrice, digits)} = ${moneyText(detail.net, digits)} ج`,
      extra: detail.discount ? `خصم ${moneyText(detail.discount, digits)}` : '',
    })),
  }));

  if (rows.length) {
    layout.table({
      statement: true,
      size: 33,
      headerSize: 33,
      columns: [
        { key: 'date', label: 'التاريخ', width: 1.5, render: (row) => row.date },
        { key: 'label', label: 'البيان', width: 3.6, detailBox: true, render: (row) => row.label },
        { key: 'debit', label: 'مدين', width: 1.6, color: () => '#c0392b', render: (row) => row.debit },
        { key: 'credit', label: 'دائن', width: 1.6, color: () => '#1e8449', render: (row) => row.credit },
        { key: 'balance', label: 'الرصيد', width: 1.8, render: (row) => row.balance },
      ],
      rows,
    });
  } else {
    layout.text('لا توجد حركات', { size: 33, weight: 700, color: '#2c3e50', align: 'center' });
    layout.space(20);
  }

  if (movements.some((movement) => (movement.details || []).length)) {
    layout.space(8);
    layout.text('سطور الأصناف تحت كل فاتورة تفصيل لها فقط، ولا تدخل في الإجماليات.', { size: 25, weight: 700, color: '#2c3e50' });
  }
  layout.space(14);
  layout.docTotal(`${balLabel}: ${moneyText(Math.abs(closing), digits)} جنيه`);

  if (overdue && (overdue.amount || overdue.count || overdue.creditRemaining)) {
    layout.space(10);
    const overdueWidth = Math.round(layout.contentWidth * 0.5);
    layout.box({
      title: 'المتأخرات',
      rows: [
        { label: 'إجمالي المتأخر', value: moneyText(overdue.amount || 0, digits), strong: true, color: '#b54708' },
        { label: 'أقدم تأخير', value: overdue.maxDays ? `${toWesternDigits(overdue.maxDays)} يوم` : '—' },
        ...(overdue.creditRemaining ? [{ label: 'رصيد دائن غير مخصص (خصم من المتأخر)', value: moneyText(overdue.creditRemaining, digits), color: '#1e8449' }] : []),
      ],
      width: overdueWidth,
      x: layout.page.margin + layout.contentWidth - overdueWidth,
    });
  }

  if (pendingCheques.length) {
    // Keep the cheques title with its table: title + gap + header +
    // first row must fit, or the whole block starts on the next page.
    // A cheque whose stored status is unknown is listed and labelled
    // «حالة غير معروفة» in its own status column — the title names it
    // too, so the table never calls it pending and never drops it.
    const hasUnknown = pendingCheques.some(
      (cheque) => chequeStatusLabelKey(cheque.status) === 'cheque.status.unknown');
    const hasPending = pendingCheques.some(
      (cheque) => chequeStatusLabelKey(cheque.status) !== 'cheque.status.unknown');
    layout.ensure(12 + 51 + 40 + 66 + 70 + 12);
    layout.space(12);
    layout.text(hasUnknown
      ? (hasPending ? 'شيكات معلّقة وحالة غير معروفة' : 'شيكات بحالة غير معروفة')
      : 'شيكات معلّقة', { size: 33, weight: 700 });
    layout.space(40);
    layout.table({
      columns: [
        { key: 'number', label: 'رقم الشيك', width: 2, render: (row) => row.number },
        { key: 'bank', label: 'البنك', width: 3, render: (row) => row.bank },
        { key: 'dueDate', label: 'الاستحقاق', width: 1.6, render: (row) => row.dueDate },
        { key: 'status', label: 'الحالة', width: 1.8, render: (row) => row.status },
        { key: 'amount', label: 'المبلغ', width: 1.8, render: (row) => row.amount },
      ],
      rows: pendingCheques.map((cheque) => ({
        number: cheque.number || '—',
        bank: cheque.bank || '—',
        dueDate: formatDate(cheque.dueDate),
        status: chequeStatusText(cheque.status),
        amount: moneyText(cheque.amount || 0, digits),
      })),
    });
  }

  return layout.finish({ footerNote: profile.footerNote || '', brandLogo: BRAND_LOGO });
}

/**
 * «ملخص اليوم»: the day's numbers per division and consolidated. One row per division,
 * a totals row, and the day's cash position at the bottom.
 */
export function buildSummaryPlan({
  settings, day, rows = [], totals = null, cheques = null, alerts = [], digits = 'western',
}) {
  const profile = settings.public || {};
  const layout = createLayout({ division: 'consolidated', digits }).start();
  drawHeader(layout, { profile, title: 'ملخص اليوم', meta: `ملخص اليوم ${formatDate(day)}` });

  // «الصافي» is computed here, not supplied: sales - purchases - expenses. A caller that
  // passes its own net cannot make the page print a figure that does not add up.
  const netOf = (row) => Math.trunc(row.sales || 0) - Math.trunc(row.purchases || 0) - Math.trunc(row.expenses || 0);
  const body = rows.map((row, index) => ({
    index,
    name: row.name || '',
    sales: moneyText(row.sales || 0, digits),
    purchases: moneyText(row.purchases || 0, digits),
    collections: moneyText(row.collections || 0, digits),
    payments: moneyText(row.payments || 0, digits),
    expenses: moneyText(row.expenses || 0, digits),
    net: moneyText(netOf(row), digits),
  }));

  layout.table({
    columns: [
      { key: 'index', label: 'م', width: 0.5, render: (row) => toWesternDigits(row.index + 1) },
      { key: 'name', label: 'القسم', width: 2.2, align: 'left', render: (row) => row.name },
      { key: 'sales', label: 'مبيعات', width: 1.7, render: (row) => row.sales },
      { key: 'purchases', label: 'مشتريات', width: 1.7, render: (row) => row.purchases },
      { key: 'collections', label: 'تحصيلات', width: 1.7, render: (row) => row.collections },
      { key: 'payments', label: 'مدفوعات', width: 1.7, render: (row) => row.payments },
      { key: 'expenses', label: 'مصروفات', width: 1.7, render: (row) => row.expenses },
      { key: 'net', label: 'الصافي', width: 1.8, render: (row) => row.net },
    ],
    rows: body,
  });

  if (totals) {
    layout.space(14);
    const width = Math.round(layout.contentWidth * 0.6);
    layout.box({
      title: 'الإجمالي',
      rows: [
        { label: 'المبيعات', value: moneyText(totals.sales || 0, digits) },
        { label: 'المشتريات', value: moneyText(totals.purchases || 0, digits) },
        { label: 'التحصيلات', value: moneyText(totals.collections || 0, digits) },
        { label: 'المدفوعات', value: moneyText(totals.payments || 0, digits) },
        { label: 'المصروفات', value: moneyText(totals.expenses || 0, digits) },
        { label: 'الصافي', value: moneyText(netOf(totals), digits), strong: true, color: '#082820' },
      ],
      width,
      x: layout.page.margin + layout.contentWidth - width,
    });
  }
  if (cheques) {
    layout.space(12);
    const chequeWidth = Math.round(layout.contentWidth * 0.55);
    layout.box({
      title: 'شيكات اليوم',
      rows: [
        { label: 'شيكات مستلمة', value: moneyText(cheques.received || 0, digits) },
        { label: 'شيكات مصروفة', value: moneyText(cheques.issued || 0, digits) },
      ],
      width: chequeWidth,
      x: layout.page.margin + layout.contentWidth - chequeWidth,
    });
  }
  if (alerts.length) {
    layout.space(12);
    layout.text('تنبيهات', { size: 28, weight: 700 });
    layout.space(38);
    for (const alert of alerts) {
      layout.text(`• ${alert}`, { size: 26, color: '#b54708' });
      layout.space(6);
    }
  }
  layout.space(10);
  layout.text('الصافي = المبيعات − المشتريات − المصروفات', { size: 26, color: '#6b7a75' });
  layout.receiverSignature(profile.signatureAccountant || 'المحاسب');
  return layout.finish({ footerNote: profile.footerNote || '', brandLogo: BRAND_LOGO });
}

/**
 * Any 3.8 report as a document: the same lines the screen shows, label and amount,
 * so «ملخص اليوم» and every report can be printed, sent and shared.
 */
export function buildLinesPlan({ settings, title, subtitle = '', rows = [], columns = null, totals = null, digits = 'western', notes = [], tableOptions = null }) {
  const profile = settings.public || {};
  const layout = createLayout({ division: 'consolidated', digits, measure: canvasMeasure }).start();
  drawHeader(layout, { profile, title, meta: subtitle ? `${title} · ${subtitle}` : title });

  if (columns && columns.length) {
    const body = rows.map((row, index) => {
      const cells = { index: toWesternDigits(index + 1) };
      columns.forEach((column) => {
        const value = row[column.key];
        cells[column.key] = column.type === 'money' ? moneyText(value || 0, digits) : String(value === undefined || value === null ? '' : value);
      });
      return cells;
    });
    layout.table({
      ...(tableOptions || {}),
      columns: [
        { key: 'index', label: 'م', width: (tableOptions && tableOptions.indexWidth) || 0.5, render: (row) => row.index },
        ...columns.map((column) => ({
          key: column.key,
          label: column.label || column.labelKey || '',
          width: column.width || 2,
          align: column.align || 'right',
          render: (row) => row[column.key],
        })),
      ],
      rows: body,
    });
  } else {
    layout.table({
      columns: [
        { key: 'index', label: 'م', width: 0.6, render: (row) => toWesternDigits(row.index + 1) },
        { key: 'label', label: 'البيان', width: 5, align: 'left', render: (row) => row.label },
        { key: 'amount', label: 'المبلغ', width: 2.2, render: (row) => row.amount },
      ],
      rows: rows.map((row, index) => ({
        index,
        label: row.label || '',
        amount: moneyText(row.amount || 0, digits),
      })),
    });
  }

  if (totals && totals.length) {
    layout.space(14);
    const width = Math.round(layout.contentWidth * 0.55);
    layout.box({
      title: 'الإجمالي',
      rows: totals.map((row) => ({ label: row.label, value: moneyText(row.amount || 0, digits), strong: row.strong })),
      width,
      x: layout.page.margin + layout.contentWidth - width,
    });
  }
  if (notes.length) {
    layout.space(12);
    notes.forEach((note) => layout.text(note, { size: 26, color: '#6b7a75' }));
  }
  layout.receiverSignature(profile.signatureAccountant || 'المحاسب');
  return layout.finish({ footerNote: profile.footerNote || '', brandLogo: BRAND_LOGO });
}

function itemName(item) {
  if (item.division !== 'meds') return item.name;
  const attrs = item.attrs || {};
  const size = Number(attrs.packSize);
  if (Number.isFinite(size) && size > 0 && attrs.packUnit) return `${item.name} ${size} ${attrs.packUnit}`;
  return item.name;
}

function qtyText(qty3) {
  const value = Math.trunc(Number(qty3) || 0);
  const whole = Math.floor(Math.abs(value) / 1000);
  const fraction = String(Math.abs(value) % 1000).padStart(3, '0').replace(/0+$/, '');
  return fraction ? `${value < 0 ? '-' : ''}${whole}.${fraction}` : `${value < 0 ? '-' : ''}${whole}`;
}

export function formatDate(iso) {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || ''));
  if (!match) return String(iso || '');
  return toWesternDigits(`${match[3]}/${match[2]}/${match[1]}`);
}

// The product mark, printed until the owner sets his own company logo (4.1).
export const DEFAULT_LOGO = './assets/logo.png';
// Footer signature logo (Ali, 2026-12-22): always this mark beside
// «المستقبل للدواجن والأعلاف», whatever logo the header carries.
export const BRAND_LOGO = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAQAAAAEACAIAAADTED8xAAABCGlDQ1BJQ0MgUHJvZmlsZQAAeJxjYGA8wQAELAYMDLl5JUVB7k4KEZFRCuwPGBiBEAwSk4sLGHADoKpv1yBqL+viUYcLcKakFicD6Q9ArFIEtBxopAiQLZIOYWuA2EkQtg2IXV5SUAJkB4DYRSFBzkB2CpCtkY7ETkJiJxcUgdT3ANk2uTmlyQh3M/Ck5oUGA2kOIJZhKGYIYnBncAL5H6IkfxEDg8VXBgbmCQixpJkMDNtbGRgkbiHEVBYwMPC3MDBsO48QQ4RJQWJRIliIBYiZ0tIYGD4tZ2DgjWRgEL7AwMAVDQsIHG5TALvNnSEfCNMZchhSgSKeDHkMyQx6QJYRgwGDIYMZAKbWPz9HbOBQAACb7ElEQVR42uxdd5xURfKvqu73ZjaQMwKKRDGDIkbMOethBANn1tPzzD/TeeZ45ozxjOiZMJ4RFRRRURCULChI3DThve6u+v3Rs8Owuyy7C3onbn9G3J19+VWub1UhM8NvvgREhACsiCgVxN9PM+eeFb7xrmilkFwc49v/CfbYDawFpeo5jACKWGQhHToAN2Nq/Oij8uxzibnzrGN6+51wt93QWSDViGsTEWYlIIEuuGAQAAQAYHAIClCqv2hev+el/ytnRSGWmECDosyoB9wVVybmL0CtgRkUIgAvXwIiAlgfiTEIWwkCJIinTYnvuRufHa0WLQ4BGBHatqa+GyKAIGKDad9fgNIaACRTmZ00GcaPt9O+VfMXQZQxgOq884v32lMZZk3N5N/MAE0T/whiSYVxOhOd/ZfwoYeKkCSpMWIEIIUMYCd+kRh2BIoggNRgHgAQYXaoA1DkfpydvvUWGPVoUWVKAUCgjULJGu7aBdt1EFgNE/kDijAwow6AyIGYTz8xLzyDb71LP3yvDIfV4t8h6htuIEAmQGjWAM0M0FjKBwAgYQeKuLIiOnpY+NpbYahZGIzz5CTskEBe/Le54ELdrr2Ls4oCpxBFyFsnAKBDInLLl8UP3M933J74+ZcQQMKA2Yo4YqUA4hYtMCwCABSsTagCAMggCCwsjDogUq6yMvvyCzjqYfp4XGicBkAilwhQkDVK1rg9dmsxcBCwAFEz6TQzQCPNHkARcGAUKltWkR12aPKd94NEKNYgCyB4Uc3CqCmYMTN9xlktHnmYiooNgAYHqACAABjALPzRPv2Uu39U4vvpSQAOE8wGnMVqS8YCsAigYI7aV+IAQUEGcQDAqDWAsgt/Nk8+Cw8/iNOmJgFQk4QamIWFnBUixWiZk1ttg55FlWomnWYGaLzlAxaZYnHR8SMS77yvkkVisgCAhDmpLCIIjlGFlHj2mcqff0qc9xc1cBto25ZNZBb+wpOn8usv05tvqJ8XJwEwocWxsEGRAntGECBIZyF2WKSlxlWweFvGakUAdvbs+OGH5LFHw/k/E4AKAkZBduAcVvsFwOKQBAD79au+xubVzACNdnzBOFCBMhddlHj51SAZiM3WtkxQQImAoAqpdOxYHjs27tzBtmonJpZli1VZZQBAABhqYGbLgkJS81wKARf8JEsW2fXWI2cJyCIAiKJAFCAoB+AmjMs8+hg9PzpcvFQDQBiKOGFb22BCEQckANyiGAAAm+m/mQEav1isCnT29Vfk5tvCQLNxNUhfRFb8JoIWQJMGUAsXy8LFOXmstSAKs1hGFARAqc1pgoGWRUujTz8uOuIootABeJudbWy/m2rf+4959ZXwo8+L4myAwIlAnANnVvZVvJ+Q+yEQFgAXmWbPt5kBmmYACSGasjJ37oVFzjHpGtEdLJCsKziBmQFQEyIJoDBDYdZCRABqBDlFBBEZIASI7n+QN9vYVGXtogXB3B/j76fh+C9oymRKpUsBlEIJtXUOjFl9pJQYAdSMGc0Us44t/C0SYShiGbVOXfOP4NLLdRiKM7iKIFEhA/htEL2gxwIV4f/KsAoGAAAGdMBQUupio7MRVbM7E4gOUcQBEzOI1D5IHTegFUcm2nOPkjffRBYhQuBqvdK8mhmgfuEvDKjsLwuzWw1OLvxJIQlwHaYL5kicC4kyT/TVNIorGUuAuNKR8oTMAEiIjgEAiFApEQAREIYanFSLf7DGd0BE4AAiXUQfvVu01TbWGAoUNTvDv//1q8swAUTHiJh97mn103ylCFhQ6ia+PE3XpP5aRL8SlYrIylsyiw+pCpEQAYA4B84CuxXHLNhLqlddqgABBYS16CCT4osucFGkggAjA8y10nTNq5kBagV/RCvnmJ5/MURw1QGZtXBkxNXb7iJ56q7T4qr9J6zrFlgwhliHKnj3o8wxR5gFP0MigUqBIDgHjnP/MgNL7iOFn2ZK+6OaQMIMSplvvuHthhRlYkOIbCVPwfVaTiBYTZAC2CBQTw1FUY+dU5PuV3dwRtCCogMbRdEGPdVZpwUH70cbboSAVM1OWIvHxP/fCVSnO5rXH8wHsA4CnX7wQTj55EQQEjsBzlv5vyMG8Bs5EEJtrUEB27YNbrolb7WZGrARde8BbdpBcSkkQyAAASEFWutQY0lLLi4mAMXNKbT/ufWrh0ERwAHYr74MAYSFRRBz1Obhng0nCVldxKYGTa9qe/9NbR5oyBWQAIPVKoEK1LLl8uF78uF7AuAIMFHMidAFCgEIEJQCIBdqbNfetSw2hxzR5uyzgLk5j/bHYgAhUABq9qwQQIjBrSC6GiSYp1TJ/4uyssUONTzjmlEgxBVBowbgoLHxtIiIChgkFkuiFRIQIjCQMEZpzKSl2q9ClYs50Y/zUgCJ40/BaoOwmez+MAwgAIpcFMHSJZijSqjTGcX6DlH377hKlVP3jmvvlvytMAqAqz6TiCCyt/KJclyJCITZ2MKWWyePGcYi2Awj/YNpAEEgl41cVZUDIKlpltROY+XoplAhFIRHoSDVhQV7iQAR5t2KRts2a3iT+fjpiuhtjikINbDggYdgkFhdgVvzWhdNIABArTAIc64s1C/qG2WT+HiqoA/VryT1peGeQ9O1QC2lg/nzCggIA4AVKdK41y4o0mz9/yF9ABFVXKRbtlEAQh7AVpDrLfAIZEVYiFdlr6+U8MoVhyECF0SLpJDi17oqkLqYqoC7pPB/RITGYLf1Vd/e0pCsRfNa1xgAUcQRade+rYfOSA1jpu44T71RHSLJxdRVzt5AJEREZGYQQZ97qsvPXhM2htoqRlbnZyMKgOvYJWjdBpo1wB/UBGKxBNKrFxfAeGR1YtZzhi8IFkRFyEgiQI7JMYjXER7ok+OrvDONABAQgBL0yB+ss7b4V1d9ORQUUKsOhASOoTkR9gdkAARUAHrgVgygpHYAJx8YEsRqy0copyWQiEDEKsMC7AAMArVv4zp1lnYdVNt20roVJpJMxDaGsgpZssyWL9ELF6hFi5XJYfe1VqIUC4AwCjcslLSCgnFljxwEV5g5KPVrDERUAC4MEYChrtrk5rXmgYf/dQ3gAQBbbOyKi3QmI4iegqqtoJperSAIokYFItaZ2AECZPv1hc03w8Hb4pYD9YYb6DZtVcuWHpGcByV7DcOZFCxd7ubOjb+cxJ99or74jH+YidblishAgXONsnlq+93S4F281Y9RGVc77M0ssPaM67XzKH8TODSgWJPafvviCV9AQN5yWcEAgrn/FCAqRJTYIEAEIBv15X32D/c7kLbaAlu2Ik/iAAygnPXmvjALEgIKohCAQgKVpzRXWWY/+yJ+9TV86aXgx7khAARKAFkcAJCshgHyBTcrHragFGiAwtdQGK7N2WNKQWyz/XqF479QrVsBS7Mf/D/HSL9BQYxzVukg8/fL6cp/BAkt1ub9QfagGSTWCsVhbB2AadMW9t5DHX2MHroztWjBAOhiME4IFSnQAdRKd+W8BccoDCzOAy6UFpXLPPHiRdnXxvCoh4KPPw0BXKgEBFloRWSH8hReW8rXmV3Dumye6i+oGgeHEQG9805y6FBgQcJmYOgfiwEEUNigCsyUb+w224SZGBQSOwEERB/AMcaCgAOQgYP46GHJgw/FXr2VF8A2BgxEIeWCoyIVFba8AsrKKMr6eDsnAmnRSrVtp1q18kgED0AC68g5RGRFoBQBiLOZf/87vunW8PPxIYAkAnIOc6k0L+lx7TBAtaJwmsRYe8YpxXfdR9ZKcyLsj8cAgh4Sr6jqwIOKXn0FikMyDgDQOWQwALZte95zN33MMXq3PYKipACAM04EkJCUraqMXx5Nk76VOXPVgp+5YrmkUrK8gtJx7hwqgJYl0roldewgvXrRgM1g4OZqy02DNp1zysE6BhBwqBWCclE2++C9cO2NyQULg1CzCDAzYHUauo7YK62MU1oVA6wwT3MMgEgCBOkWJcHb7yYHbc1xjEHQTHZ/KBNIEJCdI62zb72O++8fsDgGBrAlJbLttuqg/YMDDlDrbwgAIo6tI6UIURgZmVDZVGU8Zox8MQEmTqCJX6qKlAYQBaJDYScMWoSERTwwB6zXFb16wk7bwt4HJnbfVbftAADOGCYC4YAUEGVmz3EXnx88OzpQ5JTyfbXyQdq86V9DtBeWa66kFgo4oDqEC7kUtVYQ2dRmmydeeUWv3wPjGLUG9MHeZmjQH8AHyJvWjC59wIH8/ke83dBg152C/fbFzTYRoBCAnUFBQQJcycGvrnAHBlAA8Zw58etvyIsv4sefBFFGA0hJgE7AiXeJARFRkEUcE4ABcOt35xFHJY4/OdiwFwOQybIKwDkMQgdg7rrbXXB+USYDofYBIpGmMEDt6oLCv6Iijl3lgI2LH3003HorBGBjGVFRc3r4j8IAPnml4vlzIV0Z9tskF6hxWWYBFRJ4sLDUMKkRUUDAOESAQBMpAHDg7FffmJdeoqcf19PnBASslLgcCIIIBMEhkoQKnFjjAOIO7dVxRwdn/zXotoFYJygAFkGBCrJvv5saObLV/LlYgwfqirXVMI/y9F5PeU3uT0qLsdm2rej888OT/6zbdgIABBHrIBfHwkKjEfI4kZybXxBDJWpOKv/+GMB3WEPfqp+dGMciRpEGUEpRA3DCImBNJM6RTuhAAYBZujh+4CH55+160S9K+dSvIAk4EkAHHAKiRotKRXEM4Lp0xSv+L3nKqQQk1hGCZaFAx99/Fx07oviLiZAIyFqphmk0nAFqZTRqMQCCUoE45xzHfXvRoYfQAYcGm29GJSWwAshUd1El1vA3AMAYCZBYMTb3qf49MIDH5PjuziKsVFCjQLaysnL5siXLli1bsmTJkqXL0+k0ABBRMpls165d586d27Rt06ljp6Dag2TrxDlKhAJgZs6Kr/w/9+QzpQBclFCxcSDkW08gEFJONSiFcZwF4CMOS955t+rQCYxBpcFZCgK3dHF62OHhex+pRAjW5KA+dfJArU4ttUFBXFceDRGRCIk4MhEAkub+/XDLjWnAxq7HBrpjR92qBSRCEQRrOZWyFeWuvFxXpKiijKvSwIylxbxRX73DUOrYhRwLIuW89mYG+D0wADOr6jjgsmXLpkyZ8t1333311VdTp05dsODnJYsXlZVVyCp2b9u2bbdu3QYMGLDbrrsN3Xlo7969AQAsWxNjUZIAMs88L387O/h5AYQJMCYXzBGfiUYREWLFoQsBsnG82SbBQ48EW28FxpJW4hi0ssuWZvfbPzF+PAUq14Ju1fl2WbmBV/0MUOOvllBDAGzAMQLYXF0NQKAAURyDCLIwgK6O6voz+s2k+3py2SXJk04Dx6gARTV3Z/kdMIA/0VdffTVmzJhPP/100qRJCxcurLWZj5ysVNdSu3NJmxYtd9hppxNHjjzwoIOIMI5ipUDpMPpuWubww4qmfkc6gRIhEjMDkGc/BBFUiCw6gGyUbt9e/evJ0j33EmtFoVhHQWjm/5jdfY+i73/AUIFbgfupnwGoFpOsmgEEAFkQSRAUEDoCFEUCwMbPjUIEBkBBJEAiEXQ+34GoQJBQjIms4GMPJkb8GWxMKmgm/9+BD+DF/xtvvLHvvvvmycIrBClYq+If/y8hKkDrrJeFO+ywwzXXXrvTjjs6a5UABDqa9kNmrz2L5/1ImrwUL0QoECKAOAEkBcam27TUL71ctNPOzsRah8AWlM5M+jLaZffiinJEReCgSWjqvBMvddlOlGukItVoCiYgx8AipMi7/SBCSJCDlFajxAUBFQUKslHVZpsUjftMJ5MoIs0+cVPXrxWHlpWXN+idc/vss89pp50GAEEQiIhzzlrrnGPmeoD71e4DW+ciZ5lIaaW1/vjjj3fbddd77rlHae0IXRyr/n0Tjz3KySRKHfXHKwjJWQp0aVmFPero+KuvKQiFHSgtxiQ3Hxj+85aYGQl/Nf+yGsAhgszA6CSnSZABXK6egdkxOwCmPJYORNjZyDCInvcTzFuIiNws//93GICZPU2LCBUsZnbM3hC68soru3XrZq1VSjWtWkWYnXXWWq01AJxxxhl33HGHUkoIOc4kd97ZnXGqs66wAt0bVb5ejAAUILPjMCj+eUE0/GheugQJvY/CJg5GnCCnngRxDNQU81pq5QryUqBmNztE8ALf9yRFrN1HbuXfMRdOExClJBFA87iC/wUTSJywMClFBbEda20mkxGW4qIiHeaiN1EUJRKJ559/ftiwYVpra+0auhaeBwDggw8+2G67ba2xSut45ox48Nal5eWOyFN8nUKYQUiFJo7jkSe2fOhhMYaVUixAaCqq0jttWzr5Owk0OgdroAikVjAA6w4rVTdErR1mzX/p2UdrjGxqyLZFH31EBATUHAT6rzGAcy5vygPA999//8UXX0ycOHHmzJnz5s1bsmSJMHdo375X79577rnniOOOSyQSXnIfcMABr732mlLKNQygX49voLU2xuy3336vvvoqMyMAEKUP2DcY8yYFipyrISQLewyBKAxUZGJ48smio44RGwElQAyoIPPGq7j/wQkFwojCTSayBjNANUR8ZQbwjkQ+mUCgMCCTNeaO24vP+guaWHSIzVGg354B/I6e9KdNnfrySy+9PmbMhC+/zGQyq9plxx13fPHFF9u0aUNEkydPHjx4cBzH9fi+DecBACgpKfnmm2969uzp4pjCMHPeufqW21wiCI2pzQCeCn3jaALlnM2uv37xF59Rm3aCQELALFqlDj+85IUXOKHRNp1LazcCw9VtXwOBt+IgIkyBsM327lcy7lNq01qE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+uqrrxYvXkxEXD16yN/4p59+On/+fKVU025fRJRSS5Ys+eGHH4iosQfx9KS19hdgrfW/+mlIriAVU1tZrRXdVfvVLFu2bPTo0bNmzcrfDhaMSVVKTZ8+ferUqU242RWr4VO6an0o1soqlUqE6XGfcq5hyRqVn1g/lFJ8a8ZftwuDP/7MmTPXX399ALj77rt/7ZP6u/vrX/8KAP369VuwYIH/0n8/fPhwAOjevfv06dOdc429En+QSZMmbbDBBlrr++67r1G343efMWPG6NGjv5n0jX8Fs2fPfvjhh5955pny8nJ/NH9h+XeUv87cFKm11D3Jt/GurKzcZpttAGC99dabPXt24an9D4899lgikSCl/M027exNpn40KteusGrfvddKNxhjjIjMmjXr/fffr6qqWosPtJ7TjRgxwguCnXfeue7RgGv1dKNHjwaAIAgA4PnnnxeRTCYjIg8//DAA9OzZEwCGDRsmIrEfW9gYBrDW+gl2ALDV1oO8MHINeC+enh566KHSklK/+0UXXvj86NGdOnb0v2688cZjxozJC/50Oj1z5sxCNvj++++XLVvmN1jzt+aflZcUW221FQCcd+7fRCSKIlc9tnTJkiVdu3YtKioKg2DgFltKUymw6QxgFVqtMwCpl/695r3T/D0/+uijrVq18rc9ZcoUTwe/njD+6quvgiDYfvvtt95669atW3s559aMk13BqqFt5s2b16lTp06dOp1++ulEdOutt3phtnDhwvbt27dt23bKlCk77bQTAFxxxRWNkqn+6Y0aNQoADjvssG0GD27bulVZ2fKG3I43OO+55x4AaNOmze233bbN1lvnDYRL/+///nbOX/3PRx11VFVV1YQJEzbZZBMA2H333adMmbJgwYJ99tkHALp06eK16BpKLv9qxo0bp5QaMmTIwoUL+/TuU1xcPHHCF54H/Ky+G2+8EQCuueaaPffYs7SkdOniJSJiXaMVODR5dp/ROkKsHDjIpTOyZhrA3/Ntt90GAC1bttxvv/284nv//ffXnCLrOePhhx8OAJ988sn5558PAF988cUaWkGemApFoxeK/nQnnHACADz44IOffPIJAJx33nl+s2uuuQYA/vGPf4jId999l9cDc+fObSAFM/NPP/3UuXPn0tLSH+fNO/H4EwDgm6+/FhFTb3NIf2Evv/wyInbs2PHjsWNFpKqq6qKLLtxowICnnn7KX+Fbb701ePBgANhtt928xeh/bdu27YYbbggAQ4cObdGiBQDsvffeX3311Zq8Nb/j7rvvDgDvvvuuiPz7hRcBYKP+/efPm++PvGTJks6dO7dq1aq8vPysM84EgK+//KppjAdNmllJlsgGYQqg4rZbpAEtOFf7Du68804vgd555x0RueKKKwAgkUi88MILa90092ecMGECEe2www4icu+99yLiY489JiJxU6VX3ozee6+9999//3nz5uUVgtc2SqktttjCOTdx4kQAOP7440WkoqKiR48enTp1Wrx4sd9y5syZu+66KwB06tTJU0D979WL/3POOQcALr/8chHx/Pzyv19arQr117zjjjtqRZ9+/ImIVFZVeYu+srLC808qnRKRTz75pLi42KuCG264wTl35513hmEIAJdeeql3P7wBVlxc7K27JpCjsUZEPvvsMwA4+OCDvcgXkYsuvAgANt988xkzZojI3XffDQCXXHKJiNx0000A8MLoF5rIAE6T/zRqaKslbRCr2rSNZ81yLNzU/uH+BXz//feJRGLDDTecMGFC/p6feeaZ0tLS7t27l5eXN9CWbdRJR44cCQAvvfQSM48dOxYAzjrzLBGJTVwojYwxDWQ/a20cx0OHDvVUcuaZZ3rW9QR66623AsCoUQ+LyA8//AAA++67b/5ljxw50r8/f21xHN98881KqU033dS7nvXrnKqqqm7dunXu3Hnx4sXM/OijjwLAP//5zwYywIEHHggAR/xp2KSvv/Yi//777x80aNAjox5mdp64e23Yi4jCMLz++uv9pfq52a+88kr+V+fcXXfdBQDbbLNN05SAN2/uueceInrsscf8N56sTz31VK95li1btsUWW5SUlMyePZuZX3rpJQD4+1VXNc1gbnQiLLcIQQR220317InOAa1RDLGsrCyKojZt2nh96kNavXr1SiQS/onUH6PMC9oGBuP8kMNPPvmkbdu2e+yxByL27t27uKj4s88/AwBVHcn18XgfFlxtZNY5p5R6/c03Pvzww9122bVz585vv/OOjyT6HX0Y0cetW7RokUwmf/rpJ29FKKUmTJhQVVWllCJCY0wQBEceeWRpaSlVlyvVf0epVKqsrKxnz57t27f3twMAM2bMWO2+HgRw4403Dh48+Nnnnxs0aNAlF198xZVXnHLKKRMnTjzhxJG7DB36wH33HXLIITNnzRSRMAy33377/I1suOGGYRiKiNbav4Vvv/3Wi2poUj2Gv9ru3bt7qeQnUvovb7/99h49enz99ddffvnl1KlThwwZssEGGyBir169AGD6Dz/4fEWjia9uDUBoqj+W0KoVM7ENYkzkSGcA0k8/xcLWRE1uvuNjW8aYo446CgD69+8/fvx4EXnttddKS0sBoM5wXq79PLMxpobZ7aVRParQ80kcx/369evRo4ff3Tm3Uf+N2rZtW1FRkRddIrJkyZJx48ZNnz49b9PXL70GbzNYaz1lypS9996biH744QcRyWazIvKvf/0LAC679FIRKS8vX3/99bt06ZJKpUTkiCOOAIBrr7vWyzAfz/FG8NNPP12/ZvfXv2zZsg4dOmy00UZeEs+YMQMR99prr4Y7wel0+u67795g/fU9VbRs2fK2f952xBHDFJEnrFtvvfXKK6/0f/3LX/6ybNmyuXPmeE9g3/32/frrr7OZ7JFHHgkAO+yww9KlS5ustL1Z2HODDUpKSn788Uf/TPIq9KCDDpo3b55S6oADDvAbL168OJlM5oN4jT0p5El/BRvk59xXfyypQgaINBnA8vW6xAsXOBFnVz2IvsErm82edNJJANCqVavzzz/fm5t33XVXPa/fv2wRmTJlyiuvvPLSSy+NHz9+yZIleWJd1Y5e7++8885FRUW//PKL3/6ggw4CgO+//z5/xuuvv75Dhw7+9Z944ok+zFfn8/VX8uyzzwLA4YcfLiIXXHABADz33HP5QKe3sk444QR/kMGDBycSiUWLFonI7Dlz2rZps/mmm4iIsVZEHnloFAAcdPBBq6Vg/1djzIABA1q3br106VJPQB06dNh44439X1dLE/5+RWTpsmWPPPLI1VdfPXHiRBGZN2/eXnvvpbTu2LHjXXfdZYx5+OGH11tvPS/7u3Xrlg/dalKbDNgYAHbaaafFixc32QnOx/i9Zf/MM894sv7iiy+Ki4tbtWr1/fffp9Ppli1beivLs8eGG27Yq1cvzyeNZoC6h83XoH5aMYsu0miCMAZIHXWUE7HWWrZrZY6i5/KioiIAKCoqeuKJJ/L+QG0l4GluwoQJe+21V6FCa9u27THHHOPDRyJijPVawq2YYJJ7xD4D8OWXX/otL7zwQgD48MMP/WannXaaD+39+c9/3mKLLQBgzz33LIxD1+aoQw89lIjGfvRR3jA9//zz8xpg5syZiLjnnnv60/nLnjZtmv91u2226dSmbVVllYhE2WjTjQaUlpT6v+ZvvM5X6/lcRIYOHYqIs2fP9gccNGhQu3btli9fTSQ0H7H1DkyhIr3jjjtatmzpRVJJSQkA7L///iKycOHCc889t127di1atDj77LN/+WXRfffcu/FGA9q2aTN8+HAfSl6TMKi3419//XVE9JExETnkkEMA4IEHHvAk0adPny5duvhziciee+5ZXFzsZd+vzgBWoQkSVQCpUQ+LiDGRY7fm/Qfz0ZJvv/32/vvvnzRpUl73WWvzSZZCgvvkk0/8GzrggANuv/3222+//ayzzhowYIDnhL332uv9997LC4m8kMszwGWXXQYAb775Zt7ty4scn5YaPHjwvHnzvIu5//77A8CNN96Yf7uFD9pf+T777ENEPkwxddpURNxll13yp1u2bFnbtm032mgjv/Gxxx7rI7D+vo44YhgifPfddyJiorhvzw036LG+55waj8if3ZtJhU/jmGOOAQAfghSRgw8+mIi88VZDdniv2t9IYcrCU08URel0Oq+Nr7nmmhkzZnz//ffeJHvwwQf98ZcsWfLzzz/nuSWdSi9ftjyveFfFqzW+94xX40b8+vzzzwHg6KOP9r/utttuiDh37lx/nXvssQcRzZkzx//1+OOPB4CpU6c2IWBYNxQi/2XtPzlNEWFlaUk0deraGhuRfxCFj8ALtm+//XbIkCHrrbfePffck4+TOOfKysr69+9PRI888kgNB+C1117bc889PRscMexPeRmfj8lkMhlr7YMPPggAPvQpIl5m33bbbel0unPnzu3bt/cWfDqdFpG5c+e2bdu2U6dOS5Ys8a/Kexp5ShKRSy65BAB8xjSVTvdYv0e79u2Xly3PuysDBgxo3759WVmZiFx00UUA4EMo+bDv66+/npPfAweWlJQuXLjQk1ShJZNPx+Z/8A/Nn92HTUXkr+f8BQA+/2yciMTxCubPu0z+mgsPmz/UiSeeCAA77rijfwJ+ffnll16D5XVOXhb4X6MoKrQ/a6spfw5bLYlqQCr8lwsWLPjmm29EZNGiRUXJ5LZDtvEDWDx7e7EoIieffDIAeDtNRC6++GIA+OCDD5qgfBrvNSMJC22yqe69IYisIfbTRyG8s+/9/Xzki4iy2eyIESPGjx+/aNGi008//dVXX9Va+z/dfffd06ZNu+iii44//vhsNpvNZqMostZqrffbb7+33nrrrbfe3HXoTs8+9/zAgQOHDx/+4YcfZrNZj+5KJpNKqY022ggAZs2a5a+kXbt2ALBs2bKnn3564cKF55xzTp8+fZg5kUhEUdSjR49TTz31l19+ee211xDROedRYoWxi+22284LdQAoLiraatBWS5csmTVzFgAYY7TWHTp0WL58+bJly3yMHwAWL17sj9C/f38AmD17du5i2rfPZNJRFBUe34eSrr766v79+++zzz4+lpoPT3mLfN68eX5LH0+bP39+PnqXR5h98803++yzT58+fTzXFR5cKXXbbbeNGjVqxx13fPnll/v06ZPNZj1JDRgwYP311//2228zmYzW2p9XKcXMWutHHnmkX79+/fr18znsXIVJ/qSIWmt2rry8TGmdP1cUZyd9+83sObM92vSOO+7YeOONN9tssz//+c8dOnTo3bvXnNmzy8qWeVu08HF1794dAObMmeN/9Q9z4cKFTQk9rQoKsUqQXBgYgKrz/rZWRsd5MRBF0WeffZa3X51z3vi57rrrfMzhzTffJKIePXr8+OOPzLx06dIuXbq0bt0678IWxn+MMdZ56cLPP//cVltv5e+0X79+w4cPv/baa0eNGvXss8/6qMKRRx7p9500aRIAHHvssTvuuGMymfRZWG9l+kv9+uuv8z6uiEyePNlLIH+1zDx37lyt1NCddnLsROSG665HxFEPP+ycS6VSzrnjjjsOAMaNGyciTz31FABcd911XsCPHz8eAM4++2x/cB8T87Iwb/OIyFlnneXThfk8kTHGP6vnnnvOQwP8Ef794mhEvPWWm6212WzWm/geduHdVm89vvHGG/76oyhi5okTJyaTyQ022MDffn558bzLLruUlJT88ssv+Vv2p3711Vf9VXm6fO+995xznnP8BnEc33bbbVtstnmnTp0uvPBC79c9//zz3l5t07rVO2+//d5773k27tOnj5cFx404lhCnTfsu7xM/+eSTnvEef/xxALj55pv95T3zzDMAcO+99zYhFQBGYf5Tg/rrTIRxoFIA6edG8xozgL+ZBQsW+ORRmzZtvEngH9C0adNatGjRuXNnb2t6J3W33XYTkXfffTfvYs6ZO3fyt99Mm/pd2fKlhSrVPwj/RF599dUjjjiiffv2tUuBfCZYRGbNnFGUCDfdeEBRMrnPPvuIyAMPPNC7d+/jjz/eI/Oy2Wy3bt26devmnLv5llt8IPzyyy8tJJTNNtvMi3kR+c9//pPPcPkr+cc//gEAr776qoi8//77AHD2X3IUX7Z8eRAEu+++u//19NNPB4CxY8fmHRgRGTNmDAAMGTLks88+a9WqVT7Z5P/68ccfA8DJJ5/sj+A56sQTT6wRI/bG/Z133vncc88ppW666abCv3rX3L+FuXPnDh8+fPDgwd5Ncs4NGTKkdevW6VS6cJdsNtu/f3+t9ddff/30008ppZ544rHCDZYsWeLBQi2KizzXzZ492/OM1vrA/fYHgP3323/HnXbSWn/33XcXXHCBN/dvueVmAHjnnbdF5Omnn0bEq6++2ttO/mbPOussf4o333wdAK666u+/PgNoYoRsixbZ76bwmjkA3pRPpVI77rijB2N6K8IzADN7oE7e8c9ms96yP+WUU84+++wgCI444ojddtutdevWxUXJVi1Le26w/hHDhr388st53zEvPv1jWr58+bhx45555tkHHrj/H1dd2bJFKQD07du3srJSRObOnd2mdcswVABwzz33WGs9LA8ARo8e7Y+w9957a629892pY8dOHdp37NhhzpzZZWVlv/zyy6xZszyEwcP4li5d2q5du27dun377bfz5s2bN2/eddddR0Q+tjt16lREHLjlwO+mfDf/x3mzZ85ab731+vXr52Om3kPwlOdDT+Xl5QMGDPAk4kFTHoCQ92inT59ORPlwuPe527Rp88wzz8yePfvHH3+cNWuWR8ttvvnmIvLOO+94OMacOXNmzZr1808/vf3W20TkRUwqldp2223z5plzrqqqqnPnzn379Zs7Z87P83+a9+OPc+bMmT17trejPIL1ueeeAYDzzjt37ty5836cN3vWrHfeecfnCvbbb7/pP0zbbNNN2rZt8/rrr6+//vrFxcWfffbZf/7zH631pptuqpQ69NBDvX2vtf7www8feeQRpZT3/SZMmOATzN5M+Pnnn4lojz328O/lw4/eB4Dzzz+vCT4AGIVWk1k5EVZg/6xsCAXKAaQGbGJTlbxmw0O93PLezIUXXjh+/HittUcHeFA0Im699daFQu6XX37Jw33rWUOHDp0zZ04eg5nPtRWKpSeeeNJv3Lp1a59tmTHjh5KSYm8Qv/XWWz6uv//++1988cVLlizJo9m01j7G/89//vPQQw/1tkSbNm182s5j+GbNmuW5zgN6vajLm9r58O6+++6by0xjLpGeSCR83On//u//vH2Sj6J6iIG3kbp165ZIJPJBUs8Ay5cvb9myVd++fb0vlAfMAAAChNoP94EwDN9++21m/v7779u2beu/DIKgKEz6n5988kkvR/fee2//za677uqto9zGWpcEiVDrfNq1S5cuU6ZMcc5NmfJty5YtvF/RIlmU9w6PO+44a+2oRx7xF+OVp0dq+ACOX2+99RYzX3755fmrAoDTTz/dPy4vEEtLSy+44IK5c+f26NGjZ8+e/uF8/PGHAHDheU1hAI0AueGQKzunOWeCMV8DlvsegPtsiMWl4LjJCAjvRL7wwgsPPPDA9ttvf/3115900knWWu/s+5tPJBJlZWVLlixp166dd447duz45ptvPvnkkx9++GFlZaXv2hvHsXOOCEtLSrp377HxJptsscUW3itiEOesQiKlQISts+wAII6iyy67rH379lttNejNN99atmxZ9+7dly5dFkWRv2mf3h82bNiwYcPyF+xhXs65N954nYh23313z435aHTHjh0HDhz4pz/9qWfPnnmbp0OHDp9++ql33Fu3br377rsfddRRzrkgCP711FOPPDxq3PhxqaoqItJB0KJFi3wtoucHzzzZbPbuu+9OJpMXXXTRFxMmzJ8//8ADDuzXr593av2batGiRbduXX/+6afy8vIOHTpYa08//fRNNtnk5Zdemj59ejYbhYmwX79+f/rTn4YMGWKt7du377vvvjtq1KiZM2cqpbTSAJJMJIcOHeqhDU888cT9999fXl5+xhlnIGJVVdW+++6rlIrjOEAFCq1zRLT55psff/zxffv2tdYOGLDJ+++///jjT8yYMUMhKqV7bLD+vvvu61V3MpHcb7/9TBwhqUMOOeTkk09m5qOOOmrx4sUVFRX77LOPVz6nn356VVXV5MmTPQP069fPP4THH398u+22u+2222688cb//Oc/vl5s+fLlnTt3Llte7iMHTXGCV1XsEhPEBCuyAT4GmgxigMx5f7MiNjZNNv2ZubKyslevXslkctq0ab/88ktRsqhPr95VVVWuWjn87W9/A4Dhw4cXht6lYav+Le+/7z5vQjzwwAMA8PLLLzPzk08+CQBe7z/++OPeDPCe3IQJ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';

export const DOCUMENT_PAGE = PAGE;
export const DIVISION_ACCENT = DIVISIONS;
