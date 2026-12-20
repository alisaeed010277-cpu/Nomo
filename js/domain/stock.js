// Stock replay: weighted-average cost per item, computed by a deterministic pass
// over documents ordered by (date, createdAt, id). Derived only; never synced.
//
// M3 (owner's addendum A): medicines carry an expiry month/year and NO lots.
// On-hand quantity per (item, expiry) is derived inside this replay and never stored:
//   purchases add to their expiry bucket;
//   sales consume buckets FEFO (earliest expiry first), in replay order;
//   a sale return linked to its sale line goes back to the buckets it was taken from,
//   otherwise to the expiry the user typed on the return line;
//   a purchase return removes from the expiry typed on the return line;
//   a sale with nothing on hand leaves the rest unallocated ('بدون تاريخ صلاحية')
//   until a purchase replayed before it can cover it.
// Cost stays a weighted average per item; expiry never changes the cost.

import { costFor, divRoundHalfUp, lineTotal } from './money.js';
import { toBaseQty3, formatQty } from './qty.js';
import { computeDocumentTotals } from './ledger.js';
import { itemDisplayName } from '../config/divisions.js';

export const STOCK_EFFECT = {
  purchase: 1,
  sale: -1,
  saleReturn: 1,
  purchaseReturn: -1,
  compensation: -1,
  purchaseCredit: 0,
};

/** Document types that take stock out to a customer: a sale, and a compensation. */
export const STOCK_OUT_TO_CUSTOMER = ['sale', 'compensation'];

/** Base-unit quantity of one document's lines, aggregated per item. */
function aggregatedBaseQty3(document, itemMap) {
  const totals = new Map();
  for (const line of (document && document.lines) || []) {
    const item = itemMap.get(line.itemId);
    if (!item || !Number.isInteger(line.qty3)) continue;
    totals.set(item.id, (totals.get(item.id) || 0) + toBaseQty3(item, line.qty3, line.unit));
  }
  return totals;
}

/**
 * The no-sale-without-stock rule, as a pure check the store runs at commit time.
 *
 * Returns one shortage per tracked item the candidate would oversell:
 * { itemId, itemName, unit, availableQty3, requestedQty3 } in base units, where
 * availableQty3 is what this candidate may take: the on-hand quantity computed from
 * every other live document, but never less than the quantity the document being
 * edited already had out (originalQty3). That floor is what keeps a legitimate edit
 * of an old invoice saveable in a book that already went negative before this rule
 * existed, while any increase beyond the original still has to be covered by real
 * stock. A brand-new sale has no original, so a zero or negative balance refuses it.
 *
 * Lines of the same item are aggregated before comparing, quantities are converted
 * to the base unit (tons through the item's bags-per-ton), returns and purchases are
 * never refused, and an item the owner explicitly marked «لا يتتبع المخزون»
 * (tracksStock === false) is exempt: it has no stock to sell from by design.
 */
export function stockShortages({ documents, items, candidate, original }) {
  if (!candidate || !STOCK_OUT_TO_CUSTOMER.includes(candidate.type)) return [];
  const itemMap = new Map((items || []).map((item) => [item.id, item]));
  const requested = aggregatedBaseQty3(candidate, itemMap);
  if (requested.size === 0) return [];
  const originalQty = original && STOCK_OUT_TO_CUSTOMER.includes(original.type)
    ? aggregatedBaseQty3(original, itemMap)
    : new Map();
  const onHand = new Map();
  for (const document of documents || []) {
    if (!document || document.deletedAt || document.status === 'draft') continue;
    if (original && document.id === original.id) continue;
    if (!original && candidate.id && document.id === candidate.id) continue;
    const effect = STOCK_EFFECT[document.type] || 0;
    if (effect === 0) continue;
    for (const [itemId, qty3] of aggregatedBaseQty3(document, itemMap)) {
      onHand.set(itemId, (onHand.get(itemId) || 0) + effect * qty3);
    }
  }
  const shortages = [];
  for (const [itemId, requestedQty3] of requested) {
    const item = itemMap.get(itemId);
    if (!item || item.tracksStock === false) continue;
    const availableQty3 = Math.max(onHand.get(itemId) || 0, originalQty.get(itemId) || 0);
    if (requestedQty3 > availableQty3) {
      shortages.push({
        itemId,
        itemName: itemDisplayName(item),
        unit: item.baseUnit,
        availableQty3,
        requestedQty3,
        availableText: formatQty(Math.max(availableQty3, 0), { unit: item.baseUnit }),
        requestedText: formatQty(requestedQty3, { unit: item.baseUnit }),
      });
    }
  }
  return shortages;
}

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

/* --------------------------------------------------------------- expiry buckets */

