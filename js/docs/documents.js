// Document builders: they turn business records into a page plan for the one renderer.
// The plan is the single source of truth for the preview, the PDF and the print view.

import { DIVISIONS, PURCHASE_TYPES, divisionNameAr } from '../config/divisions.js';
import { computeDocumentTotals, isOpenInvoiceType } from '../domain/ledger.js';
import { createLayout, DIVISION_COLOR, PAGE, moneyText } from './renderer.js';
import { amountInWords } from './amount-words.js';
import { toWesternDigits } from '../domain/money.js';
import { chequeStatusLabelKey } from '../domain/cheques.js';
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

/** Draws the page header (logo right, company block, title chip) and returns its height. */
function drawHeader(layout, { profile, title, subtitle, division }) {
  const { page, contentWidth } = layout;
  const accent = DIVISION_COLOR[division] || DIVISION_COLOR.consolidated;
  const top = page.margin;
  const logoSize = 150;
  let textWidth = contentWidth;
  const logo = profile.logoDataUrl || DEFAULT_LOGO;
  if (logo) {
    textWidth = contentWidth - logoSize - 30;
    layout.image(logo, { x: page.margin + contentWidth - logoSize, y: top, width: logoSize, height: logoSize });
  }
  const nameSize = 46;
  layout.textAt(profile.businessName || 'المستقبل للدواجن والأعلاف', {
    x: page.margin, y: top + 6, width: textWidth, size: nameSize, weight: 700, color: '#082820',
  });
  let cursor = top + nameSize * 1.6;
  if (profile.activity) {
    cursor += layout.textAt(profile.activity, { x: page.margin, y: cursor, width: textWidth, size: 30, color: '#4a5a55' });
  }
  const contact = companyLines(profile);
  if (contact) cursor += layout.textAt(contact, { x: page.margin, y: cursor + 4, width: textWidth, size: 27, color: '#5f6f6a' });
  if (profile.address) cursor += layout.textAt(profile.address, { x: page.margin, y: cursor + 4, width: textWidth, size: 27, color: '#5f6f6a' });
  const headerHeight = Math.max(logoSize, cursor - top) + 26;
  // the company block owns the top band; the title chip starts below it
  layout.space(headerHeight);

  const chipText = title;
  const chipWidth = Math.max(320, chipText.length * 24);
  const chipTop = layout.y;
  layout.rect({ x: page.margin + contentWidth - chipWidth, width: chipWidth, height: 74, fill: accent, radius: 14 });
  layout.textAt(chipText, {
    x: page.margin + contentWidth - chipWidth, y: chipTop + 8, width: chipWidth, size: 34, weight: 700, color: '#ffffff', align: 'center',
  });
  layout.space(92);
  if (subtitle) {
    layout.textAt(subtitle, { x: page.margin, y: layout.y, width: contentWidth, size: 28, color: '#5f6f6a' });
    layout.space(44);
  }
  return headerHeight;
}

function infoGrid(layout, cells) {
  const { contentWidth, page } = layout;
  const columns = 2;
  const gap = 24;
  const width = (contentWidth - gap) / columns;
  const rows = Math.ceil(cells.length / columns);
  const rowHeight = 84;
  layout.ensure(rows * rowHeight + 12);
  cells.forEach((cell, index) => {
    const row = Math.floor(index / columns);
    const column = index % columns;
    const x = page.margin + contentWidth - width - column * (width + gap);
    const top = layout.y + row * rowHeight;
    layout.rect({ x, y: top, width, height: rowHeight - 10, fill: '#f6f9f8', radius: 10 });
    // label on its own line, value under it, both right-aligned (RTL)
    layout.textAt(cell.label, { x: x + 18, y: top + 2, width: width - 36, size: 23, color: '#6b7a75' });
    layout.textAt(cell.value, { x: x + 18, y: top + 30, width: width - 36, size: 30, weight: 700, color: '#12211c' });
  });
  layout.space(rows * rowHeight + 12);
}

