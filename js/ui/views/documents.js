// Sales, purchases, returns, compensations: list, editor sheet, detail, print.

import { DIVISIONS, PURCHASE_TYPES, DIVISION_IDS } from '../../config/divisions.js';
import { computeDocumentTotals } from '../../domain/ledger.js';
import { suggestLot } from '../../domain/stock.js';
import { unitsForItem } from '../../domain/qty.js';
import { can } from '../../auth/permissions.js';
import { t } from '../../i18n/ar.js';
import { money, qty, date as fmtDate, today, addDays, digits } from '../format.js';
import {
  el, frag, clear, pageHeader, card, button, iconButton, field, textInput, numberInput, textArea,
  searchSelect, emptyState, chip, dataTable, segmented, sectionTitle, inlineError, printBlock, afterSave,
  dateInput,
} from '../components.js';
import { openSheet, confirmSheet, closeTopSheet } from '../sheet.js';
import { toast } from '../toast.js';

const TYPE_LABEL = {
  sale: 'documents.types.sale',
  purchase: 'documents.types.purchase',
  saleReturn: 'documents.types.saleReturn',
  purchaseReturn: 'documents.types.purchaseReturn',
  compensation: 'documents.types.compensation',
  purchaseCredit: 'documents.types.purchaseCredit',
};

function typeLabel(type) {
  return t(TYPE_LABEL[type] || type);
}

function documentSignForBalance(document) {
  return ['sale', 'purchase'].includes(document.type) ? 1 : -1;
}

export async function renderList(ctx, { types, titleKey }) {
  const { store, route, container, navigate } = ctx;
  const division = route.division;
  const dataset = await store.loadDataset();
  const partyById = new Map(dataset.parties.map((party) => [party.id, party]));
  const derived = await store.derived();

  const state = {
    search: '',
    from: '',
    to: '',
    typeFilter: types.length > 1 ? types[0] : types[0],
    pageSize: 50,
    page: 1,
  };

  const documents = dataset.documents
    .filter((document) => types.includes(document.type))
    .filter((document) => division === 'consolidated' || document.division === division);

  const listNode = el('div', { class: 'stack' });

  function filtered() {
    const needle = state.search.trim().toLowerCase();
    return documents
      .filter((document) => (state.typeFilter ? document.type === state.typeFilter : true))
      .filter((document) => (state.from ? document.date >= state.from : true))
      .filter((document) => (state.to ? document.date <= state.to : true))
      .filter((document) => {
        if (!needle) return true;
        const party = partyById.get(document.partyId);
        const haystack = `${document.number} ${party ? party.name : ''} ${document.notes || ''}`.toLowerCase();
        return haystack.includes(needle);
      })
      .sort((a, b) => (a.date === b.date ? (a.number < b.number ? 1 : -1) : a.date < b.date ? 1 : -1));
  }

  function renderRows() {
    clear(listNode);
    const rows = filtered();
    if (rows.length === 0) {
      listNode.appendChild(emptyState({
        title: t('documents.emptyTitle'),
        hint: t('documents.emptyHint'),
        actionLabel: t('documents.new'),
        onAction: () => openEditor(ctx, { type: types[0] }),
      }));
      return;
    }
    const visible = rows.slice(0, state.page * state.pageSize);
    const table = dataTable({
      columns: [
        { key: 'number', label: t('documents.number') },
        { key: 'date', label: t('common.date'), align: 'end' },
        { key: 'party', label: t('documents.party') },
        { key: 'total', label: t('common.total'), align: 'end' },
        { key: 'remaining', label: t('documents.remaining'), align: 'end' },
      ],
      rows: visible,
      onRowClick: (row) => navigate('documents', row.id),
      renderCell: (document, column) => {
        if (column.key === 'number') return el('span', { class: 'mono' }, document.number);
        if (column.key === 'date') return fmtDate(document.date);
        if (column.key === 'party') {
          const party = partyById.get(document.partyId);
          const suffix = division === 'consolidated' ? ` (${t(`divisions.${document.division}`)})` : '';
          return `${party ? party.name : t('common.unknown')}${suffix}`;
        }
        if (column.key === 'total') {
          const totals = computeDocumentTotals(document);
          return money(totals.total);
        }
        if (column.key === 'remaining') {
          const totals = computeDocumentTotals(document);
          const remaining = totals.total - Math.trunc(document.paidNow || 0);
          return remaining > 0 ? chip(money(remaining), 'negative') : chip(t('documents.paid'), 'positive');
        }
        return document[column.key];
      },
    });
    listNode.appendChild(table);
    if (rows.length > visible.length) {
      listNode.appendChild(button({
        label: t('common.loadMore'),
        tone: 'ghost',
        onClick: () => {
          state.page += 1;
          renderRows();
        },
      }));
    }
    const totals = rows.reduce((acc, document) => {
      const docTotals = computeDocumentTotals(document);
      const sign = documentSignForBalance(document);
      acc.total += docTotals.total * sign;
      acc.count += 1;
      return acc;
    }, { total: 0, count: 0 });
    listNode.appendChild(el('p', { class: 'muted' },
      t('documents.summary', { count: digits(totals.count), total: money(totals.total) })));
  }

  const filters = el('div', { class: 'filters' },
    textInput({
      placeholder: t('documents.searchPlaceholder'),
      onInput: (value) => {
        state.search = value;
        state.page = 1;
        renderRows();
      },
    }),
    el('div', { class: 'filters__row' },
      el('label', { class: 'filters__field' }, el('span', {}, t('common.from')), dateInput({
        value: state.from,
        allowClear: true,
        onChange: (value) => {
          state.from = value || '';
          state.page = 1;
          renderRows();
        },
      })),
      el('label', { class: 'filters__field' }, el('span', {}, t('common.to')), dateInput({
        value: state.to,
        allowClear: true,
        onChange: (value) => {
          state.to = value || '';
          state.page = 1;
          renderRows();
        },
      }))));

  const header = pageHeader({
    title: t(titleKey),
    subtitle: division === 'consolidated' ? t('common.allDivisions') : t(`divisions.${division}`),
    actions: button({
      label: t('documents.new'),
      onClick: () => openEditor(ctx, { type: types[0] }),
    }),
  });

  container.appendChild(header);
  container.appendChild(filters);
  if (types.length > 1) {
    container.appendChild(segmented({
      options: types.map((type) => ({ value: type, label: typeLabel(type) })),
      value: state.typeFilter,
      onChange: (value) => {
        state.typeFilter = value;
        state.page = 1;
        renderRows();
      },
    }));
  }
  container.appendChild(listNode);
  renderRows();

  if (route.id === 'new') {
    openEditor(ctx, { type: types[0] });
  }
}

