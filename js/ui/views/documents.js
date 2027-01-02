// Sales, purchases, returns, compensations: list, editor sheet, detail, print.

import { PURCHASE_TYPES, DIVISION_IDS, itemDisplayName } from '../../config/divisions.js';
import { computeDocumentTotals, allocationsByDocument, documentRemaining, documentReturnCredit, linkedReturnCreditByDocument, movementHistoricalBalance } from '../../domain/ledger.js';
import { searchIncludes } from '../../domain/search.js';
import { exportExcel } from '../../docs/exports.js';
import { reportFileName } from '../../docs/files.js';
import { saleExpiryHint, replayStock, negativeStockAfter, saleReturnExcess, saleStockReleaseLines, saleStockReleaseDiff } from '../../domain/stock.js';
import { unitsForItem, toBaseQty3, unitFactor, defaultLineUnit, formatQty } from '../../domain/qty.js';
import { creditDaysFor, dueDateFor } from '../../domain/credit.js';
import { can } from '../../auth/permissions.js';
import { t } from '../../i18n/ar.js';
import { money, qty, qtyPlain, date as fmtDate, today, addDays, digits } from '../format.js';
import {
  el, frag, clear, pageHeader, card, button, iconButton, field, textInput, numberInput, textArea,
  searchSelect, emptyState, chip, dataTable, segmented, sectionTitle, inlineError, printBlock, afterSave, consumeNewRoute,
  dateInput, monthInput,
} from '../components.js';
import { openSheet, confirmSheet, setUnsaved, sheetDepth, requirePasswordSheet, EDIT_DELETE_PASSWORD } from '../sheet.js';
import { buildInvoicePlan, documentTitle } from '../../docs/documents.js';
import { openDocumentPreview } from '../../docs/preview.js';
import { documentFileName } from '../../docs/files.js';
import { toast } from '../toast.js';
import {
  confirmNegativeTreasury, treasuryChangeOutflows, documentTreasuryEffects,
} from '../treasury-warning.js';
import { validateDocument, StoreError } from '../../store.js';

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

/** The button names what it creates: a sales list makes a sales invoice, not a «مستند». */
const NEW_DOCUMENT_KEY = {
  sale: 'documents.newSale',
  purchase: 'documents.newPurchase',
  saleReturn: 'documents.newSaleReturn',
  purchaseReturn: 'documents.newPurchaseReturn',
  compensation: 'documents.newCompensation',
  purchaseCredit: 'documents.newPurchaseCredit',
};

function newDocumentKey(type) {
  return NEW_DOCUMENT_KEY[type] || 'documents.new';
}

/** What the confirmation sentences call the record: «الفاتورة»، «المرتجع»، «إشعار الخصم». */
const NOUN_BY_TYPE = {
  sale: 'invoice',
  purchase: 'invoice',
  saleReturn: 'return',
  purchaseReturn: 'return',
  compensation: 'compensation',
  purchaseCredit: 'creditNote',
};

function noun(type) {
  return t(`documents.nouns.${NOUN_BY_TYPE[type] || 'invoice'}`);
}

function nounOne(type) {
  return t(`documents.nounsOne.${NOUN_BY_TYPE[type] || 'invoice'}`);
}

function stockReleaseText(entries) {
  return entries.length
    ? ` ${t('documents.stockReleaseWarning', {
      lines: entries.map((entry) => t('documents.stockReleaseLine',
        { qty: entry.qtyText, item: entry.itemName })).join(t('documents.stockReleaseSeparator')),
    })}`
    : '';
}

async function confirmStockRelease(entries, confirmLabel) {
  if (!entries.length) return true;
  return confirmSheet({
    title: t('documents.stockReleaseTitle'),
    message: stockReleaseText(entries).trim(),
    confirmLabel,
    tone: 'danger',
  });
}