function partyBlock(layout, party) {
  const lines = [party.name];
  if (party.phone) lines.push(party.phone);
  if (party.address) lines.push(party.address);
  layout.textAt(lines.join(' · '), { x: layout.page.margin, y: layout.y, width: layout.contentWidth, size: 28, color: '#3d4d48' });
  layout.space(46);
}

/** Sales invoice, purchase invoice and both returns: one layout. */
export function buildInvoicePlan({ document, party, items, settings, balance, digits = 'western', creatorName = '', allocated = 0, returnCredit = null }) {
  const profile = settings.public || {};
  const division = document.division;
  const layout = createLayout({ division, digits }).start();
  const title = documentTitle(document.type);
  const totals = computeDocumentTotals(document);
  const itemById = new Map((items || []).map((item) => [item.id, item]));

  drawHeader(layout, { profile, title, subtitle: divisionNameAr(division), division });

  infoGrid(layout, [
    { label: 'رقم الفاتورة', value: document.number },
    { label: 'التاريخ', value: formatDate(document.date) },
    { label: partyLabelForType(document.type), value: party ? party.name : '—' },
    { label: 'تاريخ الاستحقاق', value: document.dueDate ? formatDate(document.dueDate) : '—' },
  ]);

  if (party) partyBlock(layout, party);

  layout.table({
    columns: [
      { key: 'index', label: 'م', width: 0.5, render: (row) => toWesternDigits(row.index + 1) },
      { key: 'item', label: 'الصنف', width: 4, render: (row) => (itemById.get(row.itemId) ? itemName(itemById.get(row.itemId)) : '—') },
      { key: 'unit', label: 'الوحدة', width: 1.2, render: (row) => row.unit || '' },
      { key: 'qty', label: 'الكمية', width: 1.2, render: (row) => toWesternDigits(qtyText(row.qty3)) },
      { key: 'price', label: 'السعر', width: 1.6, render: (row) => moneyText(row.unitPrice, digits) },
      { key: 'total', label: 'الإجمالي', width: 1.8, render: (row) => moneyText(row.netAfterInvoiceDiscount, digits) },
    ],
    rows: totals.lines,
  });

  const summary = [
    { label: 'قبل الخصم', value: moneyText(totals.subtotal, digits) },
  ];
  if (totals.discountTotal) summary.push({ label: 'الخصم (جنيه)', value: moneyText(-totals.discountTotal, digits) });
  summary.push({ label: 'الصافي', value: moneyText(totals.total, digits), strong: true, color: '#082820' });
  if (document.paidNow) summary.push({ label: `مدفوع الآن (${METHOD_LABEL[document.paidMethod || 'cash'] || ''})`, value: moneyText(document.paidNow, digits) });
  if (allocated) summary.push({ label: 'مسدّد بسندات', value: moneyText(allocated, digits) });
  // «المتبقي» prints on a sale or a purchase in every state, and on both returns too:
  // total − refunded now − settled by vouchers is what is still to be refunded/credited,
  // and the paper must say it explicitly instead of leaving it to subtraction.
  // A compensation or a supplier credit note has no paidNow and no refund path, so no line.
  if (isOpenInvoiceType(document.type) || document.type === 'saleReturn' || document.type === 'purchaseReturn') {
    const remaining = totals.total - Math.trunc(document.paidNow || 0) - Math.trunc(allocated || 0);
    summary.push({ label: 'المتبقي', value: moneyText(remaining, digits), strong: true });
    // Display only, no allocation invented: linked return credit nets on paper,
    // unallocated return credit is named so the invoice remaining is not read
    // as the party's whole balance (it is already deducted there).
    if (returnCredit && returnCredit.linked) {
      summary.push({ label: 'مرتجعات مرتبطة بهذه الفاتورة', value: moneyText(returnCredit.linked, digits) });
      summary.push({ label: 'صافي المستحق بعد المرتجعات المرتبطة', value: moneyText(remaining - returnCredit.linked, digits), strong: true });
    }
    if (returnCredit && returnCredit.unallocated) {
      summary.push({
        label: document.type === 'purchase'
          ? 'مرتجعات غير مخصصة للمورد (تخصم من مستحقه الكلي)'
          : 'مرتجعات غير مخصصة للعميل (تخصم من رصيده الكلي)',
        value: moneyText(returnCredit.unallocated, digits),
      });
    }
  }
  if (balance && profile.showInvoiceBalances !== false) {
    summary.push({ label: 'الرصيد السابق', value: moneyText(balance.previous, digits) });
    summary.push({ label: 'الرصيد الحالي', value: moneyText(balance.current, digits), strong: true });
  }
  layout.box({ title: 'الإجماليات', rows: summary, width: Math.round(layout.contentWidth * 0.52), x: layout.page.margin + layout.contentWidth - Math.round(layout.contentWidth * 0.52) });

  if (document.notes) {
    layout.textAt('ملاحظات', { x: layout.page.margin, y: layout.y, width: layout.contentWidth, size: 28, weight: 700 });
    layout.space(42);
    layout.text(document.notes, { size: 29, color: '#3d4d48' });
    layout.space(16);
  }
  if (profile.invoiceTerms) {
    layout.text(profile.invoiceTerms, { size: 26, color: '#6b7a75' });
    layout.space(10);
  }
  if (creatorName) {
    layout.space(10);
    layout.text(`أنشأها: ${creatorName}`, { size: 25, color: '#6b7a75' });
  }
  layout.signatures({
    labels: [profile.signatureReceiver || 'المستلم', profile.signatureAccountant || 'المحاسب'],
  });
  return layout.finish({ footerNote: profile.footerNote || '' });
}