/** The document editor sheet. */
export async function openEditor(ctx, { type, existing, division }) {
  const { store } = ctx;
  const targetDivision = division || (existing ? existing.division : (ctx.route.division === 'consolidated' ? DIVISION_IDS[0] : ctx.route.division));
  const dataset = await store.loadDataset();
  const derived = await store.derived();
  const isEdit = Boolean(existing);
  const docType = existing ? existing.type : type;
  const isReturn = docType === 'saleReturn' || docType === 'purchaseReturn';
  const isPurchaseSide = PURCHASE_TYPES.includes(docType);

  const draft = {
    type: docType,
    division: targetDivision,
    partyId: existing ? existing.partyId : null,
    date: existing ? existing.date : today(),
    dueDate: existing ? existing.dueDate : '',
    lines: existing ? existing.lines.map((line) => ({ ...line })) : [],
    invoiceDiscount: existing ? { ...(existing.invoiceDiscount || { type: 'amount', value: 0 }) } : { type: 'amount', value: null },
    paidNow: existing ? existing.paidNow || 0 : null,
    paidAccountId: existing ? existing.paidAccountId || null : null,
    notes: existing ? existing.notes || '' : '',
    sourceDocumentId: existing ? existing.sourceDocumentId || null : null,
  };

  const body = el('div', { class: 'stack' });
  const totalsNode = el('div', { class: 'totals-bar' });
  const linesNode = el('div', { class: 'stack' });

  const parties = dataset.parties.filter((party) => party.division === draft.division && (isPurchaseSide ? party.isSupplier : party.isCustomer));
  const items = dataset.items.filter((item) => item.division === draft.division && item.active !== false);
  const accounts = dataset.accounts.filter((account) => account.division === 'shared' || account.division === draft.division);

  const partyPicker = searchSelect({
    items: parties.map((party) => ({
      value: party.id,
      label: party.name,
      sub: party.phone || '',
      meta: party.isCustomer && party.isSupplier ? t('parties.both') : '',
    })),
    value: draft.partyId,
    placeholder: t('documents.chooseParty'),
    title: t('documents.party'),
    onSelect: (value) => {
      draft.partyId = value;
      updateTotals();
    },
  });

  const accountPicker = searchSelect({
    items: accounts.map((account) => ({
      value: account.id,
      label: account.name,
      sub: account.kind === 'cash' ? t('accounts.cash') : t('accounts.bank'),
    })),
    value: draft.paidAccountId,
    placeholder: t('documents.chooseAccount'),
    title: t('documents.paidAccount'),
    allowClear: true,
    onSelect: (value) => {
      draft.paidAccountId = value;
    },
  });

  function updateTotals() {
    const preview = { ...draft, lines: draft.lines };
    const totals = computeDocumentTotals(preview);
    clear(totalsNode);
    totalsNode.appendChild(el('div', { class: 'totals-bar__row' },
      el('span', {}, t('documents.subtotal')),
      el('strong', {}, money(totals.subtotal))));
    if (totals.discountTotal) {
      totalsNode.appendChild(el('div', { class: 'totals-bar__row' },
        el('span', {}, t('documents.discount')),
        el('strong', {}, money(-totals.discountTotal))));
    }
    totalsNode.appendChild(el('div', { class: 'totals-bar__row totals-bar__row--grand' },
      el('span', {}, t('common.total')),
      el('strong', {}, money(totals.total))));
    if (draft.paidNow) {
      totalsNode.appendChild(el('div', { class: 'totals-bar__row' },
        el('span', {}, t('documents.paidNow')),
        el('strong', {}, money(draft.paidNow))));
      totalsNode.appendChild(el('div', { class: 'totals-bar__row' },
        el('span', {}, t('documents.remaining')),
        el('strong', {}, money(totals.total - draft.paidNow))));
    }
  }

  function renderLines() {
    clear(linesNode);
    if (draft.lines.length === 0) {
      linesNode.appendChild(el('p', { class: 'muted' }, t('documents.noLines')));
    }
    draft.lines.forEach((line, index) => {
      const item = items.find((row) => row.id === line.itemId);
      const lineCard = el('div', { class: 'line-card' });
      const itemPicker = searchSelect({
        items: items.map((row) => ({
          value: row.id,
          label: row.name,
          sub: `${row.baseUnit}${row.tracksStock === false ? ` · ${t('items.noStock')}` : ''}`,
          meta: money(row.defaultSalePrice || 0),
        })),
        value: line.itemId,
        placeholder: t('documents.chooseItem'),
        title: t('documents.item'),
        onSelect: (value, meta) => {
          line.itemId = value;
          const chosen = items.find((row) => row.id === value);
          if (chosen) {
            line.unit = chosen.baseUnit;
            const price = isPurchaseSide ? chosen.defaultCost : chosen.defaultSalePrice;
            if (!line.unitPrice && price) line.unitPrice = price;
            if (draft.division === 'meds' && docType === 'sale') {
              const suggestion = suggestLot(derived.stock.lots, chosen.id);
              if (suggestion) {
                line.lotNo = suggestion.lotNo;
                line.expiry = suggestion.expiry;
              }
            }
          }
          renderLines();
          updateTotals();
        },
      });
      lineCard.appendChild(el('div', { class: 'line-card__head' },
        el('span', { class: 'line-card__index' }, digits(index + 1)),
        itemPicker.node,
        iconButton(t('common.remove'), '×', () => {
          draft.lines.splice(index, 1);
          renderLines();
          updateTotals();
        })));
      const units = item ? unitsForItem(item) : [{ name: line.unit || '', factor: 1 }];
      const unitPicker = searchSelect({
        items: units.map((unit) => ({ value: unit.name, label: unit.name, sub: `× ${digits(unit.factor)}` })),
        value: line.unit,
        placeholder: t('documents.unit'),
        title: t('documents.unit'),
        onSelect: (value) => {
          line.unit = value;
          updateTotals();
        },
      });
      lineCard.appendChild(el('div', { class: 'line-card__grid line-card__grid--primary' },
        field({
          label: t('documents.qty'),
          control: numberInput({
            value: line.qty3,
            scale: 3,
            onChange: (value) => {
              line.qty3 = value || 0;
              updateTotals();
            },
          }),
        }),
        field({ label: t('documents.unit'), control: unitPicker.node }),
        field({
          label: t('documents.unitPrice'),
          control: numberInput({
            value: line.unitPrice,
            scale: 2,
            onChange: (value) => {
              line.unitPrice = value || 0;
              updateTotals();
            },
          }),
        }),
        field({
          label: t('documents.lineDiscount'),
          control: numberInput({
            value: line.discountType === 'amount' ? line.discountValue : 0,
            scale: 2,
            onChange: (value) => {
              line.discountType = 'amount';
              line.discountValue = value || 0;
              updateTotals();
            },
          }),
        })));
      if (draft.division === 'meds') {
        lineCard.appendChild(el('div', { class: 'line-card__grid' },
          field({
            label: t('documents.lotNo'),
            control: textInput({
              value: line.lotNo || '',
              onInput: (value) => {
                line.lotNo = value;
              },
            }),
            hint: isPurchaseSide && DIVISIONS.meds.lotRequiredOnPurchase ? t('documents.required') : '',
          }),
          field({
            label: t('documents.expiry'),
            control: dateInput({
              value: line.expiry || '',
              allowClear: true,
              onChange: (value) => {
                line.expiry = value || '';
              },
            }),
          })));
      }
      if (isReturn && line.lotNo === undefined && item) {
        lineCard.appendChild(el('p', { class: 'muted' }, t('documents.returnLineHint')));
      }
      linesNode.appendChild(lineCard);
    });
    linesNode.appendChild(button({
      label: t('documents.addLine'),
      tone: 'ghost',
      onClick: () => {
        draft.lines.push({ itemId: null, qty3: null, unit: '', unitPrice: null, discountType: 'amount', discountValue: null, lotNo: '', expiry: '' });
        renderLines();
        updateTotals();
      },
    }));
  }

  const headerRow = el('div', { class: 'stack' },
    el('div', { class: 'grid-2' },
      field({ label: t('documents.party'), control: partyPicker.node }),
      field({
        label: t('common.date'),
        control: dateInput({ value: draft.date, onChange: (value) => { draft.date = value || ''; } }),
      })),
    isPurchaseSide || docType === 'sale'
      ? el('div', { class: 'grid-2' },
        field({
          label: t('documents.dueDate'),
          control: dateInput({ value: draft.dueDate || '', allowClear: true, onChange: (value) => { draft.dueDate = value || ''; } }),
          hint: t('documents.dueDateHint'),
        }),
        field({
          label: t('documents.invoiceDiscount'),
          control: numberInput({
            value: draft.invoiceDiscount.type === 'amount' ? draft.invoiceDiscount.value : 0,
            scale: 2,
            onChange: (value) => {
              draft.invoiceDiscount = { type: 'amount', value: value || 0 };
              updateTotals();
            },
          }),
        }))
      : null);

  body.appendChild(headerRow);
  body.appendChild(sectionTitle(t('documents.lines')));
  body.appendChild(linesNode);
  body.appendChild(sectionTitle(t('documents.payment')));
  body.appendChild(el('div', { class: 'grid-2' },
    field({
      label: isReturn ? t('documents.refundNow') : t('documents.paidNow'),
      control: numberInput({
        value: draft.paidNow,
        scale: 2,
        onChange: (value) => {
          draft.paidNow = value || 0;
          updateTotals();
        },
      }),
    }),
    field({ label: t('documents.paidAccount'), control: accountPicker.node })));
  body.appendChild(field({
    label: t('common.notes'),
    control: textArea({ value: draft.notes, onInput: (value) => { draft.notes = value; } }),
  }));
  renderLines();
  updateTotals();

  const save = async (andNew) => {
    try {
      const payload = {
        ...draft,
        lines: draft.lines.filter((line) => line.itemId && line.qty3 > 0),
      };
      if (isEdit) {
        const result = await store.updateDocument(existing.id, payload, { validation: { allowMissingLot: true } });
        showWarnings(result.warnings);
        toast(t('documents.updated'), { tone: 'success' });
      } else {
        const result = await store.createDocument(payload);
        showWarnings(result.warnings);
        toast(t('documents.saved', { number: result.record.number }), { tone: 'success' });
      }
      globalThis.document.dispatchEvent(new CustomEvent('pt:saved'));
      if (andNew) {
        closeTopSheet();
        openEditor(ctx, { type: docType, division: draft.division });
      } else {
        afterSave(ctx, listViewFor(docType));
      }
    } catch (error) {
      const message = error && error.code ? t(error.code) : String(error && error.message ? error.message : error);
      body.insertBefore(inlineError(message), body.firstChild);
      if (error && error.details && error.details.errors) {
        const list = el('ul', { class: 'error-list' });
        for (const item of error.details.errors) {
          list.appendChild(el('li', {}, t(item.code)));
        }
        body.insertBefore(list, body.firstChild.nextSibling);
      }
    }
  };

  const sheet = openSheet({
    title: isEdit ? t('documents.editTitle', { number: existing.number }) : t('documents.newTitle', { type: typeLabel(docType) }),
    subtitle: t(`divisions.${draft.division}`),
    size: 'full',
    content: body,
    summary: totalsNode,
    actions: [
      { label: t('common.cancel'), onClick: () => {} },
      isEdit ? null : { label: t('documents.saveAndNew'), onClick: () => save(true) },
      { label: t('common.save'), primary: true, closeOnClick: false, onClick: () => save(false) },
    ].filter(Boolean),
  });
}

