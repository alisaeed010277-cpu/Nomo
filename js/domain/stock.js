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

import { costFor, divRoundHalfUp, mulDivRoundHalfUp, formatMoney, lineTotal } from './money.js';
import { toBaseQty3, formatQty } from './qty.js';
import { computeDocumentTotals, purchaseCreditApplied } from './ledger.js';
import { itemDisplayName } from '../config/divisions.js';

/**
 * Tracked quantities a saved sale is holding out of stock. Deleting its
 * line — or the whole invoice — puts exactly these back, where they can
 * be sold again (Sara, 2027-01-02: the freed 10 sacks were then sold
 * legitimately, which read as «sold without stock»). Non-tracked items,
 * drafts, already-deleted rows and every non-sale type release nothing
 * this warning is about, so ordinary deletions stay quiet.
 */
export function saleStockReleaseLines(document, items) {
  if (!document || document.type !== 'sale' || document.deletedAt
    || document.status === 'draft') return [];
  const itemById = new Map((items || []).map((item) => [item.id, item]));
  const byItemUnit = new Map();
  for (const line of document.lines || []) {
    const item = itemById.get(line && line.itemId);
    const qty3 = Math.trunc((line && line.qty3) || 0);
    if (!item || item.tracksStock === false || !(qty3 > 0)) continue;
    const unit = line.unit || item.baseUnit;
    const key = `${item.id}\u0000${unit}`;
    const entry = byItemUnit.get(key) || {
      itemId: item.id, itemName: itemDisplayName(item), qty3: 0, unit,
      baseQty3: 0,
    };
    entry.qty3 += qty3;
    entry.baseQty3 += toBaseQty3(item, qty3, unit);
    byItemUnit.set(key, entry);
  }
  return [...byItemUnit.values()].map((entry) => ({
    ...entry, qtyText: formatQty(entry.qty3, { unit: entry.unit }),
  }));
}

/** Net tracked quantity an edit of a saved sale hands back to stock. */
export function saleStockReleaseDiff(original, candidate, items) {
  if (!original || original.type !== 'sale' || original.deletedAt
    || original.status === 'draft') return [];
  const itemById = new Map((items || []).map((item) => [item.id, item]));
  const baseByItem = (document) => {
    const totals = new Map();
    for (const line of (document && document.lines) || []) {
      const item = itemById.get(line && line.itemId);
      const qty3 = Math.trunc((line && line.qty3) || 0);
      if (!item || item.tracksStock === false || !(qty3 > 0)) continue;
      totals.set(item.id, (totals.get(item.id) || 0)
        + toBaseQty3(item, qty3, line.unit || item.baseUnit));
    }
    return totals;
  };
  const before = baseByItem(original);
  const after = baseByItem(candidate);
  return [...before.entries()]
    .map(([itemId, qty3]) => ({ itemId, qty3: qty3 - (after.get(itemId) || 0) }))
    .filter((entry) => entry.qty3 > 0)
    .map((entry) => {
      const item = itemById.get(entry.itemId);
      return {
        ...entry, itemName: itemDisplayName(item), unit: item.baseUnit,
        qtyText: formatQty(entry.qty3, { unit: item.baseUnit }),
      };
    });
}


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
  if (candidate && !candidate.deletedAt && candidate.status !== 'draft') {
    // An edit keeps its original creation instant in replay order, exactly
    // as the store's merged record does. The editor draft carries no
    // createdAt, and judging it as '' sorted a backdated purchase before
    // that day's sale in the pre-check while the store judged it after —
    // so no confirm window appeared and the save hit the hard refusal.
    afterDocs.push(candidate.createdAt || !original
      ? candidate : { ...candidate, createdAt: original.createdAt });
  }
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

const cairoDayFormat = new Intl.DateTimeFormat('en-US', {
  timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit',
});

/** The Cairo calendar day (YYYY-MM-DD) an instant falls on. */
export function cairoDayOf(at) {
  const text = String(at || '');
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text;
  const time = Date.parse(text);
  if (!Number.isFinite(time)) return text.slice(0, 10);
  const parts = {};
  for (const part of cairoDayFormat.formatToParts(new Date(time))) parts[part.type] = part.value;
  return `${parts.year}-${parts.month}-${parts.day}`;
}

/**
 * The item's default cost as it stood on the document's own date. Changing
 * «التكلفة الافتراضية» today must not rewrite last month's profit — and
 * entering a back-dated document today must not price it at today's cost
 * either: the item carries a dated history (store.js appends on every
 * change, seeding the old value at the epoch for legacy items), and replay
 * prices each document at the value in force on its `date`, never at the
 * value in force when it happened to be typed in (createdAt). A document
 * with no date falls back to its createdAt. No history = the current value,
 * as before, for books that never changed it.
 *
 * Day boundaries are CAIRO days, never UTC: history stamps are UTC instants
 * while a document date is the local calendar day, so a cost raised at
 * 00:30 Cairo on Dec 10 (22:30Z on Dec 9) is Dec 10's cost — slicing the
 * UTC date leaked it into documents dated Dec 9.
 *
 * A document dated before the first history entry (before the item was
 * created, or before its first recorded cost) takes the oldest known cost.
 * When that oldest entry is zero — the item was created with the cost left
 * unset and only priced later — zero is "unset", not a cost: the document
 * takes the first positive cost ever recorded instead of a silent zero.
 * A document dated after a zero entry but before any positive one keeps
 * zero, and the replay flags that cost provisional, never silent.
 */