/** A receipt for one collection or payment, with the amount in words. */
export function buildReceiptPlan({ payment, party, settings, balanceBefore, balanceAfter, accountName, digits = 'western' }) {
  const profile = settings.public || {};
  const division = payment.division;
  const layout = createLayout({ division, digits }).start();
  const isCollection = payment.direction === 'in';
  drawHeader(layout, {
    profile,
    title: isCollection ? 'سند تحصيل' : 'سند سداد',
    subtitle: divisionNameAr(division),
    division,
  });

  infoGrid(layout, [
    { label: 'رقم السند', value: payment.number || payment.id.slice(0, 8) },
    { label: 'التاريخ', value: formatDate(payment.date) },
    { label: partyLabelForRole(payment.role || (isCollection ? 'customer' : 'supplier')), value: party ? party.name : '—' },
    { label: 'طريقة الدفع', value: METHOD_LABEL[payment.method || 'cash'] || '' },
  ]);

  layout.space(10);
  layout.box({
    title: 'المبلغ',
    rows: [
      { label: 'المبلغ رقماً', value: moneyText(payment.amount, digits), strong: true, color: '#082820' },
      { label: 'المبلغ كتابةً', value: amountInWords(payment.amount) },
      ...(payment.discount ? [{ label: 'خصم مسموح', value: moneyText(payment.discount, digits) }] : []),
    ],
    width: layout.contentWidth,
  });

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
  if (details.length) layout.box({ title: 'التفاصيل', rows: details, width: layout.contentWidth });
  if (party) partyBlock(layout, party);
  layout.box({
    title: 'الرصيد',
    rows: [
      { label: 'الرصيد قبل', value: moneyText(balanceBefore, digits) },
      { label: 'الرصيد بعد', value: moneyText(balanceAfter, digits), strong: true },
    ],
    width: Math.round(layout.contentWidth * 0.52),
    x: layout.page.margin + layout.contentWidth - Math.round(layout.contentWidth * 0.52),
  });
  if (payment.note) {
    layout.text(payment.note, { size: 28, color: '#3d4d48' });
    layout.space(12);
  }
  layout.signatures({ labels: [profile.signatureReceiver || 'المستلم', profile.signatureAccountant || 'المحاسب'] });
  return layout.finish({ footerNote: profile.footerNote || '' });
}