export function listViewFor(type) {
  if (type === 'purchase') return 'purchases';
  if (type === 'saleReturn' || type === 'purchaseReturn') return 'returns';
  if (type === 'compensation' || type === 'purchaseCredit') return 'compensations';
  return 'sales';
}

function showWarnings(warnings) {
  if (!warnings || warnings.length === 0) return;
  toast(t(warnings[0].code), { tone: 'warning', duration: 4200 });
}

export async function renderDetail(ctx) {
  const { store, route, container, navigate } = ctx;
  const document = await store.get('documents', route.id);
  if (!document) {
    container.appendChild(emptyState({ title: t('common.notFound'), hint: t('documents.notFoundHint') }));
    return;
  }
  const dataset = await store.loadDataset();
  const party = dataset.parties.find((row) => row.id === document.partyId);
  const totals = computeDocumentTotals(document);
  const itemById = new Map(dataset.items.map((item) => [item.id, item]));

  container.appendChild(pageHeader({
    title: `${typeLabel(document.type)} ${document.number}`,
    subtitle: `${party ? party.name : t('common.unknown')} · ${fmtDate(document.date)}`,
    actions: frag(
      button({
        label: t('common.edit'),
        tone: 'ghost',
        onClick: () => openEditor(ctx, { type: document.type, existing: document }),
      }),
      button({
        label: t('common.print'),
        tone: 'ghost',
        onClick: () => printDocument(ctx, document, party),
      }),
      button({
        label: t('common.share'),
        tone: 'ghost',
        onClick: () => shareDocument(document, party),
      }),
      button({
        label: t('common.delete'),
        tone: 'danger',
        onClick: async () => {
          const confirmed = await confirmSheet({
            title: t('documents.deleteTitle'),
            message: t('documents.deleteMessage', { number: document.number }),
            confirmLabel: t('common.delete'),
            requireText: true,
            expected: document.number,
            expectedLabel: t('documents.typeNumberToConfirm'),
            tone: 'danger',
          });
          if (!confirmed) return;
          await store.deleteDocument(document.id, document.number);
          toast(t('documents.deleted'), { tone: 'success' });
          navigate('sales');
        },
      }),
    ),
  }));

  const info = el('div', { class: 'info-grid' },
    infoCell(t('documents.number'), document.number),
    infoCell(t('common.date'), fmtDate(document.date)),
    infoCell(t('documents.dueDate'), document.dueDate ? fmtDate(document.dueDate) : '—'),
    infoCell(t('documents.party'), party ? party.name : t('common.unknown')),
    infoCell(t('documents.paidNow'), money(document.paidNow || 0)),
    infoCell(t('common.total'), money(totals.total)));
  container.appendChild(card({ title: t('common.details'), children: info }));

  const linesTable = dataTable({
    columns: [
      { key: 'item', label: t('documents.item') },
      { key: 'qty', label: t('documents.qty'), align: 'end' },
      { key: 'price', label: t('documents.unitPrice'), align: 'end' },
      { key: 'discount', label: t('documents.discount'), align: 'end' },
      { key: 'net', label: t('common.total'), align: 'end' },
    ],
    rows: totals.lines,
    renderCell: (line, column) => {
      const item = itemById.get(line.itemId);
      if (column.key === 'item') return item ? item.name : t('common.unknown');
      if (column.key === 'qty') return qty(line.qty3, line.unit);
      if (column.key === 'price') return money(line.unitPrice);
      if (column.key === 'discount') return line.discountAmount ? money(line.discountAmount) : '—';
      if (column.key === 'net') return money(line.netAfterInvoiceDiscount);
      return '';
    },
  });
  container.appendChild(card({
    title: t('documents.lines'),
    children: frag(linesTable,
      el('div', { class: 'totals-summary' },
        summaryRow(t('documents.subtotal'), money(totals.subtotal)),
        totals.invoiceDiscountAmount ? summaryRow(t('documents.invoiceDiscount'), money(-totals.invoiceDiscountAmount)) : null,
        summaryRow(t('common.total'), money(totals.total), true))),
  }));

  if (document.notes) {
    container.appendChild(card({ title: t('common.notes'), children: el('p', {}, document.notes) }));
  }
}

