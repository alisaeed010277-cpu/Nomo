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
 * Chronological, not just a final balance: a sale dated before the purchase that
 * covers it is refused (its cost would replay as zero and the purchase value
 * would vanish), and a back-dated sale that would starve a later sale is refused
 * for the excess. A purchase return is capped the same way — returning more to a
 * supplier than is on hand invents negative stock. Lines of the same item are
 * aggregated, quantities convert to the base unit, and an item marked
 * «لا يتتبع المخزون» (tracksStock === false) is exempt by design.
 *
 * Editing keeps its floor: re-saving an invoice at or below the quantity it
 * already had out, without moving it earlier, stays saveable in a book that
 * went negative before this rule existed.
 */
export const STOCK_OUT_TYPES = ['sale', 'compensation', 'purchaseReturn'];

export function stockShortages({ documents, items, candidate, original }) {
  if (!candidate || !STOCK_OUT_TYPES.includes(candidate.type)) return [];
  const itemMap = new Map((items || []).map((item) => [item.id, item]));
  const requested = aggregatedBaseQty3(candidate, itemMap);
  if (requested.size === 0) return [];
  const originalQty = original && STOCK_OUT_TYPES.includes(original.type)
    ? aggregatedBaseQty3(original, itemMap)
    : new Map();
  const candidateDate = String(candidate.date || '');
  const others = (documents || []).filter((document) => document
    && !document.deletedAt && document.status !== 'draft'
    && !(original && document.id === original.id)
    && !(!original && candidate.id && document.id === candidate.id));
  // One pass over the other documents builds every requested item's timeline;
  // the old shape rescanned (and re-aggregated) all documents per invoice line.
  const eventsByItem = new Map();
  for (const document of others) {
    const effect = STOCK_EFFECT[document.type] || 0;
    if (effect === 0) continue;
    for (const [itemId, qty3] of aggregatedBaseQty3(document, itemMap)) {
      if (!requested.has(itemId) || !qty3) continue;
      if (!eventsByItem.has(itemId)) eventsByItem.set(itemId, []);
      eventsByItem.get(itemId).push({
        date: String(document.date || ''),
        createdAt: String(document.createdAt || ''),
        id: String(document.id),
        delta: effect * qty3,
      });
    }
  }
  for (const events of eventsByItem.values()) {
    events.sort((a, b) => (a.date !== b.date ? (a.date < b.date ? -1 : 1)
      : a.createdAt !== b.createdAt ? (a.createdAt < b.createdAt ? -1 : 1)
        : (a.id < b.id ? -1 : 1)));
  }
  // The candidate lands at the end of its own day unless it is an edit keeping
  // its original timestamp, matching replay order (date, createdAt, id) — the
  // id breaks the tie when two documents share the same millisecond, exactly
  // as sortDocuments orders them in the replay itself.
  const candidateCreatedAt = String(candidate.createdAt || (original && original.createdAt) || '9999');
  const candidateId = String(candidate.id || (original && original.id) || '');
  const shortages = [];
  for (const [itemId, requestedQty3] of requested) {
    const item = itemMap.get(itemId);
    if (!item || item.tracksStock === false) continue;
    if (original && requestedQty3 <= (originalQty.get(itemId) || 0)
      && candidateDate >= String(original.date || '')) continue;
    const events = eventsByItem.get(itemId) || [];
    let baseline = 0;
    let worstWorsening = 0;
    let inserted = false;
    const checkPoint = (base, withCandidate) => {
      const worsening = Math.max(0, -withCandidate) - Math.max(0, -base);
      if (worsening > worstWorsening) worstWorsening = worsening;
    };
    for (const event of events) {
      if (!inserted && (event.date > candidateDate
        || (event.date === candidateDate && (event.createdAt > candidateCreatedAt
          || (event.createdAt === candidateCreatedAt && candidateId && event.id > candidateId))))) {
        checkPoint(baseline, baseline - requestedQty3);
        inserted = true;
      }
      baseline += event.delta;
      if (inserted) checkPoint(baseline, baseline - requestedQty3);
    }
    if (!inserted) checkPoint(baseline, baseline - requestedQty3);
    if (worstWorsening > 0) {
      const availableQty3 = Math.max(0, requestedQty3 - worstWorsening);
      shortages.push({
        itemId,
        itemName: itemDisplayName(item),
        unit: item.baseUnit,
        type: candidate.type,
        availableQty3,
        requestedQty3,
        availableText: formatQty(availableQty3, { unit: item.baseUnit }),
        requestedText: formatQty(requestedQty3, { unit: item.baseUnit }),
      });
    }
  }
  return shortages;
}