export async function renderList(ctx, { types, listKey = 'sales' }) {
  const settings = await ctx.store.settings();
  const { store, route, container, navigate } = ctx;
  const division = route.division;
  await store.derived();
  const chequeOptions = { chequeBalanceAt: settings.private.chequeBalanceAt };
  // Mutable on purpose: «حفظ وجديد» saves over this list and opens a fresh
  // editor without rerendering the route, so the list must be able to
  // re-read its data in place (search/filters/page preserved) — otherwise
  // cancelling the last empty editor revealed a stale list missing every
  // invoice just saved.
  let partyById = new Map();
  let allocatedByDoc = new Map();
  let linkedCreditByDoc = new Map();
  let documents = [];
  function applyDataset(dataset) {
    partyById = new Map(dataset.parties.map((party) => [party.id, party]));
    allocatedByDoc = allocationsByDocument(dataset.payments,
      { ...chequeOptions, documents: dataset.documents });
    // P1-01: «المتبقي» nets the linked-return credit, in the list and Excel.
    linkedCreditByDoc = linkedReturnCreditByDocument(dataset.documents, dataset.payments,
      { ...chequeOptions, allocatedMap: allocatedByDoc });
    documents = dataset.documents
      .filter((document) => types.includes(document.type))
      .filter((document) => division === 'consolidated' || document.division === division);
  }
  applyDataset(await store.loadDataset());
  async function refreshListData() {
    applyDataset(await store.loadDataset());
    renderRows();
  }

  const state = {
    search: '',
    from: '',
    to: '',
    typeFilter: types.length > 1 ? types[0] : types[0],
    pageSize: 50,
    page: 1,
  };

  // A screen that holds more than one document type (التعويضات holds both a تعويض and an
  // إشعار خصم من مورد) has to name the ACTIVE type everywhere: the empty state, the summary,
  // the Excel title, the «new» button and the sheet it opens. Reading types[0] left the
  // supplier credit note with no way to be created from the screen.
  const activeType = () => state.typeFilter || types[0];
  function typeText(kind) {
    const key = `documents.byType.${activeType()}.${kind}`;
    const value = t(key);
    return value === key ? t(`documents.list.${listKey}.${kind}`) : value;
  }

  const listNode = el('div', { class: 'stack' });

  function filtered() {
    return documents
      .filter((document) => (state.typeFilter ? document.type === state.typeFilter : true))
      .filter((document) => (state.from ? document.date >= state.from : true))
      .filter((document) => (state.to ? document.date <= state.to : true))
      .filter((document) => {
        if (!state.search.trim()) return true;
        const party = partyById.get(document.partyId);
        // Arabic-aware, like every other search: احمد finds أحمد's invoices.
        return searchIncludes(
          `${document.number} ${party ? party.name : ''} ${document.notes || ''}`,
          state.search,
        );
      })
      .sort((a, b) => (a.date === b.date ? (a.number < b.number ? 1 : -1) : a.date < b.date ? 1 : -1));
  }

  function renderRows() {
    clear(listNode);
    const rows = filtered();
    if (rows.length === 0) {
      // A search or a date range that matched nothing is not an empty book:
      // «لا توجد فواتير مبيعات / ابدأ بإنشاء أول فاتورة» over existing
      // invoices misleads on every list this view serves — sales, purchases,
      // both returns and both compensations. The empty-book state (naming
      // the active type) is only for no search and no date filter at all.
      if (state.search.trim() !== '' || state.from || state.to) {
        listNode.appendChild(emptyState({
          title: t('common.noResults'),
          hint: t(state.from || state.to ? 'common.noResultsFilterHint' : 'common.noResultsHint'),
        }));
        return;
      }
      listNode.appendChild(emptyState({
        title: typeText('empty'),
        hint: t('documents.emptyHint', { noun: nounOne(activeType()) }),
        actionLabel: t(newDocumentKey(activeType())),
        onAction: () => openEditor(ctx, { type: activeType(), onSaved: refreshListData }),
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
          // linkedCreditByDoc is the return credit APPLIED to this invoice
          // (its own linked return capped at what it owes, plus any excess
          // carried from an earlier paid invoice); floored at zero so an
          // overpaid invoice never reads a negative remaining.
          const remaining = Math.max(0, totals.total - Math.trunc(document.paidNow || 0) - (allocatedByDoc.get(document.id) || 0) - (linkedCreditByDoc.get(document.id) || 0));
          if (remaining <= 0) return chip(t('documents.paid'), 'positive');
          // A return/compensation remainder is credit owed TO the party,
          // not a debt: never the red debt badge.
          const creditSide = !['sale', 'purchase'].includes(document.type);
          return chip(money(remaining), creditSide ? 'neutral' : 'negative');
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
    // The list summary reads like the Excel total under it: a returns list
    // totals its returns positively, never a negative «إجمالي المرتجعات».
    const totals = rows.reduce((acc, document) => {
      const docTotals = computeDocumentTotals(document);
      acc.total += docTotals.total;
      acc.count += 1;
      return acc;
    }, { total: 0, count: 0 });
    listNode.appendChild(el('p', { class: 'muted' },
      t('documents.summary', { plural: typeText('plural'), count: digits(totals.count), total: money(totals.total) })));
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

  const headerHost = el('div');
  function renderHeader() {
    clear(headerHost);
    headerHost.appendChild(pageHeader({
    title: t(`documents.list.${listKey}.title`),
    subtitle: division === 'consolidated' ? t('common.allDivisions') : t(`divisions.${division}`),
    actions: frag(
      button({
        label: t('reports.excel'),
        tone: 'ghost',
        onClick: () => {
          const all = filtered();
          const totalsOf = (document) => computeDocumentTotals(document);
          exportExcel({
            settings,
            fileName: reportFileName(activeType(), today(), today(), 'xlsx'),
            title: typeText('plural'),
            period: division === 'consolidated' ? t('common.allDivisions') : t(`divisions.${division}`),
            columns: [
              { label: t('documents.number'), width: 18 },
              { label: t('common.date'), width: 14, type: 'date' },
              { label: t('documents.party'), width: 30 },
              { label: t('common.total'), width: 16, type: 'money' },
              { label: t('documents.paidNow'), width: 16, type: 'money' },
              // ما سُدّد على الفاتورة فعلاً: الإجمالي ناقص المتبقي، أي مدفوع الآن + المسدّد بسندات
              { label: t('documents.settled'), width: 16, type: 'money' },
              { label: t('documents.remaining'), width: 16, type: 'money' },
            ],
            rows: (() => all.map((document) => {
              const party = partyById.get(document.partyId);
              const totals = totalsOf(document);
              const paidNow = Math.trunc(document.paidNow || 0);
              // Floored: settled (total − remaining) must never exceed the
              // invoice total, and one party's negative must never net
              // against another party's debt in the totals row below.
              const remaining = Math.max(0, totals.total - paidNow - (allocatedByDoc.get(document.id) || 0) - (linkedCreditByDoc.get(document.id) || 0));
              return [
                document.number,
                document.date,
                party ? party.name : '',
                totals.total,
                paidNow,
                totals.total - remaining,
                remaining,
              ];
            }))(),
            // the totals row is the sum of the columns above it, cell for cell
            totals: (() => {
              const cells = all.map((document) => {
                const totals = totalsOf(document);
                const paidNow = Math.trunc(document.paidNow || 0);
                const remaining = Math.max(0, totals.total - paidNow - (allocatedByDoc.get(document.id) || 0) - (linkedCreditByDoc.get(document.id) || 0));
                return [totals.total, paidNow, totals.total - remaining, remaining];
              });
              const sum = (index) => cells.reduce((acc, row) => acc + row[index], 0);
              return [t('common.total'), '', '', sum(0), sum(1), sum(2), sum(3)];
            })(),
          });
        },
      }),
      button({
        label: t(newDocumentKey(activeType())),
        onClick: () => openEditor(ctx, { type: activeType(), onSaved: refreshListData }),
      })),
    }));
  }
  renderHeader();

  container.appendChild(headerHost);
  container.appendChild(filters);
  if (types.length > 1) {
    container.appendChild(segmented({
      options: types.map((type) => ({ value: type, label: typeLabel(type) })),
      value: state.typeFilter,
      onChange: (value) => {
        state.typeFilter = value;
        state.page = 1;
        renderHeader();
        renderRows();
      },
    }));
  }
  container.appendChild(listNode);
  renderRows();

  if (route.id === 'new') {
    consumeNewRoute(ctx);
    openEditor(ctx, { type: activeType(), onSaved: refreshListData });
  }
}

/** The document editor sheet. */
let editorOpening = false;
export async function openEditor(ctx, { type, existing, division, reuseHistoryEntry, onSaved }) {
  // Double-tap on «جديد» (or edit) while the dataset loads must not stack
  // two editors: the second call is dropped until the first sheet is open.
  if (editorOpening) return;
  editorOpening = true;
  try {
    return await openEditorInner(ctx, { type, existing, division, reuseHistoryEntry, onSaved });
  } finally {
    editorOpening = false;
  }
}

async function openEditorInner(ctx, { type, existing, division, reuseHistoryEntry, onSaved }) {
  const { store } = ctx;
  const targetDivision = division || (existing ? existing.division : (ctx.route.division === 'consolidated' ? DIVISION_IDS[0] : ctx.route.division));
  const dataset = await store.loadDataset();
  const derived = await store.derived();
  // Editing a sale: its own consumption is already out of derived stock, so
  // the expiry hint would understate what is on hand. Replay without it.
  const hintStock = existing && existing.type === 'sale'
    ? replayStock({ documents: dataset.documents.filter((row) => row.id !== existing.id), items: dataset.items })
    : derived.stock;
  const isEdit = Boolean(existing);
  const docType = existing ? existing.type : type;
  const isReturn = docType === 'saleReturn' || docType === 'purchaseReturn';
  const isPurchaseSide = PURCHASE_TYPES.includes(docType);
  // The party on a sale is a customer and on a purchase a supplier, so the field and its
  // picker name it that way instead of the generic «الطرف».
  const partyFieldLabel = t(isPurchaseSide ? 'parties.supplierLabel' : 'parties.customerLabel');
  const settings = await store.settings();

  const draft = {
    // The rev this editor opened at: updateDocument refuses a stale save
    // (another tab saved first) instead of overwriting it silently.
    ...(existing ? { rev: existing.rev } : {}),
    type: docType,
    division: targetDivision,
    partyId: existing ? existing.partyId : null,
    date: existing ? existing.date : today(),
    dueDate: isReturn ? '' : (existing ? existing.dueDate : ''),
    lines: existing ? existing.lines.map((line) => ({ ...line })) : [],
    invoiceDiscount: existing ? { ...(existing.invoiceDiscount || { type: 'amount', value: 0 }) } : { type: 'amount', value: null },
    paidNow: existing ? existing.paidNow || 0 : null,
    paidAccountId: existing ? existing.paidAccountId || null : null,
    paidMethod: existing ? existing.paidMethod || 'cash' : 'cash',
    notes: existing ? existing.notes || '' : '',
    sourceDocumentId: existing ? existing.sourceDocumentId || null : null,
  };

  const originalLineByDraft = new Map(existing
    ? draft.lines.map((line, index) => [line, existing.lines[index]]) : []);
  // Base quantities already confirmed at line deletion, so the save-time
  // net-release check below does not warn twice for the same sacks.
  const warnedReleaseBaseQty = new Map();
  const body = el('div', { class: 'stack' });
  // Prices this editor filled in itself, per line object: changing the item refreshes an
  // auto-filled price to the new item's default (cost on the purchase side, sale price
  // otherwise) instead of leaving the previous item's price behind, while a price the
  // user typed is never overwritten.
  const autoPriced = new Map();
  // A purchase return goes back at what was actually paid last for the item
  // (same supplier first), not the item's nominal default cost and never its
  // sale price.
  // F-17: one index built when the editor opens, instead of filtering and
  // sorting every purchase for every item of every line on every render.
  // Semantics are the old scan's exactly: purchases newest first, the
  // current supplier's first, first priced line of the item wins, alt-unit
  // prices converted back to the base unit. byParty keeps the first price
  // per supplier so changing the supplier is a Map lookup, not a rebuild.
  const lastPurchaseIndex = (() => {
    const index = new Map();
    if (!isReturn) return index;
    const sourceType = docType === 'saleReturn' ? 'sale' : 'purchase';
    const itemById = new Map(dataset.items.map((row) => [row.id, row]));
    const purchases = dataset.documents
      .filter((document) => document.type === sourceType && document.division === draft.division)
      .sort((a, b) => (a.date !== b.date ? (a.date < b.date ? 1 : -1)
        : String(a.createdAt || '') < String(b.createdAt || '') ? 1 : -1));
    for (const document of purchases) {
      const seenInDocument = new Set();
      // H7: the return price is what was actually paid/received NET of
      // line and invoice discounts — the gross unit price invented
      // profit on every return of a discounted invoice.
      const totals = computeDocumentTotals(document);
      (document.lines || []).forEach((line, lineIndex) => {
        if (!line || seenInDocument.has(line.itemId) || !(line.unitPrice > 0)) return;
        seenInDocument.add(line.itemId);
        const item = itemById.get(line.itemId);
        if (!item) return;
        const priced = totals.lines[lineIndex];
        const baseQty3 = toBaseQty3(item, Math.trunc(line.qty3 || 0), line.unit || item.baseUnit);
        // Floor, never round up: the store caps a return at the original
        // net value for its quantity, and an auto price rounded up by a
        // fraction of a piaster per unit would trip that cap on a
        // legitimate full return.
        let price = priced && baseQty3 > 0
          ? Math.floor((priced.netAfterInvoiceDiscount * 1000) / baseQty3)
          : line.unitPrice;
        if (!(priced && baseQty3 > 0) && line.unit && line.unit !== item.baseUnit) {
          const alt = unitsForItem(item).find((unit) => unit.name === line.unit);
          if (alt && alt.factor > 0) price = Math.floor(line.unitPrice / alt.factor);
        }
        let entry = index.get(line.itemId);
        if (!entry) {
          entry = { any: price, byParty: new Map() };
          index.set(line.itemId, entry);
        }
        if (!entry.byParty.has(document.partyId)) entry.byParty.set(document.partyId, price);
      });
    }
    return index;
  })();
  const lastPurchasePrice = (item) => {
    if (!isReturn || !item) return null;
    const entry = lastPurchaseIndex.get(item.id);
    if (!entry) return null;
    // has(), not ||: a converted price can legitimately round to 0, and the
    // old scan returned that 0 instead of falling through to another supplier.
    return entry.byParty.has(draft.partyId) ? entry.byParty.get(draft.partyId) : entry.any;
  };
  const totalsNode = el('div', { class: 'totals-bar' });
  const linesNode = el('div', { class: 'stack' });

  const parties = dataset.parties.filter((party) => party.division === draft.division
    && ((isPurchaseSide ? party.isSupplier : party.isCustomer) || party.id === draft.partyId));
  const lineItemIds = new Set(draft.lines.map((line) => line.itemId));
  const items = dataset.items.filter((item) => item.division === draft.division
    && (item.active !== false || lineItemIds.has(item.id)));
  const accounts = dataset.accounts.filter((account) => (account.division === 'shared' || account.division === draft.division) && (account.active !== false || account.id === draft.paidAccountId));
  const accountItems = () => accountsForMethod(accounts, draft.paidMethod).map((account) => ({ value: account.id, label: account.name, sub: t(`accounts.${account.kind}`) }));

  const partyPicker = searchSelect({
    items: parties.map((party) => ({
      value: party.id,
      label: party.name,
      sub: party.phone || '',
      meta: party.isCustomer && party.isSupplier ? t('parties.both') : '',
    })),
    value: draft.partyId,
    placeholder: t(isPurchaseSide ? 'parties.chooseSupplier' : 'parties.chooseCustomer'),
    title: partyFieldLabel,
    searchPlaceholder: t(isPurchaseSide ? 'parties.searchSupplier' : 'parties.searchCustomer'),
    emptyTitle: t(isPurchaseSide ? 'parties.pickSupplierEmpty' : 'parties.pickCustomerEmpty'),
    emptyHint: t(isPurchaseSide ? 'parties.pickSupplierEmptyHint' : 'parties.pickCustomerEmptyHint'),
    onSelect: (value) => {
      draft.partyId = value;
      // A source invoice belongs to its party: switching party unlinks it.
      if (draft.sourceDocumentId) {
        const source = dataset.documents.find((row) => row.id === draft.sourceDocumentId);
        if (!source || source.partyId !== value) draft.sourceDocumentId = null;
      }
      renderSource();
      // due date = invoice date + the party's credit days (defaults 35 customers / 30 suppliers)
      applyDueDate();
      updateTotals();
    },
  });

  const accountPicker = searchSelect({
    items: accountItems(),
    value: draft.paidAccountId,
    placeholder: t('documents.chooseAccount'),
    title: t('documents.paidAccount'),
    allowClear: true,
    onSelect: (value) => {
      draft.paidAccountId = value;
    },
  });

  // H7: a return can name its original invoice. Picking one links
  // sourceDocumentId (the store caps the quantity at what is left of it)
  // and, on an empty editor, fills the lines with the remaining
  // quantities at the NET price actually paid/received. With lines
  // already typed it only links and re-prices matching items.
  const sourceNode = el('div');
  function renderSource() {
    clear(sourceNode);
    if (!isReturn) return;
    const sourceType = docType === 'saleReturn' ? 'sale' : 'purchase';
    const candidates = dataset.documents
      .filter((document) => document.type === sourceType
        && document.division === draft.division
        && document.partyId === draft.partyId)
      .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
    const picker = searchSelect({
      items: candidates.map((document) => ({
        value: document.id,
        label: document.number || document.id,
        sub: `${fmtDate(document.date)} · ${money(computeDocumentTotals(document).total)}`,
      })),
      value: draft.sourceDocumentId,
      placeholder: draft.partyId ? t('round61.pickSource') : t('round61.pickPartyFirst'),
      title: t('round61.sourceDocument'),
      allowClear: true,
      onSelect: (value) => {
        draft.sourceDocumentId = value || null;
        if (value) fillFromSource(value);
        renderSource();
        renderLines();
        updateTotals();
      },
    });
    sourceNode.appendChild(field({ label: t('round61.sourceDocument'), control: picker.node }));
  }
  function fillFromSource(sourceId) {
    const source = dataset.documents.find((row) => row.id === sourceId);
    if (!source) return;
    const itemById = new Map(dataset.items.map((row) => [row.id, row]));
    const returned = new Map();
    for (const row of dataset.documents) {
      if (row.type !== docType || row.sourceDocumentId !== sourceId) continue;
      if (existing && row.id === existing.id) continue;
      for (const line of row.lines || []) {
        const item = itemById.get(line.itemId);
        if (!item) continue;
        returned.set(line.itemId, (returned.get(line.itemId) || 0)
          + toBaseQty3(item, Math.trunc(line.qty3 || 0), line.unit || item.baseUnit));
      }
    }
    const totals = computeDocumentTotals(source);
    const sourceLines = (source.lines || []).map((line, lineIndex) => {
      const item = itemById.get(line.itemId);
      if (!item) return null;
      const baseQty3 = toBaseQty3(item, Math.trunc(line.qty3 || 0), line.unit || item.baseUnit);
      const remaining = baseQty3 - (returned.get(line.itemId) || 0);
      const priced = totals.lines[lineIndex];
      const netPrice = priced && baseQty3 > 0
        ? Math.floor((priced.netAfterInvoiceDiscount * 1000) / baseQty3) : line.unitPrice;
      return { item, remaining, netPrice, expiry: line.expiry || '' };
    }).filter(Boolean);
    if (!draft.lines.some((line) => line.itemId)) {
      draft.lines = sourceLines
        .filter((row) => row.remaining > 0)
        .map((row) => ({
          itemId: row.item.id, qty3: row.remaining, unit: row.item.baseUnit,
          unitPrice: row.netPrice, expiry: row.expiry,
        }));
      for (const line of draft.lines) autoPriced.set(line, line.unitPrice);
      return;
    }
    for (const line of draft.lines) {
      const match = sourceLines.find((row) => row.item.id === line.itemId);
      if (match && (!line.unitPrice || autoPriced.get(line) === line.unitPrice)) {
        // CRIT-06: netPrice is per base unit; a ton line keeps ton price.
        const factor = unitFactor(match.item, line.unit || match.item.baseUnit) || 1;
        line.unitPrice = Math.floor(match.netPrice * factor);
        line._baseUnitPrice = match.netPrice;
        autoPriced.set(line, line.unitPrice);
      }
    }
  }

  function updateTotals() {
    // P0-08: a line with no item yet is not money — it must not inflate
    // the displayed total (it used to, then vanish silently at save).
    const preview = { ...draft, lines: draft.lines.filter((line) => line.itemId) };
    const totals = computeDocumentTotals(preview);
    clear(totalsNode);
    totalsNode.appendChild(el('div', { class: 'totals-bar__row' },
      el('span', {}, t('documents.subtotal')),
      el('strong', {}, money(totals.subtotal + totals.lineDiscountTotal))));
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
    // Visible BEFORE saving, not only as a toast after it: a discount or a
    // paid-now beyond the total, and a zero-price line, are usually typing
    // slips. They warn, they never block a genuine advance or gift line.
    const liveWarnings = [];
    if (draft.invoiceDiscount && draft.invoiceDiscount.type === 'amount'
      && Number.isInteger(draft.invoiceDiscount.value)
      && draft.invoiceDiscount.value > totals.subtotal && totals.subtotal >= 0
      && draft.lines.some((line) => line.itemId)) {
      liveWarnings.push(t('validation.discountExceedsTotal'));
    }
    if (draft.paidNow && draft.paidNow > totals.total) {
      liveWarnings.push(t('validation.paidNowExceedsTotal'));
    }
    draft.lines.forEach((line, index) => {
      if (!line.itemId) {
        // Named before saving, and refused at save — never dropped silently.
        if (line.qty3 || line.unitPrice) {
          liveWarnings.push(t('validation.linePrefix', { line: digits(String(index + 1)) })
            + `: ${t('validation.itemRequired')}`);
        }
        return;
      }
      if (line.unitPrice !== 0) return;
      const item = items.find((row) => row.id === line.itemId);
      liveWarnings.push(t('validation.zeroPrice', { line: digits(String(index + 1)), item: item ? item.name : '' }));
    });
    for (const warning of liveWarnings) {
      totalsNode.appendChild(el('div', { class: 'totals-bar__row totals-bar__row--warning' },
        el('span', {}, warning)));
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
          label: itemDisplayName(row),
          sub: `${row.baseUnit}${row.tracksStock === false ? ` · ${t('items.noStock')}` : ''}${row.active === false ? ` · ${t('common.disabled')}` : ''}`,
          meta: money((isPurchaseSide ? (lastPurchasePrice(row) || row.defaultCost) : (lastPurchasePrice(row) || row.defaultSalePrice)) || 0),
        })),
        value: line.itemId,
        placeholder: t('documents.chooseItem'),
        title: t('documents.item'),
        onSelect: (value, meta) => {
          const previousItemId = line.itemId;
          line.itemId = value;
          const chosen = items.find((row) => row.id === value);
          if (chosen) {
            // Feed sales open in tons (Sara, 2027-01-02): the auto price
            // below is per base unit, so it is scaled by the default
            // unit's factor and anchored in _baseUnitPrice — switching
            // back to sacks returns the sack price, never a ton at a
            // sack's price or the reverse.
            // Re-picking the same item keeps the unit already on the line:
            // resetting it under a hand-typed price would strand that price
            // on the wrong unit.
            const defaultUnit = previousItemId && previousItemId === value && line.unit
              ? { unit: line.unit, factor: unitFactor(chosen, line.unit) || 1 }
              : defaultLineUnit(chosen, docType);
            line.unit = defaultUnit.unit;
            line._baseUnitPrice = null;
            const basePrice = isPurchaseSide ? (lastPurchasePrice(chosen) || chosen.defaultCost) : (lastPurchasePrice(chosen) || chosen.defaultSalePrice);
            const price = basePrice ? Math.round(basePrice * defaultUnit.factor) : basePrice;
            if (basePrice && defaultUnit.factor !== 1) line._baseUnitPrice = basePrice;
            if (previousItemId && previousItemId !== value) {
              // A different item never inherits the old item's price — not
              // even a price typed by hand for the old item, and not on a
              // line loaded from a saved invoice (never in autoPriced).
              line.unitPrice = price || null;
              if (price) autoPriced.set(line, price);
              else autoPriced.delete(line);
            } else if (price && (!line.unitPrice || autoPriced.get(line) === line.unitPrice)) {
              line.unitPrice = price;
              autoPriced.set(line, price);
            }
          }
          renderLines();
          updateTotals();
        },
      });
      lineCard.appendChild(el('div', { class: 'line-card__head' },
        el('span', { class: 'line-card__index' }, digits(index + 1)),
        itemPicker.node,
        iconButton(t('common.remove'), '×', async () => {
          const originalLine = originalLineByDraft.get(line);
          const released = originalLine && existing && existing.type === 'sale'
            ? saleStockReleaseLines({ ...existing, lines: [originalLine] }, dataset.items)
            : [];
          if (!(await confirmStockRelease(released, t('common.remove')))) return;
          for (const entry of released) {
            warnedReleaseBaseQty.set(entry.itemId,
              (warnedReleaseBaseQty.get(entry.itemId) || 0) + entry.baseQty3);
          }
          draft.lines.splice(index, 1);
          renderLines();
          updateTotals();
          // Deleting a line alone is a draft edit with no input/change
          // event: mark it, or × dropped the deletion silently (3.3.27).
          // From linesNode, which stays attached across renderLines().
          linesNode.dispatchEvent(new Event('change', { bubbles: true }));
        })));
      const units = item ? unitsForItem(item) : [{ name: line.unit || '', factor: 1 }];
      const unitPicker = searchSelect({
        items: units.map((unit) => ({
          value: unit.name,
          label: unit.name,
          sub: unit.factor > 0 ? `× ${digits(unit.factor)}` : t('documents.unitNotSet'),
        })),
        value: line.unit,
        placeholder: t('documents.unit'),
        title: t('documents.unit'),
        onSelect: (value) => {
          // H16: a unit whose per-item datum is missing has factor null;
          // switching through it used to strand the price (sack price on
          // a ton). Refuse the switch and say which datum to fill in.
          const from = units.find((unit) => unit.name === line.unit);
          const to = units.find((unit) => unit.name === value);
          if (!to || to.missing || !(to.factor > 0)) {
            toast(t(to && to.missing === 'bagsPerTon'
              ? 'documents.bagsPerTonMissing' : 'documents.packWeightMissing'),
            { tone: 'warning', duration: 5000 });
            renderLines();
            return;
          }
          // The price is per chosen unit: switching sack -> ton scales it
          // by the factor ratio, or a ton would sell at one sack's price.
          // The base-unit price is the anchor, so a round trip through
          // any configured units returns to the same price.
          if (line.unitPrice && from && from.factor > 0) {
            line._baseUnitPrice = line.unitPrice / from.factor;
          }
          if (line._baseUnitPrice) {
            line.unitPrice = Math.round(line._baseUnitPrice * to.factor);
            if (autoPriced.has(line)) autoPriced.set(line, line.unitPrice);
          }
          line.unit = value;
          renderLines();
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
              // 3.3.18: the conversion hint must follow the quantity as it is
              // typed; it used to keep the render-time value («0 طن = 0 شيكارة»
              // under a full ton) because qty changes never re-rendered lines.
              if (line._hintNode && item) {
                const chosen = unitsForItem(item).find((unit) => unit.name === line.unit);
                if (chosen && !chosen.missing && chosen.source) {
                  line._hintNode.textContent = t(
                    chosen.source === 'bagsPerTon' ? 'documents.tonsHint' : 'documents.kilosHint',
                    chosen.source === 'bagsPerTon'
                      ? { tons: qtyPlain(line.qty3 || 0), bags: qtyPlain(toBaseQty3(item, line.qty3 || 0, line.unit)) }
                      : { kilos: qtyPlain(line.qty3 || 0), bags: qtyPlain(toBaseQty3(item, line.qty3 || 0, line.unit)) },
                  );
                }
              }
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
              const chosen = item ? unitsForItem(item).find((unit) => unit.name === line.unit) : null;
              line._baseUnitPrice = chosen && chosen.factor > 0
                ? line.unitPrice / chosen.factor : null;
              updateTotals();
            },
          }),
        })));
      if (draft.division === 'meds') {
        // M3: expiry month/year only (stored as the last day of that month), no lots.
        const expiryField = field({
          label: t('documents.expiryMonth'),
          control: monthInput({
            value: monthOfExpiry(line.expiry),
            onChange: (value) => {
              line.expiry = value ? lastDayOfMonth(value) : '';
            },
          }),
          hint: t('documents.expiryMonthHint'),
        });
        if (docType === 'sale' && item && item.tracksStock !== false) {
          // Sale expiry is FEFO by design: show the nearest batch, no editable
          // field that would silently be ignored. Undated stock is real stock
          // and must never read as «no stock» (3.3.11 live defect).
          const hint = saleExpiryHint(hintStock.expiry, item.id);
          const expired = hint.nearest && hint.nearest < today();
          const text = hint.kind === 'dated'
            ? t(expired ? 'documents.expiredOnHand' : 'documents.nearestExpiry', { expiry: monthText(hint.nearest) })
              + (hint.undatedQty3 > 0 ? ` · ${t('documents.alsoUndatedStock')}` : '')
            : hint.kind === 'undated'
              ? t('documents.undatedStockOnHand')
              : t('documents.noExpiryOnHand');
          lineCard.appendChild(el('div', { class: 'line-card__grid' },
            el('p', { class: expired ? 'inline-error' : 'muted line-card__hint' }, text)));
        } else if (docType === 'sale' && item) {
          // Non-tracked item: no stock hint at all, it would only mislead.
        } else {
          lineCard.appendChild(el('div', { class: 'line-card__grid' }, expiryField));
        }
      }
      if (draft.division === 'feed' && item) {
        // طن/كيلو always offered (3.3.17): with the item datum recorded show
        // the sack equivalent, without it say exactly which field to fill in.
        const chosen = unitsForItem(item).find((unit) => unit.name === line.unit);
        if (chosen && chosen.missing) {
          lineCard.appendChild(el('p', { class: 'inline-error line-card__hint' },
            t(chosen.missing === 'bagsPerTon'
              ? 'documents.bagsPerTonMissing' : 'documents.packWeightMissing')));
        } else if (chosen && chosen.source) {
          line._hintNode = el('p', { class: 'muted line-card__hint' },
            t(chosen.source === 'bagsPerTon' ? 'documents.tonsHint' : 'documents.kilosHint',
              chosen.source === 'bagsPerTon'
                ? { tons: qtyPlain(line.qty3 || 0), bags: qtyPlain(toBaseQty3(item, line.qty3 || 0, line.unit)) }
                : { kilos: qtyPlain(line.qty3 || 0), bags: qtyPlain(toBaseQty3(item, line.qty3 || 0, line.unit)) }));
          lineCard.appendChild(line._hintNode);
        }
      }
      linesNode.appendChild(lineCard);
    });
    linesNode.appendChild(button({
      label: t('documents.addLine'),
      tone: 'ghost',
      onClick: () => {
        draft.lines.push({ itemId: null, qty3: null, unit: '', unitPrice: null, expiry: '' });
        renderLines();
        updateTotals();
        // Adding a line alone is a draft edit with no input/change event:
        // mark it, or × dropped the new line silently (3.3.27).
        linesNode.dispatchEvent(new Event('change', { bubbles: true }));
      },
    }));
  }

  let dueDateInput = null;
  // The due date follows the invoice's own date plus the party's credit days until he types
  // one himself. A backdated invoice must not inherit a due date measured from today.
  let dueDateTouched = Boolean(existing && existing.dueDate);
  const applyDueDate = () => {
    if (dueDateTouched) return;
    const party = parties.find((row) => row.id === draft.partyId);
    if (!party) return;
    const next = dueDateFor(draft.date || today(), creditDaysFor(party, isPurchaseSide ? 'supplier' : 'customer', settings, draft.division));
    draft.dueDate = next;
    if (dueDateInput && dueDateInput.setIsoValue) dueDateInput.setIsoValue(next);
  };
  const headerRow = el('div', { class: 'stack' },
    el('div', { class: 'grid-2' },
      field({ label: partyFieldLabel, control: partyPicker.node }),
      field({
        label: t('common.date'),
        control: dateInput({
          value: draft.date,
          onChange: (value) => {
            draft.date = value || '';
            applyDueDate();
          },
        }),
      })),
    ['sale', 'purchase'].includes(docType)
      ? el('div', { class: 'grid-2' },
        field({
          label: t('documents.dueDate'),
          control: dueDateInput = dateInput({
            value: draft.dueDate || '',
            allowClear: true,
            onChange: (value) => {
              draft.dueDate = value || '';
              dueDateTouched = true;
            },
          }),
          hint: t(isPurchaseSide ? 'documents.dueDateHintPurchase' : 'documents.dueDateHint'),
        }),
        field({
          label: t('documents.discountAmount'),
          control: numberInput({
            value: draft.invoiceDiscount.type === 'amount' ? draft.invoiceDiscount.value : 0,
            scale: 2,
            onChange: (value) => {
              draft.invoiceDiscount = { type: 'amount', value: value || 0 };
              updateTotals();
            },
          }),
          hint: t('documents.discountHint'),
        }))
      : null);

  if (!existing && ctx.route.division === 'consolidated' && !division) {
    body.appendChild(field({
      label: t('parties.division'),
      control: segmented({
        options: DIVISION_IDS.map((id) => ({ value: id, label: t(`divisions.${id}`) })),
        value: draft.division,
        onChange: async (value) => {
          if (value === draft.division) return;
          setUnsaved(false, 'documents-editor');
          sheet.closeSilently();
          await openEditor(ctx, { type: docType, division: value, reuseHistoryEntry: sheetDepth() === 0, onSaved });
        },
      }),
    }));
  }
  body.appendChild(headerRow);
  body.appendChild(sourceNode);
  renderSource();
  body.appendChild(sectionTitle(t('documents.lines')));
  body.appendChild(linesNode);
  body.appendChild(sectionTitle(t('documents.payment')));
  const methodNode = el('div');
  const renderMethod = () => {
    clear(methodNode);
    methodNode.appendChild(segmented({
      options: [
        { value: 'cash', label: t('payments.methods.cash') },
        { value: 'transfer', label: t('payments.methods.transfer') },
        { value: 'postal', label: t('payments.methods.postal') },
      ],
      value: draft.paidMethod,
      onChange: (value) => {
        draft.paidMethod = value;
        draft.paidAccountId = null;
        accountPicker.setItems(accountItems());
        accountPicker.setValue(null);
        renderMethod();
      },
    }));
  };
  renderMethod();
  const cashMoves = docType !== 'compensation' && docType !== 'purchaseCredit';
  if (!cashMoves) { draft.paidNow = 0; draft.paidAccountId = null; }
  if (cashMoves) body.appendChild(el('div', { class: 'grid-2' },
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
    field({ label: t('payments.method'), control: methodNode })));
  if (cashMoves) body.appendChild(el('div', { class: 'grid-2' },
    field({ label: t('documents.paidAccount'), control: accountPicker.node, hint: t('payments.accountHint') })));
  body.appendChild(field({
    label: t('common.notes'),
    control: textArea({ value: draft.notes, onInput: (value) => { draft.notes = value; } }),
  }));
  renderLines();
  updateTotals();

  // This editor's own unsaved-guard key (3.3.27): marking/clearing it must
  // never touch another owner's guard, and closing the editor — saved,
  // cancelled or discarded — releases exactly this key via onClose below.
  const unsavedKey = 'documents-editor';
  const saveOnce = async (andNew) => {
    // A new attempt replaces the previous SUBMIT error only: clearing every
    // .inline-error also erased the line warnings (expired stock, missing
    // unit datum) the user still needs while fixing the save (F-24).
    body.querySelectorAll('.inline-error--submit, .error-list--submit').forEach((node) => node.remove());
    try {
      const payload = {
        ...draft,
        // Every line stays in the payload — itemless ones included
        // (P0-08): filtering them out here deleted a priced line silently
        // while the totals bar had counted it. Validation now refuses
        // the save naming the line («اختر الصنف أو احذف السطر»).
        // Strip editor-only fields (_hintNode is a DOM node): IndexedDB
        // cannot clone it and the save died silently in 3.3.18.
        lines: draft.lines.map((line) => {
          const { _hintNode, _baseUnitPrice, ...clean } = line;
          return clean;
        }),
      };
      // Validation BEFORE every confirmation below: an invoice that cannot
      // be saved (missing party, zero quantity, duplicate item, oversold,
      // «مدفوع الآن» with no account, a stale edit, a licence-locked
      // device) must show that refusal, never a negative-stock or
      // negative-treasury warning for a write that will not happen. This
      // is the store's own validateDocument over the same fresh lists and
      // merged shape createDocument/updateDocument will judge, so the
      // verdict cannot drift from the save's; the store re-validates at
      // commit regardless. Warnings (zero price, paid beyond total) are
      // not shown here — the save still reports them once, as before.
      await store.assertWritable();
      let currentExisting = null;
      if (isEdit) {
        currentExisting = await store.get('documents', existing.id);
        if (!currentExisting || Number(currentExisting.rev || 0) !== Number(existing.rev || 0)) {
          throw new StoreError('validation.recordChangedElsewhere',
            { store: 'documents', id: existing.id });
        }
      }
      const [freshItems, freshParties, freshDocuments] = await Promise.all([
        store.list('items'), store.list('parties'), store.list('documents'),
      ]);
      const validation = validateDocument(
        isEdit ? { ...currentExisting, ...payload } : payload,
        {
          items: freshItems,
          parties: freshParties,
          documents: freshDocuments,
          original: currentExisting,
          options: isEdit ? { allowMissingLot: true } : {},
        });
      if (!validation.ok) throw new StoreError('validation.documentInvalid', validation);
      // Editing/creating a purchase, return or purchase return can push stock
      // below zero (goods already sold): warn and confirm, never hard-block a
      // legitimate correction. Overselling itself stays hard-blocked in the store.
      let allowNegativeStockTimeline = false;
      // The candidate is judged in the merged shape the store will judge:
      // an edit keeps its original createdAt, so a backdated purchase
      // moved onto a sale's day meets this confirm window instead of
      // passing the pre-check and hitting the store's hard refusal.
      const candidateShape = {
        ...payload,
        id: existing ? existing.id : 'candidate',
        createdAt: currentExisting ? currentExisting.createdAt : undefined,
      };
      if (!['sale', 'compensation', 'purchaseReturn'].includes(docType)) {
        const negative = negativeStockAfter({
          documents: freshDocuments, items: freshItems,
          candidate: candidateShape,
          original: currentExisting,
        });
        if (negative.length) {
          const confirmed = await confirmSheet({
            title: t('documents.negativeStockTitle'),
            message: t('documents.negativeStockWarning', { item: negative[0].itemName, after: negative[0].afterText }),
            confirmLabel: t('documents.negativeStockConfirm'),
            tone: 'danger',
          });
          if (!confirmed) return;
          allowNegativeStockTimeline = true;
        }
      }
      if (isEdit && docType === 'sale') {
        const released = saleStockReleaseDiff(currentExisting, payload, freshItems)
          .map((entry) => ({ ...entry, qty3: entry.qty3 - (warnedReleaseBaseQty.get(entry.itemId) || 0) }))
          .filter((entry) => entry.qty3 > 0)
          .map((entry) => ({ ...entry, qtyText: formatQty(entry.qty3, { unit: entry.unit }) }));
        if (!(await confirmStockRelease(released, t('documents.stockReleaseConfirm')))) return;
      }
      if (docType === 'saleReturn') {
        const excess = saleReturnExcess({
          documents: freshDocuments, items: freshItems,
          candidate: candidateShape,
          original: currentExisting,
        });
        if (excess.length) {
          const confirmed = await confirmSheet({
            title: t('documents.returnExcessTitle'),
            message: t('documents.returnExcessWarning', { item: excess[0].itemName, requested: excess[0].requestedText, sold: excess[0].soldText }),
            confirmLabel: t('documents.negativeStockConfirm'),
            tone: 'danger',
          });
          if (!confirmed) return;
        }
      }
      // «مدفوع الآن» is treasury money on every document type: compare the
      // old record's effect with the payload actually being saved. Paying
      // more on a purchase / sale return drains the increase (moving it
      // drains the new account in full), but shrinking, clearing or moving
      // an incoming sale / purchase-return paidNow drains the account it
      // landed in just the same. Warn (never block) before the password.
      if (docType === 'sale') {
        const party = freshParties.find((row) => row.id === payload.partyId);
        if (party && party.creditLimit) {
          const totals = computeDocumentTotals(payload);
          const balanceEntry = derived.partyBalances.get(payload.partyId);
          let balance = balanceEntry ? balanceEntry.customer : 0;
          if (isEdit && currentExisting) {
            balance -= computeDocumentTotals(currentExisting).total
              - Math.trunc(currentExisting.paidNow || 0);
          }
          const projected = balance + totals.total - Math.trunc(payload.paidNow || 0);
          if (projected > party.creditLimit) {
            const confirmed = await confirmSheet({
              title: t('documents.creditLimitTitle'),
              message: t('documents.creditLimitWarning', {
                limit: money(party.creditLimit), projected: money(projected),
              }),
              confirmLabel: t('documents.negativeStockConfirm'),
              tone: 'danger',
            });
            if (!confirmed) return;
          }
        }
      }
      if (!(await confirmNegativeTreasury(store, treasuryChangeOutflows(
        documentTreasuryEffects(isEdit ? existing : null), documentTreasuryEffects(payload))))) return;
      // Editing an existing document needs the fixed password (3.3.11);
      // creating a new one never asks.
      if (isEdit && !(await requirePasswordSheet())) return;
      if (isEdit) {
        const result = await store.updateDocument(existing.id, payload, { validation: { allowMissingLot: true }, allowNegativeStockTimeline });
        showWarnings(result.warnings);
        toast(t('documents.updated', { noun: noun(docType), number: existing.number }), { tone: 'success' });
      } else {
        const result = await store.createDocument(payload);
        showWarnings(result.warnings);
        toast(t('documents.saved', { noun: noun(docType), number: result.record.number }), { tone: 'success' });
      }
      // A saved record leaves no draft behind. The dirty flag is cleared before the sheet is
      // announced or closed: otherwise the close path refuses to close it and the user is told
      // «لديك تعديلات غير محفوظة» over a record that is already saved.
      saved = true;
      dirty = false;
      setUnsaved(false, unsavedKey);
      sheet.setDirty(false);
      globalThis.document.dispatchEvent(new CustomEvent('pt:saved'));
      if (andNew) {
        // Close without a pop and let the fresh editor reuse this sheet's
        // history entry: a deferred history.back() racing the new editor
        // is what left the fresh sheet looking dirty, and a second entry
        // would leave a dead Back under the fresh editor (3.3.27). Only
        // when this editor is the top sheet — with a picker still over it,
        // the entries cannot collapse into one.
        const reuseHistoryEntry = sheetDepth() === 1;
        sheet.closeSilently();
        // Refresh the list behind the editor NOW: cancelling the fresh
        // empty editor must reveal the invoices just saved, not the
        // snapshot from before the first save.
        if (onSaved) await onSaved();
        await openEditor(ctx, { type: docType, division: draft.division, reuseHistoryEntry, onSaved });
        // the next document starts empty, so nothing is pending: clear the flag the closing
        // sheet may have set on its way out
        setUnsaved(false, unsavedKey);
      } else {
        afterSave(ctx, listViewFor(docType), sheet);
      }
    } catch (error) {
      // The headline names the actual field/line to fix, not the generic
      // «بيانات الفاتورة غير مكتملة»: the specific validation messages were
      // already computed and sat in a list under a generic toast.
      const messages = documentErrorMessages(error);
      const message = messages[0];
      const errorNode = inlineError(message);
      errorNode.classList.add('inline-error--submit');
      body.insertBefore(errorNode, body.firstChild);
      sheet.showError(message);
      // A failed save must never look silent (3.3.18): toast it and bring
      // the inline error into view wherever the sheet was scrolled.
      toast(message, { tone: 'danger', duration: 6000 });
      if (errorNode.scrollIntoView) errorNode.scrollIntoView({ block: 'start' });
      if (messages.length > 1) {
        const list = el('ul', { class: 'error-list error-list--submit' });
        for (const text of messages.slice(1)) {
          list.appendChild(el('li', {}, text));
        }
        body.insertBefore(list, body.firstChild.nextSibling);
      }
    }
  };

  // Re-entry guard for the save itself (3.3.24): «حفظ» and «حفظ وجديد» call this
  // one function, so a double tap across the two buttons — or any second call
  // while the first is still confirming/writing — must not create the document
  // twice. The sheet-level busy flag is the first line; this is the second.
  let saving = false;
  const save = async (andNew) => {
    if (saving) return;
    saving = true;
    try {
      await saveOnce(andNew);
    } finally {
      saving = false;
    }
  };

  let dirty = false;
  let saved = false;
  const markDirty = () => {
    // a sheet that has just saved is closing: the blur of the field the save button took focus
    // from must not mark it dirty again
    if (saved || dirty) return;
    dirty = true;
    setUnsaved(true, unsavedKey);
    sheet.setDirty(true);
  };

  const sheet = openSheet({
    title: isEdit
      ? t('documents.editTitle', { type: typeLabel(docType), number: existing.number })
      : t('documents.newTitle', { type: typeLabel(docType) }),
    subtitle: t(`divisions.${draft.division}`),
    size: 'full',
    content: body,
    summary: totalsNode,
    reuseHistoryEntry: reuseHistoryEntry === true,
    // However this editor leaves — saved, «إلغاء» discarding the draft, or
    // closed by a route change — its guard key goes with it, and only it.
    onClose: () => setUnsaved(false, unsavedKey),
    actions: [
      // the explicit way out of a dirty editor: discard on purpose
      { label: t('common.cancel'), closeOnClick: false, onClick: () => sheet.close(true) },
      // save() closes this sheet itself; letting the button wrapper close it first is what made
      // the dirty guard toast «لديك تعديلات غير محفوظة» over a record that had just been saved
      isEdit ? null : { label: t('documents.saveAndNew'), closeOnClick: false, onClick: () => save(true) },
      { label: t('common.save'), primary: true, closeOnClick: false, onClick: () => save(false) },
    ].filter(Boolean),
  });
  body.addEventListener('input', markDirty, true);
  body.addEventListener('change', markDirty, true);
}