function infoCell(label, value) {
  return el('div', { class: 'info-cell' }, el('span', { class: 'info-cell__label' }, label), el('strong', { class: 'info-cell__value' }, value));
}

function summaryRow(label, value, strong) {
  return el('div', { class: `summary-row${strong ? ' summary-row--strong' : ''}` }, el('span', {}, label), el('strong', {}, value));
}

function documentPrintNode(document, party, itemById) {
  const totals = computeDocumentTotals(document);
  const wrapper = el('div', { class: 'print-sheet' });
  wrapper.appendChild(el('h2', { class: 'print-sheet__title' }, `${typeLabel(document.type)} ${document.number}`));
  wrapper.appendChild(el('p', {}, `${t('common.date')}: ${fmtDate(document.date)}`));
  if (party) wrapper.appendChild(el('p', {}, `${t('documents.party')}: ${party.name}`));
  const table = el('table', { class: 'print-table' });
  table.appendChild(el('thead', {}, el('tr', {},
    el('th', {}, t('documents.item')),
    el('th', {}, t('documents.qty')),
    el('th', {}, t('documents.unitPrice')),
    el('th', {}, t('common.total')))));
  const tbody = el('tbody');
  for (const line of totals.lines) {
    const item = itemById ? itemById.get(line.itemId) : null;
    tbody.appendChild(el('tr', {},
      el('td', {}, item ? item.name : ''),
      el('td', {}, qty(line.qty3, line.unit)),
      el('td', {}, money(line.unitPrice)),
      el('td', {}, money(line.netAfterInvoiceDiscount))));
  }
  table.appendChild(tbody);
  wrapper.appendChild(table);
  wrapper.appendChild(el('p', { class: 'print-total' }, `${t('common.total')}: ${money(totals.total)}`));
  if (document.paidNow) wrapper.appendChild(el('p', {}, `${t('documents.paidNow')}: ${money(document.paidNow)}`));
  return wrapper;
}

async function printDocument(ctx, document, party) {
  const dataset = await ctx.store.loadDataset();
  const itemById = new Map(dataset.items.map((item) => [item.id, item]));
  printBlock(documentPrintNode(document, party, itemById), document.number);
}

async function shareDocument(document, party) {
  const totals = computeDocumentTotals(document);
  const text = `${typeLabel(document.type)} ${document.number}\n${party ? party.name : ''}\n${fmtDate(document.date)}\n${t('common.total')}: ${money(totals.total)}`;
  if (navigator.share) {
    try {
      await navigator.share({ title: document.number, text });
      return;
    } catch {
      /* user cancelled */
    }
  }
  try {
    await navigator.clipboard.writeText(text);
    toast(t('common.copied'), { tone: 'success' });
  } catch {
    toast(t('common.shareFailed'), { tone: 'warning' });
  }
}