export function defaultCostAt(item, document) {
  const history = (Array.isArray(item && item.defaultCostHistory) ? item.defaultCostHistory : [])
    .filter((entry) => entry && entry.at)
    .slice()
    .sort((a, b) => (String(a.at) < String(b.at) ? -1 : String(a.at) > String(b.at) ? 1 : 0));
  if (!history.length) return Math.trunc((item && item.defaultCost) || 0);
  const date = String((document && document.date) || '').slice(0, 10);
  let value = null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    // The document date is a whole Cairo day: a change made on that day is
    // the cost in force for documents dated that day.
    for (const entry of history) {
      if (cairoDayOf(entry.at) <= date) value = Math.trunc(entry.value || 0);
    }
  } else {
    const at = String((document && document.createdAt) || '9999');
    const atTime = Date.parse(at);
    for (const entry of history) {
      const entryTime = Date.parse(String(entry.at));
      const inForce = Number.isFinite(atTime) && Number.isFinite(entryTime)
        ? entryTime <= atTime
        : String(entry.at) <= at;
      if (inForce) value = Math.trunc(entry.value || 0);
    }
  }
  if (value !== null) return value;
  const oldestKnown = history.find((entry) => Math.trunc(entry.value || 0) > 0);
  return Math.trunc((oldestKnown || history[0]).value || 0);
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
    // False until a receipt/sale actually establishes a cost: before that, a
    // tracked item with nothing on hand prices at the DATED default cost of
    // the document being replayed, never today's default.
    costKnown: false,
    // Discount-notice shares taken to COGS for goods already gone, by replay
    // order: if those goods come back as a sale return, the share reverses
    // instead of leaving interim profit and inflated stock behind.
    creditCogsEntries: [],
    // Discount-notice amount applied against the CURRENT shelf generation;
    // reset the moment the shelf empties (see recomputeCost, H7).
    creditApplied: 0,
  };
}