function accountsForMethod(accounts, method) {
  const kinds = method === 'transfer' ? ['bank'] : method === 'postal' ? ['postal'] : ['cash'];
  return accounts.filter((account) => kinds.includes(account.kind));
}

/** 'YYYY-MM-DD' -> 'YYYY-MM' for the month field. */
function monthOfExpiry(iso) {
  const text = String(iso || '').slice(0, 7);
  return /^\d{4}-\d{2}$/.test(text) ? text : '';
}

/** 'YYYY-MM' -> the ISO date of the last day of that month. */
export function lastDayOfMonth(monthKey) {
  const match = /^(\d{4})-(\d{2})$/.exec(String(monthKey || ''));
  if (!match) return '';
  const year = Number(match[1]);
  const month = Number(match[2]);
  const last = new Date(Date.UTC(year, month, 0));
  return last.toISOString().slice(0, 10);
}

/** 'YYYY-MM-DD' -> 'MM/YYYY' for display. */
export function monthText(iso) {
  const text = String(iso || '').slice(0, 7);
  if (!/^\d{4}-\d{2}$/.test(text)) return '';
  return `${text.slice(5, 7)}/${text.slice(0, 4)}`;
}

export function listViewFor(type) {
  if (type === 'purchase') return 'purchases';
  if (type === 'saleReturn' || type === 'purchaseReturn') return 'returns';
  if (type === 'compensation' || type === 'purchaseCredit') return 'compensations';
  return 'sales';
}

