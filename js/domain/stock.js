// Stock replay: weighted-average cost per item, computed by a deterministic pass
// over documents ordered by (date, createdAt, id). Derived only; never synced.

import { costFor, divRoundHalfUp, lineTotal } from './money.js';
import { toBaseQty3 } from './qty.js';
import { computeDocumentTotals } from './ledger.js';

export const STOCK_EFFECT = {
  purchase: 1,
  sale: -1,
  saleReturn: 1,
  purchaseReturn: -1,
  compensation: -1,
  purchaseCredit: 0,
};

export function sortDocuments(documents) {
  return (documents || []).slice().sort((a, b) => {
    if (a.date !== b.date) return a.date < b.date ? -1 : 1;
    if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
    return String(a.id) < String(b.id) ? -1 : 1;
  });
}

function initialState(item) {
  return {
    itemId: item.id,
    division: item.division,
    qty3: 0,
    valuePiasters: 0,
    costMilli: Math.trunc(item.defaultCost || 0) * 1000,
    provisional: false,
    lastMovementDate: null,
  };
}

function recomputeCost(state) {
  if (state.qty3 > 0) {
    state.costMilli = divRoundHalfUp(state.valuePiasters * 1000000, state.qty3);
  } else {
    // No stock on hand: keep the last known cost and keep value consistent with it.
    state.valuePiasters = costFor(state.qty3, state.costMilli);
  }
}

/** Cost of one line at the moment it is processed. */
function lineCost(item, state, line, document, baseQty3, context) {
  const effect = STOCK_EFFECT[document.type] || 0;
  if (!item.tracksStock) {
    return { costMilli: Math.trunc(item.defaultCost || 0) * 1000, provisional: Math.trunc(item.defaultCost || 0) === 0 };
  }
  if (effect > 0 && document.type === 'saleReturn' && document.sourceDocumentId) {
    const source = context.documents.get(document.sourceDocumentId);
    const sourceLine = source
      ? source.lines.find((row) => row.itemId === line.itemId && (line.sourceLineIndex === undefined || row.index === line.sourceLineIndex))
      : null;
    if (sourceLine && sourceLine.costMilli !== undefined) {
      return { costMilli: sourceLine.costMilli, provisional: sourceLine.provisionalCost === true };
    }
  }
  if (effect < 0 && document.type === 'purchaseReturn' && document.sourceDocumentId) {
    const source = context.documents.get(document.sourceDocumentId);
    const sourceLine = source
      ? source.lines.find((row) => row.itemId === line.itemId && (line.sourceLineIndex === undefined || row.index === line.sourceLineIndex))
      : null;
    if (sourceLine && sourceLine.costMilli !== undefined) {
      return { costMilli: sourceLine.costMilli, provisional: sourceLine.provisionalCost === true };
    }
  }
  if (effect < 0 && state.qty3 <= 0) {
    // Nothing on hand: the cost comes from the item default and is provisional until a
    // purchase is replayed before this sale.
    return { costMilli: state.costMilli, provisional: true };
  }
  return { costMilli: state.costMilli, provisional: state.provisional };
}

function lotKey(lotNo, expiry) {
  return `${lotNo || ''}|${expiry || ''}`;
}

/**
 * Replays every document for every item.
 * Returns { movements, itemState, docCosts, lots }.
 */