function recomputeCost(state) {
  // The book value is never wiped or clamped here (C4): a short position
  // carries its negative value, a residual at zero quantity stays on the
  // books, and the unit cost is simply value ÷ quantity whenever there
  // is a quantity to divide by. At exactly zero the last known cost
  // stands (callers set it from the movement that emptied the shelf).
  if (state.qty3 !== 0) {
    state.costMilli = mulDivRoundHalfUp(state.valuePiasters, 1000000, state.qty3);
  }
  // Once nothing is on hand, a discount notice applied against the old
  // shelf no longer describes the next one: a later linked purchase
  // return must price from its source again, not from a stale marker.
  if (state.qty3 <= 0) state.creditApplied = 0;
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
    const cost = defaultCostAt(item, document);
    return { costMilli: cost * 1000, provisional: cost === 0 };
  }
  if (effect > 0 && document.type === 'saleReturn' && document.sourceDocumentId) {
    const sourceLine = findSourceLine(context.documents.get(document.sourceDocumentId), line);
    if (sourceLine && sourceLine.costMilli !== undefined) {
      return { costMilli: sourceLine.costMilli, provisional: sourceLine.provisionalCost === true };
    }
  }
  if (effect < 0 && document.type === 'purchaseReturn' && document.sourceDocumentId) {
    // A linked return after a discount notice (legacy data the new save
    // guard now refuses) leaves at the current average, which the notice
    // already lowered — at the original purchase cost the discount would
    // be counted twice and inventory value would go negative.
    if (state.creditApplied > 0 && state.qty3 > 0) {
      return { costMilli: state.costMilli, provisional: state.provisional };
    }
    const sourceRecord = context.documents.get(document.sourceDocumentId);
    const sourceLine = findSourceLine(sourceRecord, line);
    if (sourceLine && sourceLine.costMilli !== undefined) {
      return {
        costMilli: sourceLine.costMilli,
        provisional: sourceLine.provisionalCost === true,
        // Priced from its own purchase batch: the caller may let it leave
        // at that batch cost instead of the shelf average (see replay).
        sourceCost: true,
        sourceOrder: sourceRecord ? sourceRecord.order : 0,
        sourceLineIndex: sourceLine.index,
        sourceBaseQty3: sourceLine.baseQty3,
        sourceShortfallVariance: sourceLine.shortfallVariance || 0,
      };
    }
  }
  if (effect < 0 && state.qty3 <= 0) {
    // Nothing on hand. With no cost ever established, the cost is the item's
    // default AS OF this document (dated history), provisional until a
    // purchase is replayed before this sale; once a real average existed,
    // the last known average stands.
    if (!state.costKnown) {
      const dated = defaultCostAt(item, document);
      return { costMilli: dated * 1000, provisional: true };
    }
    return { costMilli: state.costMilli, provisional: true };
  }
  if (effect > 0 && document.type === 'saleReturn' && state.qty3 <= 0 && !state.costKnown) {
    // An unlinked sale return with nothing on hand and no cost ever
    // established re-enters at the dated default cost of its own moment —
    // changing the default later must not revalue it.
    const dated = defaultCostAt(item, document);
    return { costMilli: dated * 1000, provisional: dated === 0 };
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
  // A receipt first covers any unallocated shortfall (a legacy sale with
  // nothing on hand): the goods that arrive are the goods already gone,
  // so only the excess is stock in an expiry bucket. Without this a
  // linked return of a no-stock sale read «undated +5» beside
  // «unallocated −5» at zero quantity — ghost stock in the expiry report.
  if (qty3 > 0 && expiryState.unallocated < 0) {
    const offset = Math.min(qty3, -expiryState.unallocated);
    expiryState.unallocated += offset;
    qty3 -= offset;
    if (qty3 <= 0) return;
  }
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

/* ------------------------------------------------- supplier discount notices */

/**
 * The eligible-purchases pool behind an إشعار خصم (purchaseCredit), per item.
 * `netPurchasedQty3` is every supplier's purchases minus purchase returns, in
 * base units: the actual goods the discount is spread over. `bySupplier`
 * tracks, for one supplier, that same net quantity and net amount plus the
 * credit already applied, so a notice can never draw on goods that were not
 * bought from that supplier before it, were returned to him, or were already
 * discounted by an earlier notice. Chronology is the replay order
 * (date, createdAt, id): a purchase dated after the notice is not eligible,
 * however large it is.
 */
function newCreditPool() {
  return { netPurchasedQty3: 0, bySupplier: new Map() };
}

function supplierCreditEntry(pool, partyId) {
  if (!pool.bySupplier.has(partyId)) pool.bySupplier.set(partyId, { qty3: 0, amount: 0, credited: 0, notices: [] });
  return pool.bySupplier.get(partyId);
}

function eligibleCredit(entry) {
  return {
    qty3: Math.max(0, entry.qty3),
    amount: Math.max(0, entry.amount - entry.credited),
  };
}

function notePurchaseForCredit(pool, partyId, baseQty3, amount, sign) {
  pool.netPurchasedQty3 += sign * baseQty3;
  const entry = supplierCreditEntry(pool, partyId);
  entry.qty3 += sign * baseQty3;
  entry.amount += sign * Math.trunc(amount || 0);
}

/**
 * Purchase-credit lines that exceed the eligible purchases from their
 * supplier at their point in the chronology — by date (no eligible purchase
 * before the notice), by written quantity, or by amount (cumulative notices
 * included). The candidate is simulated in place of `original`; a later
 * notice is reported only when this candidate is what pushes it over, never
 * for a pre-existing excess the candidate did not cause. The store refuses
 * the save on any row returned here, so the excess is a clear Arabic refusal
 * at entry time instead of a silent cap in the figures. Replay still caps a
 * legacy excess document at the eligible amount (see replayStock), so old
 * data cannot invent negative COGS either.
 */
export function purchaseCreditExcess({ documents, items, candidate, original }) {
  const CREDIT_BASIS_TYPES = ['purchase', 'purchaseReturn', 'purchaseCredit'];
  const basisDoc = (doc) => doc && CREDIT_BASIS_TYPES.includes(doc.type) && !doc.deletedAt;
  // Any change to the basis revalidates the notice, not only saving the
  // notice itself: a full purchase return after the notice, a price edit, a
  // deleted purchase or a moved date must not strand an إشعار خصم that was
  // eligible when issued — that is a double benefit (refund plus discount)
  // and profit from nothing. `candidate: null` is a deletion of `original`.
  if (!basisDoc(candidate) && !basisDoc(original)) return [];
  const itemMap = new Map((items || []).map((item) => [item.id, item]));
  const affected = new Set();
  for (const doc of [candidate, original]) {
    if (!basisDoc(doc)) continue;
    for (const line of doc.lines || []) {
      if (line && itemMap.has(line.itemId)) affected.add(`${doc.partyId}\u0000${line.itemId}`);
    }
  }
  if (affected.size === 0) return [];
  const live = (documents || []).filter((document) => document
    && !document.deletedAt && document.status !== 'draft');
  const simulate = (docs) => {
    const pools = new Map();
    const excess = [];
    for (const document of sortDocuments(docs)) {
      if (!CREDIT_BASIS_TYPES.includes(document.type)) continue;
      for (const line of computeDocumentTotals(document).lines) {
        const key = `${document.partyId}\u0000${line.itemId}`;
        if (!affected.has(key)) continue;
        const item = itemMap.get(line.itemId);
        if (!item || !Number.isInteger(line.qty3)) continue;
        const baseQty3 = toBaseQty3(item, line.qty3, line.unit);
        if (!pools.has(key)) pools.set(key, newCreditPool());
        const pool = pools.get(key);
        if (document.type === 'purchase') {
          notePurchaseForCredit(pool, document.partyId, baseQty3, line.netAfterInvoiceDiscount, 1);
        } else if (document.type === 'purchaseReturn') {
          notePurchaseForCredit(pool, document.partyId, baseQty3, line.netAfterInvoiceDiscount, -1);
        } else {
          const entry = supplierCreditEntry(pool, document.partyId);
          const eligible = eligibleCredit(entry);
          const requestedAmount = Math.max(0, line.netAfterInvoiceDiscount || 0);
          if (baseQty3 > eligible.qty3 || requestedAmount > eligible.amount) {
            excess.push({
              documentId: document.id,
              index: line.index,
              itemId: item.id,
              itemName: itemDisplayName(item),
              unit: item.baseUnit,
              requestedQty3: baseQty3,
              eligibleQty3: eligible.qty3,
              requestedAmount,
              eligibleAmount: eligible.amount,
              requestedQtyText: formatQty(baseQty3, { unit: item.baseUnit }),
              eligibleQtyText: formatQty(eligible.qty3, { unit: item.baseUnit }),
              requestedAmountText: formatMoney(requestedAmount),
              eligibleAmountText: formatMoney(eligible.amount),
            });
          }
          entry.credited += Math.min(requestedAmount, eligible.amount);
          entry.notices.push({
            documentId: document.id, index: line.index, item,
            requestedQty3: baseQty3, requestedAmount,
          });
        }
      }
    }
    // Final-basis check: a purchase return AFTER the notice does not change
    // what was eligible at the notice's moment, but it removes the goods the
    // discount was given on. Total credited may never exceed the final net
    // purchased amount from that supplier, or refund + discount double-count.
    for (const pool of pools.values()) {
      for (const entry of pool.bySupplier.values()) {
        const finalNet = Math.max(0, entry.amount);
        if (entry.credited <= finalNet) continue;
        let cumulative = 0;
        for (const notice of entry.notices) {
          cumulative += notice.requestedAmount;
          if (cumulative <= finalNet) continue;
          if (excess.some((row) => row.documentId === notice.documentId && row.index === notice.index)) continue;
          excess.push({
            documentId: notice.documentId,
            index: notice.index,
            itemId: notice.item.id,
            itemName: itemDisplayName(notice.item),
            unit: notice.item.baseUnit,
            requestedQty3: notice.requestedQty3,
            eligibleQty3: Math.max(0, entry.qty3),
            requestedAmount: notice.requestedAmount,
            eligibleAmount: finalNet,
            requestedQtyText: formatQty(notice.requestedQty3, { unit: notice.item.baseUnit }),
            eligibleQtyText: formatQty(Math.max(0, entry.qty3), { unit: notice.item.baseUnit }),
            requestedAmountText: formatMoney(notice.requestedAmount),
            eligibleAmountText: formatMoney(finalNet),
          });
        }
      }
    }
    return excess;
  };
  // A new document lands at the end of its own day, exactly as the stock rule
  // places a candidate; an edit keeps its original timestamp, so moving its
  // date before the purchase it discounts is refused on the date alone.
  const candidateDoc = basisDoc(candidate) ? {
    ...candidate,
    id: candidate.id || (original && original.id) || '~purchase-credit-candidate',
    createdAt: candidate.createdAt || (original && original.createdAt) || '9999',
  } : null;
  const baseline = new Map(simulate(live).map((row) => [`${row.documentId}:${row.index}`, row]));
  const withCandidate = [
    ...live.filter((document) => !(candidateDoc && document.id === candidateDoc.id)
      && !(original && document.id === original.id)),
    ...(candidateDoc ? [candidateDoc] : []),
  ];
  return simulate(withCandidate)
    .filter((row) => {
      if (candidateDoc && row.documentId === candidateDoc.id) return true;
      const before = baseline.get(`${row.documentId}:${row.index}`);
      if (!before) return true;
      // A pre-existing legacy excess is not this change's fault, but making
      // it deeper (eligible shrinking under the same notice) is refused.
      return row.eligibleAmount < before.eligibleAmount
        || row.eligibleQty3 < before.eligibleQty3;
    })
    .map((row) => ({
      ...row,
      isCandidate: Boolean(candidateDoc && row.documentId === candidateDoc.id
        && candidateDoc.type === 'purchaseCredit'),
      index: candidateDoc && row.documentId === candidateDoc.id ? row.index : null,
    }));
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
  const creditPools = new Map();
  // Cumulative quantity already returned against each source sale line's
  // expiry allocation, keyed (sourceDocumentId, itemId, sourceLineIndex,
  // expiry): a second partial return must consume only the capacity the
  // first one left, never re-read the allocation from the start and push
  // the earliest expiry past what was bought from it.
  const returnedBySourceLineExpiry = new Map();
  // Linked purchase returns at batch cost (round 66): a return whose
  // source batch is still identifiable on the shelf leaves at that
  // batch's cost, not capped at the weighted-average share — returning
  // the new 10 @1,000 beside the old 10 @800 otherwise booked 1,000 of
  // phantom profit and inflated the old stock to 9,000. Identification
  // is only exact while nothing has averaged the shelf since the source
  // purchase: any movement other than a purchase or another linked
  // purchase return (a sale, a compensation, an unlinked return, a sale
  // return, a discount notice) disturbs it, and the proportional-share
  // cap stands from then on (the H7 readings). Cumulative linked
  // returns per source line are tracked so a return beyond the source
  // quantity never claims batch cost for goods that were never in it.
  const disturbedAtOrderByItem = new Map();
  const linkedReturnedQtyBySourceLine = new Map();
  const ordered = sortDocuments((documents || []).filter((document) => document
    && !document.deletedAt && document.status !== 'draft'));
  const context = { documents: new Map(), itemMap };
  // The applied amount of every discount notice, final-net capped by the
  // ledger — the same figure the supplier balance counts. Capping here by
  // the eligible amount at the notice's moment alone let a legacy notice
  // stranded by a later purchase return lower stock and COGS by its full
  // written amount while the supplier balance only gave the trimmed share:
  // stock + customer − supplier drifted from profit by exactly the excess.
  const creditAppliedFinal = purchaseCreditApplied({ documents: ordered, items });

  function expiryStateFor(itemId) {
    if (!expiry.has(itemId)) expiry.set(itemId, newExpiryState());
    return expiry.get(itemId);
  }

  function creditPoolFor(itemId) {
    if (!creditPools.has(itemId)) creditPools.set(itemId, newCreditPool());
    return creditPools.get(itemId);
  }

  let replayOrder = 0;
  for (const document of ordered) {
    replayOrder += 1;
    const totals = computeDocumentTotals(document);
    const effect = STOCK_EFFECT[document.type] || 0;
    const docRecord = {
      id: document.id, type: document.type, lines: [], totalCost: 0, order: replayOrder,
      // Shortfall variance booked to COGS by this document (C4): a receipt
      // covering a negative shelf at a different price than the shortfall
      // was carried at. Profit/item-profitability add it to COGS in this
      // document's period; totalCost stays the receipt's own cost.
      cogsAdjustment: 0,
    };
    context.documents.set(document.id, docRecord);
    for (const line of totals.lines) {
      const item = itemMap.get(line.itemId);
      if (!item) continue;
      const baseQty3 = toBaseQty3(item, line.qty3, line.unit);
      const itemState = state.get(item.id) || initialState(item);
      state.set(item.id, itemState);
      // The discount-notice pool is fed by purchases and purchase returns
      // whether or not the item tracks stock: its net purchased quantity is
      // the goods a notice spreads over. The applied AMOUNT comes from the
      // ledger's final-net cap (creditAppliedFinal above): a legacy notice
      // beyond its eligible purchases, dated before them, or stranded by a
      // later purchase return applies only up to that cap here exactly as
      // on the supplier balance, and new saves beyond eligibility are
      // refused outright by purchaseCreditExcess.
      const creditPool = creditPoolFor(item.id);
      let credit = null;
      if (document.type === 'purchase') {
        notePurchaseForCredit(creditPool, document.partyId, baseQty3, line.netAfterInvoiceDiscount, 1);
      } else if (document.type === 'purchaseReturn') {
        notePurchaseForCredit(creditPool, document.partyId, baseQty3, line.netAfterInvoiceDiscount, -1);
      } else if (document.type === 'purchaseCredit') {
        const requested = Math.max(0, line.netAfterInvoiceDiscount || 0);
        const appliedEntry = creditAppliedFinal.get(document.id);
        const applied = appliedEntry ? (appliedEntry.lines.get(line.index) || 0) : 0;
        credit = { requested, applied };
      }
      if (item.tracksStock === false) {
        if (credit) {
          // No stock is held, so the whole applied discount lowers COGS.
          // The old shape charged qty × defaultCost as a positive cost here,
          // which flipped a supplier discount into a profit loss.
          docRecord.lines.push({
            itemId: item.id, index: line.index, baseQty3, costMilli: 0,
            costPiasters: -credit.applied, provisionalCost: false, noStock: true,
            creditAmount: credit.requested, creditApplied: credit.applied,
            inventoryReduction: 0, cogsReduction: credit.applied,
          });
          docRecord.totalCost -= credit.applied;
          continue;
        }
        // A linked sale return reverses the cost its own sale booked — the
        // dated default of the SALE's date — never the default in force on
        // the return's date: a default-cost rise between sale and return
        // must not invent profit on goods coming back. Unlinked documents
        // price at their own date's default.
        const sourceLine = document.type === 'saleReturn' && document.sourceDocumentId
          ? findSourceLine(context.documents.get(document.sourceDocumentId), line)
          : null;
        if (document.type === 'purchaseReturn') {
          // No stock was ever held, so the return leaves at exactly the
          // refund: gain zero (H1). Pricing it at qty × defaultCost (0
          // when unset) booked the whole refund as phantom profit.
          const refund = Math.trunc(line.netAfterInvoiceDiscount || 0);
          const costMilli = baseQty3 > 0 ? mulDivRoundHalfUp(refund, 1000000, baseQty3) : 0;
          docRecord.lines.push({
            itemId: item.id, index: line.index, baseQty3, costMilli,
            costPiasters: refund, provisionalCost: false, noStock: true,
          });
          docRecord.totalCost += refund;
          continue;
        }
        const costMilli = sourceLine && sourceLine.costMilli !== undefined
          ? sourceLine.costMilli
          : defaultCostAt(item, document) * 1000;
        const costPiasters = costFor(baseQty3, costMilli);
        docRecord.lines.push({ itemId: item.id, index: line.index, baseQty3, costMilli, costPiasters, provisionalCost: costMilli === 0, noStock: true });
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
        if (document.type === 'saleReturn' && document.sourceDocumentId
          && itemState.creditCogsEntries.length) {
          // Reverse the discount-notice share that was taken to COGS for
          // these goods when they were gone. Buy 10 @ 100, sell 5, notice
          // 100 (50 to stock, 50 to COGS), return the 5: the return
          // re-enters at 450, not 500 — stock is 10 @ 90 = 900 and the
          // interim 50 of profit disappears with the sale. Only entries
          // created AFTER the source sale belong to its goods; a return of
          // a sale made after the notice already carries the lowered cost.
          // An UNLINKED return never touches the entries: it re-enters at
          // the current average, which is already post-notice, so consuming
          // an entry there would steal the reversal from the linked return
          // of the actual discounted sale when it comes later.
          const source = context.documents.get(document.sourceDocumentId);
          if (source) {
            // Each notice entry is its own share over the same gone goods,
            // so a partial return reverses the same fraction of EVERY
            // eligible entry — never a shared quantity budget spent on the
            // first entry alone. Two notices of 100 after selling 5 of 10
            // leave two entries of 50 over 5 gone; returning 2 reverses
            // 20 + 20 = 40 and re-enters at 160 (2 @ 80), not 180.
            let reversal = 0;
            for (const entry of itemState.creditCogsEntries) {
              if (entry.qty3 <= 0 || entry.amount <= 0) continue;
              if (entry.order <= source.order) continue;
              const takeQty3 = Math.min(baseQty3, entry.qty3);
              const takeAmount = takeQty3 >= entry.qty3
                ? entry.amount
                : mulDivRoundHalfUp(entry.amount, takeQty3, entry.qty3);
              entry.qty3 -= takeQty3;
              entry.amount -= takeAmount;
              reversal += takeAmount;
            }
            itemState.creditCogsEntries = itemState.creditCogsEntries
              .filter((entry) => entry.qty3 > 0 && entry.amount > 0);
            if (reversal > 0) costPiasters = Math.max(0, costPiasters - reversal);
          }
        }
        const receiptMilli = baseQty3 > 0 ? mulDivRoundHalfUp(costPiasters, 1000000, baseQty3) : costInfo.costMilli;
        // A sale return that arrives before any purchase (or before its source
        // sale) with no known cost enters at zero. That must be flagged
        // provisional — like a sale with nothing on hand — never silent: the
        // average is polluted until a purchase dated before the return is
        // replayed ahead of it and revalues it at real cost.
        const provisionalReceipt = document.type === 'saleReturn'
          && (costInfo.provisional === true || costInfo.costMilli === 0);
        if (provisionalReceipt) itemState.provisional = true;
        // Shortfall settlement (C4): goods arriving against a negative
        // shelf were already sold at the shortfall's carrying cost. The
        // covered part of this receipt therefore does not enter stock
        // value at its receipt price — the difference between what it
        // actually cost and what the sale already charged is a COGS
        // adjustment in THIS document's period, never wiped by clamping
        // the value to zero. Sell 10 carried @100, buy 10 @150: variance
        // +500 to COGS, stock 0 @150. Buy 11 @80 instead: variance -200,
        // one sack remains worth 80. A partial cover leaves the rest of
        // the shortfall at its carrying cost for the next receipt.
        let shortfallVariance = 0;
        if (itemState.qty3 < 0 && baseQty3 > 0) {
          const coveredQty3 = Math.min(baseQty3, -itemState.qty3);
          const coveredReceipt = coveredQty3 >= baseQty3
            ? costPiasters
            : mulDivRoundHalfUp(costPiasters, coveredQty3, baseQty3);
          const coveredCarrying = coveredQty3 >= -itemState.qty3
            ? -itemState.valuePiasters
            : mulDivRoundHalfUp(-itemState.valuePiasters, coveredQty3, -itemState.qty3);
          shortfallVariance = coveredReceipt - coveredCarrying;
        }
        itemState.qty3 += baseQty3;
        itemState.valuePiasters += costPiasters - shortfallVariance;
        if (costPiasters > 0 || document.type === 'purchase') itemState.costKnown = true;
        // Emptied exactly by this receipt: the last known cost is the
        // receipt's actual price, not the old shortfall carrying cost.
        // Still short after a sale return with no carrying value: the
        // return's own (dated/source) cost stands, never today's default.
        if (itemState.qty3 === 0 && baseQty3 > 0) itemState.costMilli = receiptMilli;
        else if (document.type === 'saleReturn' && itemState.qty3 < 0 && itemState.valuePiasters === 0) {
          itemState.costMilli = receiptMilli;
        }
        recomputeCost(itemState);
        if (itemState.qty3 === 0 && baseQty3 > 0) itemState.costMilli = receiptMilli;
        else if (document.type === 'saleReturn' && itemState.qty3 < 0 && itemState.valuePiasters === 0) {
          itemState.costMilli = receiptMilli;
        }
        if (document.type === 'purchase') {
          addToBucket(expiryState, line.expiry, baseQty3);
        } else if (document.type === 'saleReturn') {
          // Back to the buckets the original sale took from, when the line is linked.
          const sourceLine = document.sourceDocumentId
            ? findSourceLine(context.documents.get(document.sourceDocumentId), line)
            : null;
          if (sourceLine && Array.isArray(sourceLine.expiryAllocation)) {
            // Only the returned quantity goes back, taken from the source
            // allocation rows in order — never the whole original sale —
            // and only the capacity earlier partial returns against this
            // same source line have not already used.
            expiryAllocation = [];
            let left = baseQty3;
            for (const [rowOrdinal, row] of sourceLine.expiryAllocation.entries()) {
              if (left <= 0) break;
              // The row ordinal rides along: one allocation can carry two
              // undated rows (undated stock, then unallocated shortfall)
              // whose capacities must not be merged.
              const key = [document.sourceDocumentId, item.id, sourceLine.index,
                row.expiry || '', rowOrdinal].join('\u0000');
              const alreadyReturned = returnedBySourceLineExpiry.get(key) || 0;
              const capacity = Math.max(0, row.qty3 - alreadyReturned);
              const take = Math.min(left, capacity);
              if (take <= 0) continue;
              returnedBySourceLineExpiry.set(key, alreadyReturned + take);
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
          // Stock-value delta: the covered part settled the shortfall and
          // its variance went to COGS, so value rose by cost - variance.
          valuePiasters: costPiasters - shortfallVariance,
          shortfallVariance,
          qtyAfter3: itemState.qty3,
          costMilliAfter: itemState.costMilli,
          expiry: expiryKey(line.expiry),
          provisional: provisionalReceipt,
        };
        movements.push(movement);
        docRecord.lines.push({
          itemId: item.id, index: line.index, baseQty3, costMilli: receiptMilli, costPiasters,
          shortfallVariance,
          provisionalCost: provisionalReceipt, expiryAllocation: expiryAllocation || [{ expiry: expiryKey(line.expiry) || null, qty3: baseQty3 }],
        });
        docRecord.totalCost += costPiasters;
        docRecord.cogsAdjustment += shortfallVariance;
        itemState.lastMovementDate = document.date;
        // A plain purchase adds its own batch and disturbs nothing; a
        // sale return re-entering, or a receipt settling a shortfall at
        // a variance, means shelf value is no longer the sum of batches.
        if (document.type !== 'purchase' || shortfallVariance !== 0) {
          disturbedAtOrderByItem.set(item.id, replayOrder);
        }
        continue;
      }
      if (effect < 0) {
        if (costInfo.provisional === true) itemState.provisional = true;
        costPiasters = costFor(baseQty3, costInfo.costMilli);
        // Batch-cost identification (round 66): the linked return's own
        // batch is still on the shelf untouched — no averaging movement
        // since its purchase, cumulative returns within the source
        // quantity, and the source receipt itself settled no shortfall.
        // Then shelf value is still the sum of its batches, so the return
        // leaves at its batch cost (capped only at the whole shelf value,
        // never driving the remainder negative) and what stays is worth
        // exactly the other batches: 10@800 + 10@1,000 returning the new
        // 10 leaves 8,000 and books no gain at a 1,000 refund.
        let batchCostApplied = false;
        if (document.type === 'purchaseReturn' && costInfo.sourceCost
          && itemState.qty3 > 0 && baseQty3 > 0 && baseQty3 <= itemState.qty3
          && !costInfo.sourceShortfallVariance
          && (disturbedAtOrderByItem.get(item.id) || 0) <= (costInfo.sourceOrder || 0)) {
          const sourceKey = [document.sourceDocumentId, item.id, costInfo.sourceLineIndex].join('\u0000');
          const alreadyReturned = linkedReturnedQtyBySourceLine.get(sourceKey) || 0;
          if (alreadyReturned + baseQty3 <= (costInfo.sourceBaseQty3 || 0)) {
            batchCostApplied = true;
            costPiasters = Math.min(costPiasters, Math.max(0, itemState.valuePiasters));
            if (baseQty3 === itemState.qty3) costPiasters = itemState.valuePiasters;
            costInfo.costMilli = mulDivRoundHalfUp(costPiasters, 1000000, baseQty3);
          }
        }
        if (document.type === 'purchaseReturn' && costInfo.sourceCost) {
          const sourceKey = [document.sourceDocumentId, item.id, costInfo.sourceLineIndex].join('\u0000');
          linkedReturnedQtyBySourceLine.set(sourceKey,
            (linkedReturnedQtyBySourceLine.get(sourceKey) || 0) + baseQty3);
        }
        if (!batchCostApplied && itemState.qty3 > 0 && baseQty3 > 0 && baseQty3 <= itemState.qty3) {
          // Goods leaving a weighted-average shelf never carry out more
          // than their proportional share of the shelf's value, and the
          // last units carry the whole remaining value. A linked purchase
          // return priced at its source cost above the average otherwise
          // zeroed the value of the units still on hand (5@100 + 5@20,
          // return 6 linked @100 left 4 sacks worth 0 — H7) or drove it
          // negative. The gain/loss on the return absorbs the difference.
          // baseQty3 > 0 guard: a line converting to zero base units
          // (0.020 kilo of a 50kg sack) must never divide by it (C1).
          const proportionalShare = baseQty3 === itemState.qty3
            ? itemState.valuePiasters
            : mulDivRoundHalfUp(itemState.valuePiasters, baseQty3, itemState.qty3);
          costPiasters = Math.min(costPiasters, proportionalShare);
          if (baseQty3 === itemState.qty3) costPiasters = itemState.valuePiasters;
          costInfo.costMilli = mulDivRoundHalfUp(costPiasters, 1000000, baseQty3);
        }
        if (costInfo.costMilli > 0 && !costInfo.provisional) itemState.costKnown = true;
        itemState.qty3 -= baseQty3;
        itemState.valuePiasters -= costPiasters;
        // No cost ever established: this issue was priced at the dated
        // default of its own document date, so the short position carries
        // that cost — the initial state's today-default must not leak in
        // through recomputeCost's qty<=0 valuation.
        if (!itemState.costKnown) itemState.costMilli = costInfo.costMilli;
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
        // Anything leaving at the average (or a linked return that fell
        // back to it) averages the shelf: later linked returns can no
        // longer claim an untouched batch.
        if (!batchCostApplied) disturbedAtOrderByItem.set(item.id, replayOrder);
        continue;
      }
      // purchaseCredit: no quantity movement. The applied discount is spread
      // over the ACTUAL goods — on-hand quantity against net purchased
      // quantity (purchases minus purchase returns, all suppliers, at this
      // point in the chronology) — never over the quantity typed on the
      // notice line: writing qty 1 or qty 100 for the same 100.00 discount
      // on 10 bought / 5 sold used to send it all to inventory or 95% to
      // COGS instead of half and half. The on-hand share lowers stock
      // value; the share for goods already gone lowers COGS.
      const applied = credit ? credit.applied : 0;
      itemState.creditApplied = (itemState.creditApplied || 0) + applied;
      const netPurchasedQty3 = creditPool.netPurchasedQty3;
      const onHandQty3 = Math.min(Math.max(0, itemState.qty3), Math.max(0, netPurchasedQty3));
      const inventoryShare = netPurchasedQty3 > 0
        ? mulDivRoundHalfUp(applied, onHandQty3, netPurchasedQty3)
        : 0;
      const stockValueBefore = itemState.valuePiasters;
      const inventoryReduction = Math.min(Math.max(0, stockValueBefore), inventoryShare);
      itemState.valuePiasters -= inventoryReduction;
      recomputeCost(itemState);
      const cogsReduction = applied - inventoryReduction;
      if (cogsReduction > 0) {
        // The gone-goods share, remembered by quantity and replay order so a
        // later sale return of those goods reverses exactly this share.
        const goneQty3 = Math.max(0, netPurchasedQty3 - onHandQty3);
        itemState.creditCogsEntries.push({
          order: replayOrder,
          qty3: goneQty3 > 0 ? goneQty3 : baseQty3,
          amount: cogsReduction,
        });
      }
      docRecord.lines.push({
        itemId: item.id, index: line.index, baseQty3, costMilli: itemState.costMilli,
        costPiasters: -cogsReduction, provisionalCost: false,
        creditAmount: credit ? credit.requested : 0, creditApplied: applied,
        inventoryReduction, cogsReduction,
        // Split basis at the notice moment, so a historical profit reading
        // (period ending before a stranding return) can re-split the
        // applied-as-of-then amount exactly — see purchaseCreditCogsShare.
        creditOnHandQty3: onHandQty3,
        creditNetPurchasedQty3: netPurchasedQty3,
        creditStockValueBefore: stockValueBefore,
      });
      docRecord.totalCost -= cogsReduction;
      // The notice lowered shelf value below the sum of its batches.
      disturbedAtOrderByItem.set(item.id, replayOrder);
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
/** One no-cost definition everywhere (dashboard/report/integrity). */
export function itemWithoutCost(item, state) {
  return Boolean(item && item.active !== false && item.tracksStock !== false && !Math.trunc(item.defaultCost || 0)
    && !(state && state.costMilli > 0));
}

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