/** One validation entry as a sentence naming its field and line. */
const STORE_CODE_TEXT = {}; // texts live in i18n validation.*

export function validationEntryText(entry) {
  const line = Number.isInteger(entry && entry.index) ? digits(String(entry.index + 1)) : null;
  const text = STORE_CODE_TEXT[entry.code]
    || t(entry.code, { ...(entry.params || {}), line });
  const prefix = line ? t('validation.linePrefix', { line }) : '';
  return line && !text.startsWith(prefix) ? `${prefix}: ${text}` : text;
}

/** Every specific reason a document save was refused, field by field. */
export function documentErrorMessages(error) {
  const errors = (error && error.details && error.details.errors) || [];
  if (errors.length) return errors.map((entry) => validationEntryText(entry));
  // Params carry the specifics the message names — e.g. the linked
  // document numbers blocking an invoice delete.
  if (error && error.code && STORE_CODE_TEXT[error.code]) return [STORE_CODE_TEXT[error.code]];
  if (error && error.code && t(error.code) !== error.code) {
    return [t(error.code, (error.details && error.details.params) || undefined)];
  }
  return [String(error && error.message ? error.message : error)];
}

function showWarnings(warnings) {
  if (!warnings || warnings.length === 0) return;
  // Every warning, not only the first: discount-beyond-total, paid-beyond-
  // total and a zero-price line can all ride on one save.
  for (const warning of warnings) {
    toast(validationEntryText(warning), { tone: 'warning', duration: 6000 });
  }
}