function newExpiryState() {
  // dated: Map('YYYY-MM-DD' -> qty3), undated: qty3 with no expiry, unallocated: qty3
  // that left the item with no expiry to charge it to (negative stock).
  return { dated: new Map(), undated: 0, unallocated: 0 };
}

function expiryKey(value) {
  const text = String(value || '').slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : '';
}

function addToBucket(expiryState, expiry, qty3) {
  const key = expiryKey(expiry);
  if (!key) {
    expiryState.undated += qty3;
    return;
  }
  expiryState.dated.set(key, (expiryState.dated.get(key) || 0) + qty3);
}

/** Consumes FEFO: earliest expiry first, then undated stock. Returns what it took. */
function consumeFefo(expiryState, qty3) {
  const allocation = [];
  let left = qty3;
  const keys = [...expiryState.dated.keys()]
    .filter((key) => expiryState.dated.get(key) > 0)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const key of keys) {
    if (left <= 0) break;
    const available = expiryState.dated.get(key);
    const take = Math.min(available, left);
    expiryState.dated.set(key, available - take);
    allocation.push({ expiry: key, qty3: take });
    left -= take;
  }
  if (left > 0 && expiryState.undated > 0) {
    const take = Math.min(expiryState.undated, left);
    expiryState.undated -= take;
    allocation.push({ expiry: null, qty3: take });
    left -= take;
  }
  if (left > 0) {
    // Nothing left to charge: the rest is negative stock with no expiry.
    expiryState.unallocated -= left;
    allocation.push({ expiry: null, qty3: left, unallocated: true });
    left = 0;
  }
  return allocation;
}

/**
 * Replays every document for every item.
 * Returns { movements, itemState, docCosts, expiry }.
 * expiry: Map(itemId -> { dated: Map(expiry -> qty3), undated, unallocated }).
 */
export function replayStock({ documents, items }) {
  const itemMap = new Map((items || []).map((item) => [item.id, item]));
  const state = new Map();
  for (const item of items || []) state.set(item.id, initialState(item));
  const movements = [];
  const docCosts = new Map();
  const expiry = new Map();
  const ordered = sortDocuments((documents || []).filter((document) => document.status !== 'draft'));
  const context = { documents: new Map(), itemMap };

  function expiryStateFor(itemId) {
    if (!expiry.has(itemId)) expiry.set(itemId, newExpiryState());
    return expiry.get(itemId);
  }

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
      const expiryState = expiryStateFor(item.id);
      let expiryAllocation = null;
      if (effect > 0) {
        // Receipt: value comes from what was paid for the line (after line and invoice discounts).
        const linkedReturn = document.type === 'saleReturn' && document.sourceDocumentId;
        costPiasters = linkedReturn
          ? costFor(baseQty3, costInfo.costMilli)
          : line.netAfterInvoiceDiscount;
        const receiptMilli = baseQty3 > 0 ? divRoundHalfUp(costPiasters * 1000000, baseQty3) : costInfo.costMilli;
        itemState.qty3 += baseQty3;
        itemState.valuePiasters += costPiasters;
        recomputeCost(itemState);
        if (document.type === 'purchase') {
          addToBucket(expiryState, line.expiry, baseQty3);
        } else if (document.type === 'saleReturn') {
          // Back to the buckets the original sale took from, when the line is linked.
          const source = document.sourceDocumentId ? context.documents.get(document.sourceDocumentId) : null;
          const sourceLine = source
            ? source.lines.find((row) => row.itemId === line.itemId && (line.sourceLineIndex === undefined || row.index === line.sourceLineIndex))
            : null;
          if (sourceLine && Array.isArray(sourceLine.expiryAllocation)) {
            expiryAllocation = sourceLine.expiryAllocation.map((row) => ({ ...row }));
            for (const row of sourceLine.expiryAllocation) addToBucket(expiryState, row.expiry, row.qty3);
          } else {
            addToBucket(expiryState, line.expiry, baseQty3);
          }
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
          expiry: expiryKey(line.expiry),
          provisional: false,
        };
        movements.push(movement);
        docRecord.lines.push({
          itemId: item.id, index: line.index, baseQty3, costMilli: receiptMilli, costPiasters,
          provisionalCost: false, expiryAllocation: expiryAllocation || [{ expiry: expiryKey(line.expiry) || null, qty3: baseQty3 }],
        });
        docRecord.totalCost += costPiasters;
        itemState.lastMovementDate = document.date;
        continue;
      }
      if (effect < 0) {
        costPiasters = costFor(baseQty3, costInfo.costMilli);
        itemState.qty3 -= baseQty3;
        itemState.valuePiasters -= costPiasters;
        recomputeCost(itemState);
        if (document.type === 'purchaseReturn') {
          const key = expiryKey(line.expiry);
          if (key) expiryState.dated.set(key, (expiryState.dated.get(key) || 0) - baseQty3);
          else expiryState.undated -= baseQty3;
          expiryAllocation = [{ expiry: key || null, qty3: baseQty3 }];
        } else {
          expiryAllocation = consumeFefo(expiryState, baseQty3);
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
          qty3: -baseQty3,
          unitCostMilli: costInfo.costMilli,
          valuePiasters: -costPiasters,
          qtyAfter3: itemState.qty3,
          costMilliAfter: itemState.costMilli,
          expiry: expiryKey(line.expiry),
          expiryAllocation,
          provisional: costInfo.provisional === true,
        };
        movements.push(movement);
        docRecord.lines.push({
          itemId: item.id, index: line.index, baseQty3, costMilli: costInfo.costMilli, costPiasters,
          provisionalCost: costInfo.provisional === true, expiryAllocation,
        });
        docRecord.totalCost += costPiasters;
        itemState.lastMovementDate = document.date;
        continue;
      }
      // purchaseCredit: no stock movement, keeps the item cost untouched.
      docRecord.lines.push({ itemId: item.id, index: line.index, baseQty3, costMilli: itemState.costMilli, costPiasters: 0, provisionalCost: false });
    }
    docCosts.set(document.id, docRecord);
  }

  return { movements, itemState: state, docCosts, expiry };
}