/**
 * A customer or supplier statement: opening balance, every movement in order with a
 * running balance, then the closing balance. Used for the on-screen «كشف حساب» and for
 * the one-tap monthly statement from the party screen.
 */
export function buildStatementPlan({
  party, movements = [], settings, period, opening = 0, closing = 0, scope = 'كافة الأقسام',
  overdue = null, pendingCheques = [], digits = 'western', role = '', totals = null,
}) {
  // A statement is opened for one side of the account; without an explicit role, the party's
  // own flags decide, and a party that is both is shown as a customer (the default side).
  const partyRole = role === 'supplier' || role === 'customer'
    ? role
    : (party && party.isSupplier && !party.isCustomer ? 'supplier' : 'customer');
  const profile = settings.public || {};
  const layout = createLayout({ division: 'consolidated', digits }).start();
  drawHeader(layout, { profile, title: 'كشف حساب', subtitle: scope, division: 'consolidated' });

  infoGrid(layout, [
    { label: partyLabelForRole(partyRole), value: party ? party.name : '—' },
    { label: 'الفترة', value: period || '—' },
    { label: 'رصيد افتتاحي', value: moneyText(opening, digits) },
    { label: 'رصيد ختامي', value: moneyText(closing, digits) },
  ]);
  layout.space(6);

  // 3.3.16: under every invoice, its items detailed (name, quantity and unit,
  // unit price, discount, line net on the invoice's own side). Detail rows
  // carry no date, reference or running balance and are excluded from the
  // totals box below, which is computed from the movements alone.
  const rows = [];
  let movementIndex = 0;
  for (const movement of movements) {
    rows.push({
      index: movementIndex++,
      date: formatDate(movement.date),
      label: movement.label || '',
      reference: movement.reference || '',
      debit: movement.debit ? moneyText(movement.debit, digits) : '',
      credit: movement.credit ? moneyText(movement.credit, digits) : '',
      balance: movement.balance === null || movement.balance === undefined ? '' : moneyText(movement.balance, digits),
    });
    for (const detail of movement.details || []) {
      const discount = detail.discount ? ` · خصم ${moneyText(detail.discount, digits)}` : '';
      rows.push({
        detail: true,
        index: '',
        date: '',
        label: `↳ ${detail.name} — ${toWesternDigits(qtyText(detail.qty3))} ${detail.unit || ''} × ${moneyText(detail.unitPrice, digits)}${discount}`,
        reference: '',
        debit: movement.debit ? moneyText(detail.net, digits) : '',
        credit: movement.debit ? '' : moneyText(detail.net, digits),
        balance: '',
      });
    }
  }

  if (rows.length) {
    layout.table({
      columns: [
        { key: 'index', label: 'م', width: 0.5, render: (row) => (row.index === '' ? '' : toWesternDigits(row.index + 1)) },
        { key: 'date', label: 'التاريخ', width: 1.5, render: (row) => row.date },
        { key: 'label', label: 'البيان', width: 3.4, align: 'left', render: (row) => row.label },
        { key: 'reference', label: 'المرجع', width: 1.5, render: (row) => row.reference },
        { key: 'debit', label: 'مدين', width: 1.6, render: (row) => row.debit },
        { key: 'credit', label: 'دائن', width: 1.6, render: (row) => row.credit },
        { key: 'balance', label: 'الرصيد', width: 1.8, render: (row) => row.balance },
      ],
      rows,
    });
  } else {
    layout.text('لا توجد حركات في هذه الفترة.', { size: 29, color: '#6b7a75' });
  }

  if (movements.some((movement) => (movement.details || []).length)) {
    layout.space(8);
    layout.text('سطور الأصناف تحت كل فاتورة تفصيل لها فقط، ولا تدخل في الإجماليات.', { size: 24, color: '#6b7a75' });
  }
  layout.space(14);
  const totalDebit = totals ? totals.debit : movements.reduce((sum, movement) => sum + (movement.debit || 0), 0);
  const totalCredit = totals ? totals.credit : movements.reduce((sum, movement) => sum + (movement.credit || 0), 0);
  layout.box({
    title: 'الإجماليات',
    rows: [
      { label: 'إجمالي المدين', value: moneyText(totalDebit, digits) },
      { label: 'إجمالي الدائن', value: moneyText(totalCredit, digits) },
      { label: 'الرصيد الختامي', value: moneyText(closing, digits), strong: true, color: '#082820' },
    ],
    width: Math.round(layout.contentWidth * 0.5),
    x: layout.page.margin + layout.contentWidth - Math.round(layout.contentWidth * 0.5),
  });
  if (overdue && (overdue.amount || overdue.count)) {
    layout.space(10);
    const overdueWidth = Math.round(layout.contentWidth * 0.5);
    layout.box({
      title: 'المتأخرات',
      rows: [
        { label: 'إجمالي المتأخر', value: moneyText(overdue.amount || 0, digits), strong: true, color: '#b54708' },
        { label: 'أقدم تأخير', value: overdue.maxDays ? `${toWesternDigits(overdue.maxDays)} يوم` : '—' },
      ],
      width: overdueWidth,
      x: layout.page.margin + layout.contentWidth - overdueWidth,
    });
  }

  if (pendingCheques.length) {
    layout.space(12);
    layout.text('شيكات معلّقة', { size: 28, weight: 700 });
    layout.space(40);
    layout.table({
      columns: [
        { key: 'number', label: 'رقم الشيك', width: 2, render: (row) => row.number },
        { key: 'bank', label: 'البنك', width: 3, align: 'left', render: (row) => row.bank },
        { key: 'dueDate', label: 'الاستحقاق', width: 1.6, render: (row) => row.dueDate },
        { key: 'amount', label: 'المبلغ', width: 1.8, render: (row) => row.amount },
      ],
      rows: pendingCheques.map((cheque) => ({
        number: cheque.number || '—',
        bank: cheque.bank || '—',
        dueDate: formatDate(cheque.dueDate),
        amount: moneyText(cheque.amount || 0, digits),
      })),
    });
  }


  layout.signatures({ labels: [profile.signatureAccountant || 'المحاسب', partyLabelForRole(partyRole)] });
  return layout.finish({ footerNote: profile.footerNote || '' });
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
  drawHeader(layout, { profile, title: 'ملخص اليوم', subtitle: formatDate(day), division: 'consolidated' });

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
  layout.signatures({ labels: [profile.signatureAccountant || 'المحاسب', 'المدير'] });
  return layout.finish({ footerNote: profile.footerNote || '' });
}

/**
 * Any 3.8 report as a document: the same lines the screen shows, label and amount,
 * so «ملخص اليوم» and every report can be printed, sent and shared.
 */
export function buildLinesPlan({ settings, title, subtitle = '', rows = [], columns = null, totals = null, digits = 'western', notes = [] }) {
  const profile = settings.public || {};
  const layout = createLayout({ division: 'consolidated', digits }).start();
  drawHeader(layout, { profile, title, subtitle, division: 'consolidated' });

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
      columns: [
        { key: 'index', label: 'م', width: 0.5, render: (row) => row.index },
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
  layout.signatures({ labels: [profile.signatureAccountant || 'المحاسب', 'المدير'] });
  return layout.finish({ footerNote: profile.footerNote || '' });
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

export const DOCUMENT_PAGE = PAGE;
export const DIVISION_ACCENT = DIVISIONS;
