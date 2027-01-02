// Document builders: they turn business records into a page plan for the one renderer.
// The plan is the single source of truth for the preview, the PDF and the print view.

import { DIVISIONS, PURCHASE_TYPES, divisionNameAr } from '../config/divisions.js';
import { computeDocumentTotals, isOpenInvoiceType } from '../domain/ledger.js';
import { createLayout, canvasMeasure, approximateMeasure, fontString, DIVISION_COLOR, DOC_BLUE, DOC_TITLE, PAGE, moneyText } from './renderer.js';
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
  // The meta box (document title + number) owns the left 34% of the header
  // (wide enough for title + number at 31px, narrow enough that a long
  // business name still fits one line in what remains).
  // Company lines are right-aligned in what remains — logo on the right,
  // meta on the left — or a long name/address/phones line wraps across the
  // full width and prints over the invoice number.
  const metaWidth = meta ? contentWidth * 0.34 : 0;
  const metaGap = meta ? 30 : 0;
  const logoWidth = logo ? logoSize + 25 : 0;
  const textX = page.margin + metaWidth + metaGap;
  const textWidth = contentWidth - metaWidth - metaGap - logoWidth;
  if (logo) {
    layout.image(logo, { x: page.margin + contentWidth - logoSize, y: top, width: logoSize, height: logoSize });
  }
  let metaHeight = 0;
  if (meta) {
    metaHeight = 30 + layout.textAt(meta, { x: page.margin, y: top + 30, width: metaWidth, size: 31, weight: 700, color: '#1c2833', align: 'left' });
  }
  // A long business name shrinks to fit its column on one line instead of
  // wrapping and pushing the whole document down; short names keep 50px.
  const businessName = profile.businessName || 'المستقبل للدواجن والأعلاف';
  const nameWidthAt50 = approximateMeasure(businessName, fontString(700, 50));
  const nameSize = nameWidthAt50 > textWidth
    ? Math.max(34, Math.floor(50 * textWidth / nameWidthAt50))
    : 50;
  const nameHeight = layout.textAt(businessName, {
    x: textX, y: top, width: textWidth, size: nameSize, weight: 700, color: DOC_TITLE,
  });
  // In the narrower column a long business name wraps: the lines below it
  // start under the wrapped name, never over its second line.
  let cursor = top + Math.max(72, nameHeight);
  if (profile.activity) {
    cursor += layout.textAt(profile.activity, { x: textX, y: cursor, width: textWidth, size: 27, weight: 700, color: '#717d7e' });
  }
  const contact = companyLines(profile);
  if (contact) cursor += layout.textAt(contact, { x: textX, y: cursor, width: textWidth, size: 25, weight: 700, color: '#717d7e' });
  if (profile.address) cursor += layout.textAt(profile.address, { x: textX, y: cursor, width: textWidth, size: 25, weight: 700, color: '#717d7e' });
  // A wrapped meta (long subtitle) is part of the header too: the rule
  // must clear it, not strike through its second line.
  const headerHeight = Math.max(logoSize, cursor - top, metaHeight) + 29;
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
      // line.net: after any line discount, BEFORE the invoice discount — the
      // summary below prints «قبل الخصم / الخصم / الإجمالي», so a table cell
      // already net of the invoice discount contradicted it (900 in the table
      // over «قبل الخصم 1,000، الخصم -100، الإجمالي 900»).
      { key: 'total', label: 'الإجمالي', width: 1.9, render: (row) => moneyText(row.net, digits) },
    ],
    rows: totals.lines,
    // total + cards + balance + signature stay with the last item row
    keepWithNext: 760,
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
    // A displayed remaining never goes below zero: a linked return on a
    // paid invoice is credit (named in the settled lines below), not a
    // negative «المتبقي» on the customer's copy.
    const remaining = Math.max(0,
      totals.total - Math.trunc(document.paidNow || 0) - Math.trunc(allocated || 0));
    cards.push({ value: moneyText(remaining, digits), label: 'المتبقي' });
    if (returnCredit && returnCredit.linked) {
      settled.push(`مرتجعات مرتبطة بهذه الفاتورة: ${moneyText(returnCredit.linked, digits)} جنيه`);
      settled.push(`صافي المستحق بعد المرتجعات المرتبطة: ${moneyText(Math.max(0, remaining - returnCredit.linked), digits)} جنيه`);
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
  // Money handed BACK is neither a collection nor a payment: a refund to a
  // customer is «سند رد» and money returned by a supplier «سند استرداد».
  // Direction alone titled the customer refund «سند سداد». A legacy voucher
  // with no role keeps the old direction-only title.
  const title = payment.role === 'customer' && !isCollection ? 'سند رد'
    : payment.role === 'supplier' && isCollection ? 'سند استرداد'
      : isCollection ? 'سند تحصيل' : 'سند سداد';
  drawHeader(layout, { profile, title, meta: title });

  infoLines(layout, [
    `${partyLabelForRole(payment.role || (isCollection ? 'customer' : 'supplier'))}: ${party ? party.name : '—'}`,
    `رقم السند: ${payment.number || payment.id.slice(0, 8)}`,
    `التاريخ: ${formatDate(payment.date)}`,
    `طريقة الدفع: ${METHOD_LABEL[payment.method || 'cash'] || ''}`,
  ]);
  layout.summaryCards([
    { value: moneyText(payment.amount, digits), label: 'المبلغ رقماً' },
    // A discount we grant a customer is «خصم مسموح»; a discount a supplier
    // grants us on settlement is «خصم مكتسب». Legacy vouchers with no role:
    // money out was a supplier payment, so its discount was earned.
    ...(payment.discount ? [{
      value: moneyText(payment.discount, digits),
      label: payment.role === 'supplier' || (!payment.role && !isCollection)
        ? 'خصم مكتسب' : 'خصم مسموح',
    }] : []),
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
  // The same switch that hides balances on the invoice hides them here: the
  // receipt printed before/after balances even with showInvoiceBalances off.
  if (profile.showInvoiceBalances !== false) {
    layout.balanceBox([
      { label: 'الرصيد قبل', value: `${moneyText(balanceBefore, digits)} جنيه` },
      { label: 'الرصيد بعد', value: `${moneyText(balanceAfter, digits)} جنيه` },
    ]);
  }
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
  const cashMovements = movements.filter((movement) => ['paidNow', 'payment', 'chequeReversal'].includes(kindOf(movement)));
  const settlingSide = partyRole === 'supplier' ? 'debit' : 'credit';
  const refundSide = partyRole === 'supplier' ? 'credit' : 'debit';
  // A bounced cheque is neither paid nor refunded: its reversal cancels
  // whichever card its ORIGINAL voucher fed (CB-16). A reversal sitting
  // on the refund side undoes a settling cheque (collection / supplier
  // payment), so it lowers «المدفوع»; a reversal on the settling side
  // undoes a refund cheque (money handed back), so it lowers
  // «المردود» — leaving it in the refund card broke the cards' equation
  // against the closing balance.
  const totalPaid = cashMovements.reduce((sum, movement) => sum
    + (kindOf(movement) === 'chequeReversal'
      ? -(movement[refundSide] || 0) : (movement[settlingSide] || 0)), 0);
  const totalRefunded = cashMovements.reduce((sum, movement) => sum
    + (kindOf(movement) === 'chequeReversal'
      ? -(movement[settlingSide] || 0) : (movement[refundSide] || 0)), 0);
  const totalReturnsOnly = sumKind(['saleReturn', 'purchaseReturn']);
  const totalDiscountNotices = sumKind(['purchaseCredit']);
  const totalCompensations = sumKind(['compensation']);
  const totalReturns = totalReturnsOnly + totalDiscountNotices + totalCompensations;
  // The words follow the role (CB-16): a customer's negative closing is
  // money held FOR him («له رصيد»), a supplier's negative closing is the
  // opposite debt — he owes us / we hold a claim on him («لنا عنده
  // رصيد»). Printing «له رصيد» on a supplier statement acknowledged the
  // reverse of the truth.
  const balLabel = closing > 0
    ? (partyRole === 'supplier' ? 'مستحق للمورد' : 'مستحق عليه')
    : closing < 0
      ? (partyRole === 'supplier' ? 'لنا عنده رصيد' : 'له رصيد')
      : 'الحساب صافي';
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
      // detail note + closing balance line stay with the last movement
      keepWithNext: (movements.some((movement) => (movement.details || []).length) ? 55 : 0) + 14 + 70,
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
    keepWithNext: 620,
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
  // Totals box + notes + accountant signature stay with the last row, so
  // the signature never sits alone on an empty last page.
  const keepWithNext = (totals && totals.length ? 14 + totals.length * 52 + 56 + 26 + 18 : 0)
    + (notes.length ? 12 + notes.length * 41 : 0) + 210;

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
      keepWithNext,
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
      keepWithNext,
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
export const BRAND_LOGO = './assets/logo-almustaqbal.png';

export const DOCUMENT_PAGE = PAGE;
export const DIVISION_ACCENT = DIVISIONS;