/* --------------------------------------------------------------- expiry reading */

/** The expiry buckets of one item as rows, earliest expiry first. */
export function expiryRows(expiryMap, itemId) {
  const state = expiryMap && expiryMap.get ? expiryMap.get(itemId) : null;
  if (!state) return [];
  const rows = [];
  for (const [expiry, qty3] of state.dated) {
    if (qty3 === 0) continue;
    rows.push({ expiry, qty3 });
  }
  rows.sort((a, b) => (a.expiry < b.expiry ? -1 : a.expiry > b.expiry ? 1 : 0));
  if (state.undated !== 0) rows.push({ expiry: null, qty3: state.undated, undated: true });
  if (state.unallocated !== 0) rows.push({ expiry: null, qty3: state.unallocated, unallocated: true });
  return rows;
}

/** Earliest expiry that still has stock on hand, for the sale line hint. */
export function nearestExpiry(expiryMap, itemId) {
  const state = expiryMap && expiryMap.get ? expiryMap.get(itemId) : null;
  if (!state) return null;
  const keys = [...state.dated.entries()].filter(([, qty3]) => qty3 > 0).map(([expiry]) => expiry).sort();
  return keys.length ? keys[0] : null;
}

/** Total on-hand quantity of one item across every bucket. */
export function expiryTotal(expiryMap, itemId) {
  const rows = expiryRows(expiryMap, itemId);
  return rows.reduce((sum, row) => sum + row.qty3, 0);
}

/**
 * Buckets expiring within each threshold, plus the already-expired ones.
 * threshold selection: the smallest configured threshold the bucket fits in.
 */
export function expiryReport({ items, expiry, asOf, thresholds = [30, 60, 90] }) {
  const today = new Date(`${asOf}T00:00:00Z`).getTime();
  const near = [];
  const expired = [];
  const undated = [];
  const unallocated = [];
  const limits = (thresholds && thresholds.length ? thresholds.slice() : [30, 60, 90]).sort((a, b) => a - b);
  for (const item of items || []) {
    if (item.division !== 'meds') continue;
    for (const row of expiryRows(expiry, item.id)) {
      if (row.qty3 === 0) continue;
      if (row.unallocated) {
        unallocated.push({ itemId: item.id, name: item.name, qty3: row.qty3 });
        continue;
      }
      if (row.undated) {
        undated.push({ itemId: item.id, name: item.name, qty3: row.qty3 });
        continue;
      }
      const expiryTime = new Date(`${row.expiry}T00:00:00Z`).getTime();
      const daysLeft = Math.floor((expiryTime - today) / (24 * 60 * 60 * 1000));
      const bucket = { itemId: item.id, name: item.name, expiry: row.expiry, qty3: row.qty3, daysLeft };
      if (daysLeft < 0) {
        expired.push(bucket);
        continue;
      }
      const matched = limits.find((threshold) => daysLeft <= threshold);
      if (matched !== undefined) {
        near.push({ ...bucket, threshold: matched });
      }
    }
  }
  near.sort((a, b) => a.daysLeft - b.daysLeft);
  expired.sort((a, b) => a.daysLeft - b.daysLeft);
  return { near, expired, undated, unallocated, thresholds: limits };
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