/**
 * Items whose on-hand quantity a document change would push below zero (or
 * further below zero than it already is): editing or deleting a purchase or a
 * sale return after the goods were sold, or returning more to a supplier than
 * is on hand. The sale rule above hard-blocks overselling; these paths only
 * warn, because correcting a genuinely wrong purchase must stay possible.
 * `candidate: null` means deleting `original`.
 */
export function negativeStockAfter({ documents, items, candidate, original }) {
  const itemMap = new Map((items || []).map((item) => [item.id, item]));
  const live = (documents || []).filter((document) => document
    && !document.deletedAt && document.status !== 'draft');
  const beforeDocs = live;
  const afterDocs = live.filter((document) => !(original && document.id === original.id)
    && !(!original && candidate && document.id === candidate.id));
  if (candidate && !candidate.deletedAt && candidate.status !== 'draft') afterDocs.push(candidate);
  // Chronological, not just a final balance: moving a purchase to after the
  // sale it covered (or deleting it while a later purchase covers the total)
  // leaves the final quantity healthy while the sale replays uncovered and its
  // cost collapses to zero. Compare the worst negative depth of each item's
  // timeline before and after the change, in replay order.
  const worstDepth = (docs) => {
    const events = new Map();
    for (const document of docs) {
      const effect = STOCK_EFFECT[document.type] || 0;
      if (effect === 0) continue;
      for (const [itemId, qty3] of aggregatedBaseQty3(document, itemMap)) {
        if (!events.has(itemId)) events.set(itemId, []);
        events.get(itemId).push({
          date: String(document.date || ''),
          createdAt: String(document.createdAt || ''),
          id: String(document.id),
          delta: effect * qty3,
        });
      }
    }
    const worst = new Map();
    for (const [itemId, rows] of events) {
      rows.sort((a, b) => (a.date !== b.date ? (a.date < b.date ? -1 : 1)
        : a.createdAt !== b.createdAt ? (a.createdAt < b.createdAt ? -1 : 1)
          : (a.id < b.id ? -1 : 1)));
      let balance = 0;
      let deepest = 0;
      for (const row of rows) {
        balance += row.delta;
        if (balance < deepest) deepest = balance;
      }
      worst.set(itemId, { deepest, final: balance });
    }
    return worst;
  };
  const before = worstDepth(beforeDocs);
  const after = worstDepth(afterDocs);
  const rows = [];
  for (const [itemId, afterState] of after) {
    const item = itemMap.get(itemId);
    if (!item || item.tracksStock === false) continue;
    const beforeState = before.get(itemId) || { deepest: 0, final: 0 };
    if (afterState.deepest < 0 && afterState.deepest < beforeState.deepest) {
      rows.push({
        itemId,
        itemName: itemDisplayName(item),
        unit: item.baseUnit,
        beforeQty3: beforeState.final,
        afterQty3: afterState.deepest,
        finalQty3: afterState.final,
        afterText: formatQty(afterState.deepest, { unit: item.baseUnit }),
      });
    }
  }
  return rows;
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

/**
 * The source-document line a return line links back to. sourceLineIndex may be
 * absent (undefined) or explicitly null — the sync rules allow both — and
 * either means "the line of this item", never "no line": comparing
 * row.index === null matched nothing and the return lost its original cost
 * and expiry bucket.
 */
function findSourceLine(source, line) {
  if (!source) return null;
  return source.lines.find((row) => row.itemId === line.itemId
    && (line.sourceLineIndex === undefined || line.sourceLineIndex === null
      || row.index === line.sourceLineIndex)) || null;
}

/** Cost of one line at the moment it is processed. */
function lineCost(item, state, line, document, baseQty3, context) {
  const effect = STOCK_EFFECT[document.type] || 0;
  if (item.tracksStock === false) {
    return { costMilli: Math.trunc(item.defaultCost || 0) * 1000, provisional: Math.trunc(item.defaultCost || 0) === 0 };
  }
  if (effect > 0 && document.type === 'saleReturn' && document.sourceDocumentId) {
    const sourceLine = findSourceLine(context.documents.get(document.sourceDocumentId), line);
    if (sourceLine && sourceLine.costMilli !== undefined) {
      return { costMilli: sourceLine.costMilli, provisional: sourceLine.provisionalCost === true };
    }
  }
  if (effect < 0 && document.type === 'purchaseReturn' && document.sourceDocumentId) {
    const sourceLine = findSourceLine(context.documents.get(document.sourceDocumentId), line);
    if (sourceLine && sourceLine.costMilli !== undefined) {
      return { costMilli: sourceLine.costMilli, provisional: sourceLine.provisionalCost === true };
    }
  }
  if (effect < 0 && state.qty3 <= 0) {
    // Nothing on hand: the cost comes from the item default and is provisional until a
    // purchase is replayed before this sale.
    return { costMilli: state.costMilli, provisional: true };
  }
  if (effect > 0 && document.type === 'saleReturn' && state.qty3 <= 0 && state.costMilli === 0) {
    return { costMilli: 0, provisional: true };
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
      if (item.tracksStock === false) {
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
        // Receipt valuation depends on the document kind:
        // - a purchase enters at what was paid for the line (after discounts);
        // - a sale return re-enters at COST, never at its sale price: the linked
        //   return takes the original sale line's cost, an unlinked return takes
        //   the item's current weighted-average cost (or its default cost when
        //   nothing is on hand). Valuing an unlinked return at the sale price
        //   inflated both inventory value and profit by the return's margin.
        costPiasters = document.type === 'saleReturn'
          ? costFor(baseQty3, costInfo.costMilli)
          : line.netAfterInvoiceDiscount;
        const receiptMilli = baseQty3 > 0 ? divRoundHalfUp(costPiasters * 1000000, baseQty3) : costInfo.costMilli;
        // A sale return that arrives before any purchase (or before its source
        // sale) with no known cost enters at zero. That must be flagged
        // provisional — like a sale with nothing on hand — never silent: the
        // average is polluted until a purchase dated before the return is
        // replayed ahead of it and revalues it at real cost.
        const provisionalReceipt = document.type === 'saleReturn'
          && (costInfo.provisional === true || costInfo.costMilli === 0);
        if (provisionalReceipt) itemState.provisional = true;
        itemState.qty3 += baseQty3;
        itemState.valuePiasters += costPiasters;
        recomputeCost(itemState);
        if (document.type === 'purchase') {
          addToBucket(expiryState, line.expiry, baseQty3);
        } else if (document.type === 'saleReturn') {
          // Back to the buckets the original sale took from, when the line is linked.
          const sourceLine = document.sourceDocumentId
            ? findSourceLine(context.documents.get(document.sourceDocumentId), line)
            : null;
          if (sourceLine && Array.isArray(sourceLine.expiryAllocation)) {
            // Only the returned quantity goes back, taken from the source
            // allocation rows in order — never the whole original sale.
            expiryAllocation = [];
            let left = baseQty3;
            for (const row of sourceLine.expiryAllocation) {
              if (left <= 0) break;
              const take = Math.min(left, row.qty3);
              if (take <= 0) continue;
              expiryAllocation.push({ expiry: row.expiry, qty3: take });
              addToBucket(expiryState, row.expiry, take);
              left -= take;
            }
            if (left > 0) {
              expiryAllocation.push({ expiry: expiryKey(line.expiry) || null, qty3: left });
              addToBucket(expiryState, line.expiry, left);
            }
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
          provisional: provisionalReceipt,
        };
        movements.push(movement);
        docRecord.lines.push({
          itemId: item.id, index: line.index, baseQty3, costMilli: receiptMilli, costPiasters,
          provisionalCost: provisionalReceipt, expiryAllocation: expiryAllocation || [{ expiry: expiryKey(line.expiry) || null, qty3: baseQty3 }],
        });
        docRecord.totalCost += costPiasters;
        itemState.lastMovementDate = document.date;
        continue;
      }
      if (effect < 0) {
        if (costInfo.provisional === true) itemState.provisional = true;
        costPiasters = costFor(baseQty3, costInfo.costMilli);
        itemState.qty3 -= baseQty3;
        itemState.valuePiasters -= costPiasters;
        recomputeCost(itemState);
        if (document.type === 'purchaseReturn') {
          // Take from the typed expiry bucket first, then FEFO for any rest, so a
          // mistyped expiry cannot leave a negative bucket beside a positive one.
          const key = expiryKey(line.expiry);
          expiryAllocation = [];
          let left = baseQty3;
          if (key) {
            const available = Math.max(0, expiryState.dated.get(key) || 0);
            const take = Math.min(left, available);
            if (take > 0) {
              expiryState.dated.set(key, available - take);
              expiryAllocation.push({ expiry: key, qty3: take });
              left -= take;
            }
          }
          if (left > 0) expiryAllocation.push(...consumeFefo(expiryState, left));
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

/**
 * What the sale line should say about expiry for one item. Undated stock is
 * real stock: an item whose on-hand is entirely undated must never read as
 * «no stock» (the 3.3.11 live defect), and a mixed item names both parts.
 * kind: 'dated' (nearest expiry on hand), 'undated' (stock, none dated),
 * 'none' (nothing on hand).
 */
export function saleExpiryHint(expiryMap, itemId) {
  const state = expiryMap && expiryMap.get ? expiryMap.get(itemId) : null;
  if (!state) return { kind: 'none', nearest: null, undatedQty3: 0, totalQty3: 0 };
  const nearest = nearestExpiry(expiryMap, itemId);
  const undatedQty3 = Math.max(0, state.undated || 0);
  const totalQty3 = expiryTotal(expiryMap, itemId);
  if (nearest) return { kind: 'dated', nearest, undatedQty3, totalQty3 };
  if (undatedQty3 > 0) return { kind: 'undated', nearest: null, undatedQty3, totalQty3 };
  return { kind: 'none', nearest: null, undatedQty3: 0, totalQty3 };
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
      // Display name carries the pack size (100 مل vs 250 مل are different
      // medicines on the shelf); the bare name made them read as one.
      const name = itemDisplayName(item);
      if (row.unallocated) {
        unallocated.push({ itemId: item.id, name, qty3: row.qty3, unit: item.baseUnit });
        continue;
      }
      if (row.undated) {
        undated.push({ itemId: item.id, name, qty3: row.qty3, unit: item.baseUnit });
        continue;
      }
      const expiryTime = new Date(`${row.expiry}T00:00:00Z`).getTime();
      const daysLeft = Math.floor((expiryTime - today) / (24 * 60 * 60 * 1000));
      const bucket = { itemId: item.id, name, expiry: row.expiry, qty3: row.qty3, daysLeft, unit: item.baseUnit };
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
  const ordered = sortDocuments(documents || []).filter((document) => document.type === 'purchase'
    && !document.deletedAt && document.status !== 'draft');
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

/**
 * Sale-return lines that exceed what this customer was ever sold (net of earlier
 * returns): a ghost return invents stock and pollutes average cost. Warn-only in
 * the editor, because opening stock sold before the program existed is real.
 */
export function saleReturnExcess({ documents, items, candidate, original }) {
  if (!candidate || candidate.type !== 'saleReturn') return [];
  const itemMap = new Map((items || []).map((item) => [item.id, item]));
  const requested = aggregatedBaseQty3(candidate, itemMap);
  const netSold = new Map();
  for (const document of documents || []) {
    if (!document || document.deletedAt || document.status === 'draft') continue;
    if (document.partyId !== candidate.partyId) continue;
    if (original && document.id === original.id) continue;
    const sign = document.type === 'sale' ? 1 : document.type === 'saleReturn' ? -1 : 0;
    if (!sign) continue;
    for (const [itemId, qty3] of aggregatedBaseQty3(document, itemMap)) {
      netSold.set(itemId, (netSold.get(itemId) || 0) + sign * qty3);
    }
  }
  const excess = [];
  for (const [itemId, requestedQty3] of requested) {
    const item = itemMap.get(itemId);
    if (!item || item.tracksStock === false) continue;
    const soldQty3 = Math.max(0, netSold.get(itemId) || 0);
    if (requestedQty3 > soldQty3) {
      excess.push({
        itemId,
        itemName: itemDisplayName(item),
        unit: item.baseUnit,
        soldQty3,
        requestedQty3,
        soldText: formatQty(soldQty3, { unit: item.baseUnit }),
        requestedText: formatQty(requestedQty3, { unit: item.baseUnit }),
      });
    }
  }
  return excess;
}