export function replayStock({ documents, items }) {
  const itemMap = new Map((items || []).map((item) => [item.id, item]));
  const state = new Map();
  for (const item of items || []) state.set(item.id, initialState(item));
  const movements = [];
  const docCosts = new Map();
  const lots = new Map();
  const ordered = sortDocuments((documents || []).filter((document) => document.status !== 'draft'));
  const context = { documents: new Map(), itemMap };

  for (const document of ordered) {
    const totals = computeDocumentTotals(document);
    const effect = STOCK_EFFECT[document.type] || 0;
    const docRecord = { id: document.id, type: document.type, lines: [], totalCost: 0 };
    context.documents.set(document.id, docRecord);
    for (const line of totals.lines) {
      const item = itemMap.get(line.itemId);
      if (!item) continue;
      const baseQty3 = toBaseQty3(item, line.qty3, line.unit);
      const itemState = state.get(item.id) || initialState(item);
      state.set(item.id, itemState);
      if (!item.tracksStock) {
        const costMilli = Math.trunc(item.defaultCost || 0) * 1000;
        const costPiasters = costFor(baseQty3, costMilli);
        docRecord.lines.push({ itemId: item.id, index: line.index, baseQty3, costMilli, costPiasters, provisionalCost: Math.trunc(item.defaultCost || 0) === 0, noStock: true });
        docRecord.totalCost += costPiasters;
        continue;
      }
      const costInfo = lineCost(item, itemState, line, document, baseQty3, context);
      let costPiasters = 0;
      if (effect > 0) {
        // Receipt: value comes from what was paid for the line (after line and invoice discounts).
        costPiasters = document.type === 'saleReturn' && document.sourceDocumentId
          ? costFor(baseQty3, costInfo.costMilli)
          : line.netAfterInvoiceDiscount;
        const receiptMilli = baseQty3 > 0 ? divRoundHalfUp(costPiasters * 1000000, baseQty3) : costInfo.costMilli;
        itemState.qty3 += baseQty3;
        itemState.valuePiasters += costPiasters;
        recomputeCost(itemState);
        if (document.type === 'purchase' && (line.lotNo || line.expiry)) {
          const key = lotKey(line.lotNo, line.expiry);
          const list = lots.get(item.id) || [];
          const found = list.find((row) => row.key === key);
          if (found) found.qty3 += baseQty3;
          else list.push({ key, lotNo: line.lotNo || '', expiry: line.expiry || '', qty3: baseQty3, costMilli: receiptMilli });
          lots.set(item.id, list);
        }
        const movement = {
          id: `${document.id}:${line.index}`,
          itemId: item.id,
          division: item.division,
          date: document.date,
          createdAt: document.createdAt,
          refType: document.type,
          refId: document.id,
          refNumber: document.number,
          lineIndex: line.index,
          qty3: baseQty3,
          unitCostMilli: receiptMilli,
          valuePiasters: costPiasters,
          qtyAfter3: itemState.qty3,
          costMilliAfter: itemState.costMilli,
          lotNo: line.lotNo || '',
          expiry: line.expiry || '',
          provisional: false,
        };
        movements.push(movement);
        docRecord.lines.push({ itemId: item.id, index: line.index, baseQty3, costMilli: receiptMilli, costPiasters, provisionalCost: false });
        docRecord.totalCost += costPiasters;
        itemState.lastMovementDate = document.date;
        continue;
      }
      if (effect < 0) {
        costPiasters = costFor(baseQty3, costInfo.costMilli);
        itemState.qty3 -= baseQty3;
        itemState.valuePiasters -= costPiasters;
        recomputeCost(itemState);
        if (item.division === 'meds') consumeLots(lots, item.id, baseQty3);
        const movement = {
          id: `${document.id}:${line.index}`,
          itemId: item.id,
          division: item.division,
          date: document.date,
          createdAt: document.createdAt,
          refType: document.type,
          refId: document.id,
          refNumber: document.number,
          lineIndex: line.index,
          qty3: -baseQty3,
          unitCostMilli: costInfo.costMilli,
          valuePiasters: -costPiasters,
          qtyAfter3: itemState.qty3,
          costMilliAfter: itemState.costMilli,
          lotNo: line.lotNo || '',
          expiry: line.expiry || '',
          provisional: costInfo.provisional === true,
        };
        movements.push(movement);
        docRecord.lines.push({ itemId: item.id, index: line.index, baseQty3, costMilli: costInfo.costMilli, costPiasters, provisionalCost: costInfo.provisional === true });
        docRecord.totalCost += costPiasters;
        itemState.lastMovementDate = document.date;
        continue;
      }
      // purchaseCredit: no stock movement, keeps the item cost untouched.
      docRecord.lines.push({ itemId: item.id, index: line.index, baseQty3, costMilli: itemState.costMilli, costPiasters: 0, provisionalCost: false });
    }
    docCosts.set(document.id, docRecord);
  }

  return { movements, itemState: state, docCosts, lots };
}

function consumeLots(lots, itemId, qty3) {
  const list = lots.get(itemId);
  if (!list) return;
  let left = qty3;
  const sorted = list.slice().sort((a, b) => {
    if (a.expiry === b.expiry) return a.key < b.key ? -1 : 1;
    if (!a.expiry) return 1;
    if (!b.expiry) return -1;
    return a.expiry < b.expiry ? -1 : 1;
  });
  for (const lot of sorted) {
    if (left <= 0) break;
    const take = Math.min(lot.qty3, left);
    lot.qty3 -= take;
    left -= take;
  }
}

/** FEFO suggestion: the earliest-expiry lot that still has stock. */
export function suggestLot(lots, itemId) {
  const list = (lots && lots.get(itemId)) || [];
  const open = list.filter((lot) => lot.qty3 > 0);
  open.sort((a, b) => {
    if (!a.expiry) return 1;
    if (!b.expiry) return -1;
    return a.expiry < b.expiry ? -1 : a.expiry > b.expiry ? 1 : 0;
  });
  return open[0] || null;
}

/** Lots expiring within each threshold, for the near-expiry report and alerts. */
export function nearExpiryLots(lots, asOf, thresholds) {
  const today = new Date(`${asOf}T00:00:00Z`).getTime();
  const out = [];
  for (const [itemId, list] of lots || []) {
    for (const lot of list) {
      if (lot.qty3 <= 0 || !lot.expiry) continue;
      const expiryTime = new Date(`${lot.expiry}T00:00:00Z`).getTime();
      const daysLeft = Math.floor((expiryTime - today) / (24 * 60 * 60 * 1000));
      const matched = (thresholds || []).find((threshold) => daysLeft <= threshold);
      if (matched !== undefined || daysLeft < 0) {
        out.push({ itemId, lotNo: lot.lotNo, expiry: lot.expiry, qty3: lot.qty3, daysLeft, threshold: daysLeft < 0 ? 'expired' : matched });
      }
    }
  }
  return out.sort((a, b) => a.daysLeft - b.daysLeft);
}

/** Average cost of one base unit in piasters (rounded for display). */
export function costPerBaseUnit(state) {
  return divRoundHalfUp(state.costMilli || 0, 1000);
}

/** Stock value in piasters for one item state. */
export function stockValue(state) {
  return Math.trunc(state.valuePiasters || 0);
}

/** Last purchase unit price of an item, used by the feed price-change hint. */
export function lastPurchasePrice(documents, itemId, unitName) {
  const ordered = sortDocuments(documents || []).filter((document) => document.type === 'purchase');
  for (let index = ordered.length - 1; index >= 0; index -= 1) {
    const document = ordered[index];
    const line = (document.lines || []).find((row) => row.itemId === itemId && (!unitName || row.unit === unitName));
    if (line) return { unitPrice: Math.trunc(line.unitPrice || 0), date: document.date, number: document.number };
  }
  return null;
}

/** Value of a sale line at cost, used by item profitability. */
export function lineCostValue(item, line, docCost) {
  if (docCost) {
    const found = docCost.lines.find((row) => row.index === line.index);
    if (found) return found.costPiasters;
  }
  return lineTotal(line.qty3, 0);
}