export async function renderDetail(ctx) {
  const { store, route, container, navigate } = ctx;
  if (!route.id) {
    container.appendChild(emptyState({
      title: t('documents.noIdTitle'),
      hint: t('documents.noIdHint'),
      actionLabel: t('nav.sales'),
      onAction: () => navigate('sales'),
    }));
    return;
  }
  const document = await store.get('documents', route.id);
  if (!document) {
    container.appendChild(emptyState({ title: t('common.notFound'), hint: t('documents.notFoundHint') }));
    return;
  }
  const dataset = await store.loadDataset();
  const settings = await store.settings();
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
        label: t('documents.print'),
        onClick: () => previewDocument(ctx, document, party),
      }),
      button({
        label: t('common.delete'),
        tone: 'danger',
        onClick: async () => {
          const negative = negativeStockAfter({
            documents: dataset.documents, items: dataset.items, candidate: null, original: document,
          });
          const warning = negative.length
            ? ` ${t('documents.negativeStockWarning', { item: negative[0].itemName, after: negative[0].afterText })}`
            : '';
          // Deleting a document whose «مدفوع الآن» came IN (sale / purchase
          // return) pulls that money back out of its account: warn before
          // it goes negative, before the password sheet below. Deleting an
          // outgoing one only returns money and never warns.
          if (!(await confirmNegativeTreasury(store, treasuryChangeOutflows(
            documentTreasuryEffects(document), [])))) return;
          const confirmed = await confirmSheet({
            title: t('documents.deleteTitle', { noun: noun(document.type) }),
            message: t('documents.deleteMessage', { noun: noun(document.type), number: document.number }) + warning
              + stockReleaseText(saleStockReleaseLines(document, dataset.items)),
            confirmLabel: t('common.delete'),
            requirePassword: true,
            tone: 'danger',
          });
          if (!confirmed) return;
          try {
            await store.deleteDocument(document.id, EDIT_DELETE_PASSWORD, { allowNegativeStockTimeline: negative.length > 0, expectedRev: document.rev });
          } catch (error) {
            // A linked invoice's refusal names the linked numbers; it
            // must reach the screen, not die as an unhandled rejection.
            toast(documentErrorMessages(error)[0], { tone: 'error', duration: 6000 });
            return;
          }
          toast(t('documents.deleted', { noun: noun(document.type) }), { tone: 'success' });
          // back to the list the document came from, not always to sales
          navigate(listViewFor(document.type));
        },
      }),
    ),
  }));

  const single = documentRemaining(document, dataset.payments, { chequeBalanceAt: settings.private.chequeBalanceAt });
  const infoCells = [
    infoCell(t('documents.number'), document.number),
    infoCell(t('common.date'), fmtDate(document.date)),
    infoCell(t('documents.dueDate'), document.dueDate ? fmtDate(document.dueDate) : '—'),
    infoCell(t(PURCHASE_TYPES.includes(document.type) ? 'parties.supplierLabel' : 'parties.customerLabel'), party ? party.name : t('common.unknown')),
    infoCell(t('documents.paidNow'), money(single.paidNow)),
  ];
  // the same three terms the printed invoice shows, in the same order, from the same function
  if (single.allocated) infoCells.push(infoCell(t('documents.paidByVouchers'), money(single.allocated)));
  infoCells.push(
    infoCell(t('documents.remaining'), money(Math.max(0, single.remaining))),
    infoCell(t('common.total'), money(totals.total)));
  // Return credit beside the invoice, display only: linked returns net against
  // this invoice on paper; unallocated ones already reduce the party balance,
  // so naming them stops «المتبقي» reading higher than what is actually owed.
  // The net reads the credit APPLIED to this invoice — its own linked
  // return capped at what it owes, plus excess carried from an earlier
  // paid invoice — and never goes negative: a paid invoice with a 4,000
  // linked return nets to 0 here (the 4,000 covers the next invoice),
  // not −4,000.
  const returnCredit = documentReturnCredit(document, dataset.documents, dataset.payments,
    { chequeBalanceAt: settings.private.chequeBalanceAt });
  const appliedReturnCredit = linkedReturnCreditByDocument(dataset.documents, dataset.payments,
    { chequeBalanceAt: settings.private.chequeBalanceAt }).get(document.id) || 0;
  if (returnCredit.linked || appliedReturnCredit) {
    if (returnCredit.linked) {
      infoCells.push(infoCell(t('documents.linkedReturns'), money(returnCredit.linked)));
    }
    infoCells.push(infoCell(t('documents.netAfterLinkedReturns'),
      money(Math.max(0, single.remaining - appliedReturnCredit))));
  }
  if (returnCredit.unallocated) {
    infoCells.push(infoCell(
      t(document.type === 'purchase' ? 'documents.unallocatedReturnsSupplier' : 'documents.unallocatedReturnsCustomer'),
      money(returnCredit.unallocated)));
  }
  const info = el('div', { class: 'info-grid' }, ...infoCells);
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
      if (column.key === 'net') return money(line.net);
      return '';
    },
  });
  container.appendChild(card({
    title: t('documents.lines'),
    children: frag(linesTable,
      el('div', { class: 'totals-summary' },
        summaryRow(t('documents.subtotal'), money(totals.subtotal + (totals.lineDiscountTotal || 0))),
        totals.lineDiscountTotal ? summaryRow(t('documents.lineDiscount'), money(-totals.lineDiscountTotal)) : null,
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
      el('td', {}, money(line.net))));
  }
  table.appendChild(tbody);
  wrapper.appendChild(table);
  wrapper.appendChild(el('p', { class: 'print-total' }, `${t('common.total')}: ${money(totals.total)}`));
  if (document.paidNow) wrapper.appendChild(el('p', {}, `${t('documents.paidNow')}: ${money(document.paidNow)}`));
  return wrapper;
}

/** Builds the document plan and opens the shared preview (PDF, print, share, WhatsApp). */
/**
 * The two balance lines printed on a document. «الرصيد السابق» is the party balance
 * immediately before this document in the chronological statement and «الحالي» the
 * balance immediately after it (paidNow included), so later movements never change
 * what an old invoice prints.
 */
export async function documentBalance(ctx, document, party) {
  if (!party) return null;
  const dataset = await ctx.store.loadDataset();
  const settings = await ctx.store.settings();
  const side = ['sale', 'saleReturn', 'compensation'].includes(document.type) ? 'customer' : 'supplier';
  return movementHistoricalBalance({
    partyId: party.id,
    role: side,
    refId: document.id,
    documents: dataset.documents,
    payments: dataset.payments,
    openingBalances: dataset.openingBalances,
          items: dataset.items,
  }, { chequeBalanceAt: settings.private.chequeBalanceAt });
}

export async function previewDocument(ctx, document, party) {
  const dataset = await ctx.store.loadDataset();
  const settings = await ctx.store.settings();
  const totals = computeDocumentTotals(document);
  const balance = await documentBalance(ctx, document, party);
  // userNames lives in meta now; a legacy settings copy still counts underneath it
  const userNames = {
    ...(settings.private.userNames || {}),
    ...((await ctx.store.getMeta('userNames', null)) || {}),
  };
  const plan = buildInvoicePlan({
    document,
    party,
    items: dataset.items,
    settings,
    balance,
    allocated: documentRemaining(document, dataset.payments, { chequeBalanceAt: settings.private.chequeBalanceAt }).allocated,
    // Print reads the credit APPLIED to this invoice (excess from a paid
    // invoice's linked return covers the next one), never the raw linked
    // sum — otherwise a paid invoice prints a negative net and the next
    // invoice prints a phantom remaining with no return in sight.
    returnCredit: {
      ...documentReturnCredit(document, dataset.documents, dataset.payments,
        { chequeBalanceAt: settings.private.chequeBalanceAt }),
      linked: linkedReturnCreditByDocument(dataset.documents, dataset.payments,
        { chequeBalanceAt: settings.private.chequeBalanceAt }).get(document.id) || 0,
    },
    creatorName: userNames[document.createdBy] || '',
  });
  return openDocumentPreview({
    plan,
    fileName: documentFileName('invoice', document.number, 'pdf'),
    title: `${documentTitle(document.type)} ${document.number}`,
    pdfOptions: { title: `${documentTitle(document.type)} ${document.number}`, author: settings.public.businessName || 'Nomo' },
    partyPhone: party ? party.phone : '',
    shareText: `${documentTitle(document.type)} ${document.number} · ${money(totals.total)} ${t('common.currency')}`,
  });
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
