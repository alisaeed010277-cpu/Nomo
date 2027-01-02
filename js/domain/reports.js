// Report builders. Each returns { id, columns, rows, totals } so one generic
// table renderer can draw it, print it and export it as CSV.

import { DIVISION_IDS, DOCUMENT_TYPE_ROLE, divisionSuffix, itemDisplayName, divisionCountsStockValue } from '../config/divisions.js';
import { computeDocumentTotals, computeAging, buildStatement, computePartyBalances, compareChronological, purchaseCreditApplied, purchaseCreditCogsShare, purchaseCreditPeriodDelta, localToday, isLiveDocument, isLiveRecord, openingCountsAt, cairoDayOf } from './ledger.js';
import { inRange, computeProfit, incomeStatement, netSalesByMonth } from './profit.js';
import { divRoundHalfUp, mulDivRoundHalfUp } from './money.js';
import { costPerBaseUnit, expiryReport as buildExpiryReport, replayStock, STOCK_EFFECT, sortDocuments, itemWithoutCost } from './stock.js';
import { toBaseQty3, fromBaseQty3, unitFactor } from './qty.js';
import { todayFigures } from './treasury.js';
import { chequeAlerts, isChequePayment, chequeStatusLabelKey } from './cheques.js';
import { auditActionLabel, auditEntityLabel, auditSummaryLabel } from '../audit.js';

function money(value) {
  return Math.trunc(value || 0);
}

function emptyTotals(columns) {
  const totals = {};
  for (const column of columns) if (column.total) totals[column.key] = 0;
  return totals;
}

function sumInto(totals, row) {
  for (const key of Object.keys(totals)) totals[key] += Math.trunc(row[key] || 0);
  return totals;
}

/**
 * A quantity total across mixed units (كتكوت + شيكارة + عبوة in المجمّع) is a
 * meaningless number: null it so the screen prints «—» instead. Only rows that
 * actually carry quantity decide; a zero row of another unit changes nothing.
 */
function nullMixedUnitQtyTotal(rows, totals) {
  if (!('qty3' in totals)) return totals;
  const units = new Set(rows.filter((row) => row.qty3).map((row) => row.unit || ''));
  if (units.size > 1) totals.qty3 = null;
  return totals;
}

const DAY_MS = 24 * 60 * 60 * 1000;

// A record's OWN division decides which division report it belongs to —
// never the party's current division. A legacy party that was moved (or
// imported under another division) keeps its documents, vouchers and
// opening balances in the division they were booked in; filtering party
// reports by party.division made those movements vanish from their own
// division and land whole in the new one. Legacy vouchers/openings with
// no division of their own fall back to the party's.
function recordDivision(record, party) {
  return (record && record.division) || (party && party.division) || null;
}
// Records grouped by party once, so a per-party whole-book reading (aging)
// runs on that party's own rows instead of rescanning the book per party.
// The purchase-credit pool is per party+item, so the slice reads the same.
function groupRecordsByParty(documents, payments, openingBalances) {
  const group = (rows, live) => {
    const map = new Map();
    for (const row of rows || []) {
      if (!row || !row.partyId || !live(row)) continue;
      if (!map.has(row.partyId)) map.set(row.partyId, []);
      map.get(row.partyId).push(row);
    }
    return map;
  };
  return {
    documents: group(documents, isLiveDocument),
    payments: group(payments, isLiveRecord),
    openingBalances: group(openingBalances, isLiveRecord),
  };
}

// Only the items a party's documents name, for the discount-notice pool:
// a missing item stays missing, a present one is present. No item list
// at all keeps the old reading (no missing-item cap).
function referencedItems(partyDocuments, items) {
  if (!Array.isArray(items)) return items;
  const itemById = new Map(items.map((item) => [item && item.id, item]));
  const partyItems = [];
  const seen = new Set();
  for (const document of partyDocuments) {
    for (const line of document.lines || []) {
      if (itemById.has(line.itemId) && !seen.has(line.itemId)) {
        seen.add(line.itemId);
        partyItems.push(itemById.get(line.itemId));
      }
    }
  }
  return partyItems;
}


export function salesAndPurchasesReport({ documents, range, division, type, parties, mixedDivisions }) {
  const partyById = new Map((parties || []).map((party) => [party.id, party]));
  const columns = [
    { key: 'date', labelKey: 'reports.columns.date', type: 'date' },
    { key: 'number', printAlign: 'right', labelKey: 'reports.columns.number', type: 'text' },
    { key: 'party', labelKey: 'reports.columns.party', type: 'text' },
    { key: 'items', labelKey: 'reports.columns.items', type: 'number' },
    { key: 'subtotal', labelKey: 'reports.columns.subtotal', type: 'money', total: true },
    { key: 'discount', labelKey: 'reports.columns.discount', type: 'money', total: true },
    { key: 'total', labelKey: 'reports.columns.total', type: 'money', total: true },
    { key: 'paidNow', labelKey: 'reports.columns.paidNow', type: 'money', total: true },
  ];
  const totals = emptyTotals(columns);
  const rows = [];
  for (const document of documents || []) {
    if (!isLiveDocument(document)) continue;
    if (division && division !== 'consolidated' && document.division !== division) continue;
    if (type && document.type !== type) continue;
    if (!inRange(document.date, range)) continue;
    const docTotals = computeDocumentTotals(document);
    const party = partyById.get(document.partyId);
    const partyName = party ? party.name : '';
    const row = {
      date: document.date,
      number: document.number,
      party: mixedDivisions ? `${partyName}${divisionSuffix(document.division)}` : partyName,
      partyId: document.partyId,
      division: document.division,
      items: docTotals.lines.length,
      // Gross before every discount, so subtotal - discount = total holds on
      // the printed row even for legacy invoices with a line discount
      // (docTotals.subtotal is already net of the line discount).
      subtotal: docTotals.subtotal + docTotals.lineDiscountTotal,
      discount: docTotals.discountTotal,
      total: docTotals.total,
      paidNow: money(document.paidNow),
    };
    rows.push(row);
    sumInto(totals, row);
  }
  rows.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  return { id: `ledger-${type}`, columns, rows, totals };
}

export function itemProfitabilityReport({ items, documents, docCosts, range, division }) {
  const columns = [
    { key: 'name', labelKey: 'reports.columns.item', type: 'text' },
    { key: 'qty3', labelKey: 'reports.columns.qtySold', type: 'qty', total: true },
    { key: 'revenue', labelKey: 'reports.columns.revenue', type: 'money', total: true },
    { key: 'cost', labelKey: 'reports.columns.cost', type: 'money', total: true },
    { key: 'profit', labelKey: 'reports.columns.profit', type: 'money', total: true },
    { key: 'margin', labelKey: 'reports.columns.marginPercent', type: 'percent' },
  ];
  const byItem = new Map();
  for (const item of items || []) {
    if (division && division !== 'consolidated' && item.division !== division) continue;
    byItem.set(item.id, { name: itemDisplayName(item), itemId: item.id, division: item.division, unit: item.baseUnit, qty3: 0, revenue: 0, cost: 0, profit: 0, margin: 0 });
  }
  // Historical period: a notice stranded by a return after the period end
  // counts at what applied as of the period end, like division profit.
  const creditAppliedAsOf = range && range.to
    ? purchaseCreditApplied({ documents, items, asOf: range.to })
    : null;
  for (const document of documents || []) {
    if (!isLiveDocument(document)) continue;
    if (division && division !== 'consolidated' && document.division !== division) continue;
    if (!inRange(document.date, range)) continue;
    const totals = computeDocumentTotals(document);
    const costs = docCosts && docCosts.get(document.id) ? docCosts.get(document.id) : null;
    const sign = document.type === 'sale' ? 1 : document.type === 'saleReturn' ? -1 : 0;
    if (!sign && document.type !== 'purchaseCredit' && document.type !== 'purchaseReturn'
      && document.type !== 'compensation' && document.type !== 'purchase') continue;
    for (const line of totals.lines) {
      const row = byItem.get(line.itemId);
      if (!row) continue;
      const costLine = costs ? costs.lines.find((entry) => entry.index === line.index) : null;
      if (document.type === 'purchaseCredit') {
        // The item receives its share of the supplier discount: costLine is
        // the negative COGS share, so cost falls and item profit rises by
        // the same amount division profit does. The inventory share is not
        // profit yet and stays out. No quantity or revenue moves. In a
        // period with an end date the share is re-split at the applied
        // amount as of that date.
        if (costLine && creditAppliedAsOf) {
          const asOfEntry = creditAppliedAsOf.get(document.id);
          const applied = asOfEntry ? (asOfEntry.lines.get(line.index) || 0) : (costLine.creditApplied || 0);
          row.cost -= purchaseCreditCogsShare(costLine, applied);
        } else {
          row.cost += costLine ? costLine.costPiasters : 0;
        }
        continue;
      }
      if (document.type === 'compensation') {
        // F-09 policy (pending Ali's approval): free goods out charge cost
        // only — no revenue, no sold quantity — the same -cost division
        // profit and party profitability book.
        row.cost += costLine ? costLine.costPiasters : 0;
        continue;
      }
      if (document.type === 'purchase') {
        // Only the shortfall variance a covering purchase books to COGS
        // (C4) touches item profit; the purchase itself is stock, not cost.
        if (costLine) row.cost += Math.trunc(costLine.shortfallVariance || 0);
        continue;
      }
      if (document.type === 'purchaseReturn') {
        // Same gain division profit books: refund minus the cost the goods
        // left stock at, as a cost reduction on this item. An untracked
        // item held no stock and gains nothing (H1).
        const item = (items || []).find((row2) => row2 && row2.id === line.itemId);
        if (costLine && !(item && item.tracksStock === false)) {
          row.cost += costLine.costPiasters - line.netAfterInvoiceDiscount;
        }
        continue;
      }
      row.qty3 += (costLine ? costLine.baseQty3 : line.qty3) * sign;
      row.revenue += line.netAfterInvoiceDiscount * sign;
      row.cost += (costLine ? costLine.costPiasters : 0) * sign;
      // A sale return settling a shortfall books its variance to COGS too.
      if (document.type === 'saleReturn' && costLine) {
        row.cost += Math.trunc(costLine.shortfallVariance || 0);
      }
    }
  }
  // The stranding correction, as in division profit: a return in this
  // period trimming an earlier notice puts the trim's COGS share back on
  // the item's cost here (re-split at the before/end applied amounts), so
  // the months' item profit sums to the whole book instead of overshooting
  // by that share. Un-stranding reverses symmetrically.
  if (range && range.from && docCosts) {
    const deltas = purchaseCreditPeriodDelta({ documents, items, from: range.from, to: range.to });
    for (const document of documents || []) {
      if (!isLiveDocument(document)) continue;
      if (division && division !== 'consolidated' && document.division !== division) continue;
      const delta = deltas.get(document.id);
      if (!delta) continue;
      const costs = docCosts.get(document.id);
      if (!costs) continue;
      for (const line of computeDocumentTotals(document).lines) {
        const change = delta.lines.get(line.index);
        if (!change) continue;
        const row = byItem.get(line.itemId);
        const costLine = costs.lines.find((entry) => entry.index === line.index);
        if (!row || !costLine) continue;
        row.cost -= purchaseCreditCogsShare(costLine, change.end)
          - purchaseCreditCogsShare(costLine, change.before);
      }
    }
  }
  const rows = [...byItem.values()].map((row) => {
    const profit = row.revenue - row.cost;
    return { ...row, profit, margin: row.revenue ? divRoundUpBp(profit, row.revenue) : 0 };
  });
  rows.sort((a, b) => b.profit - a.profit);
  const totals = emptyTotals(columns);
  rows.forEach((row) => sumInto(totals, row));
  return { id: 'item-profitability', columns, rows, totals: nullMixedUnitQtyTotal(rows, totals) };
}

function divRoundUpBp(part, whole) {
  if (!whole) return 0;
  return mulDivRoundHalfUp(part, 10000, whole);
}

export function partyProfitabilityReport({ parties, documents, docCosts, range, division, role, items }) {
  const supplier = role === 'supplier';
  // «حركة الموردين» is purchases movement, not profitability: a purchase's cost is its
  // own total, so revenue/cost/profit columns only ever read revenue = cost, profit 0.
  // The supplier columns name what they are: purchases, returns/credits, and the net.
  const columns = supplier
    ? [
      { key: 'name', labelKey: 'reports.columns.supplier', type: 'text' },
      { key: 'documents', labelKey: 'reports.columns.documents', type: 'number', total: true },
      { key: 'purchases', labelKey: 'reports.columns.summaryPurchases', type: 'money', total: true },
      { key: 'returns', labelKey: 'reports.columns.summaryPurchaseReturns', type: 'money', total: true },
      { key: 'net', labelKey: 'reports.columns.summaryNet', type: 'money', total: true },
    ]
    : [
      { key: 'name', labelKey: 'reports.columns.party', type: 'text' },
      { key: 'documents', labelKey: 'reports.columns.documents', type: 'number', total: true },
      { key: 'revenue', labelKey: 'reports.columns.revenue', type: 'money', total: true },
      { key: 'cost', labelKey: 'reports.columns.cost', type: 'money', total: true },
      { key: 'profit', labelKey: 'reports.columns.profit', type: 'money', total: true },
      { key: 'margin', labelKey: 'reports.columns.marginPercent', type: 'percent' },
    ];
  const wanted = supplier ? ['purchase', 'purchaseReturn', 'purchaseCredit'] : ['sale', 'saleReturn', 'compensation'];
  // Rows are per party AND document division: a moved party's feed sales
  // stay a feed row even though the party now sits in meds.
  const eligible = new Map();
  for (const party of parties || []) {
    // Only the side the report is about: a supplier-only party has no place (as a
    // zero row) in customer profitability, and vice versa.
    if (supplier ? !party.isSupplier : !party.isCustomer) {
      const hasMovements = (documents || []).some((doc) => isLiveDocument(doc) && doc.partyId === party.id && wanted.includes(doc.type));
      if (!hasMovements) continue;
    }
    eligible.set(party.id, party);
  }
  const byParty = new Map();
  const bucket = (party, docDivision) => {
    const key = `${party.id}\u0000${docDivision || ''}`;
    if (!byParty.has(key)) {
      byParty.set(key, {
        partyId: party.id, name: party.name, division: docDivision || party.division,
        documents: 0, revenue: 0, cost: 0, profit: 0, margin: 0, purchases: 0, returns: 0, net: 0,
      });
    }
    return byParty.get(key);
  };
  // Historical period: notices count at what applied as of the period end,
  // before any later stranding return trimmed them. Items ride along so a
  // notice on a missing item applies 0, as on the supplier summary.
  const creditAppliedAsOf = supplier && range && range.to
    ? purchaseCreditApplied({ documents, items, asOf: range.to })
    : null;
  for (const document of documents || []) {
    if (!isLiveDocument(document) || !wanted.includes(document.type)) continue;
    if (division && division !== 'consolidated' && document.division !== division) continue;
    if (!inRange(document.date, range)) continue;
    const party = eligible.get(document.partyId);
    if (!party) continue;
    const row = bucket(party, document.division);
    const totals = computeDocumentTotals(document);
    const costs = docCosts && docCosts.get(document.id) ? docCosts.get(document.id) : null;
    const sign = document.type === 'sale' || document.type === 'purchase' ? 1 : -1;
    row.documents += 1;
    if (supplier) {
      if (document.type === 'purchase') row.purchases += totals.total;
      // A discount notice counts at what APPLIED (docCosts final-net cap, or
      // the as-of-period-end cap in a historical period), never the written
      // excess of a legacy notice beyond its eligible purchases.
      else if (document.type === 'purchaseCredit' && creditAppliedAsOf) {
        const asOfEntry = creditAppliedAsOf.get(document.id);
        // Only lines the replay costed can have applied: a missing-item
        // line has no cost line and counts 0 even without items passed.
        row.returns += costs
          ? costs.lines.reduce((sum, line) => sum + (asOfEntry ? (asOfEntry.lines.get(line.index) || 0) : 0), 0)
          : (asOfEntry || { total: 0 }).total;
      } else if (document.type === 'purchaseCredit' && costs) {
        row.returns += costs.lines.reduce((sum, line) => sum + (line.creditApplied || 0), 0);
      } else row.returns += totals.total;
    } else if (document.type === 'compensation') {
      // F-09 policy (pending Ali's approval): cost only, no revenue, and
      // the cost is NOT sign-reversed — the goods left the shelf, they did
      // not come back. Same -cost as division profit and item profitability.
      row.cost += costs ? costs.totalCost : 0;
    } else {
      row.revenue += totals.total * sign;
      row.cost += (costs ? costs.totalCost : 0) * sign;
      if (document.type === 'saleReturn' && costs) row.cost += Math.trunc(costs.cogsAdjustment || 0);
    }
  }
  // The stranding correction, as in division profit and partySummary: a
  // return in this period trimming an earlier notice reduces this
  // period's returns by the trim, so the supplier's net movement here
  // matches the party summary's net for the same period and the months
  // sum to the whole book. Un-stranding reverses symmetrically. Only
  // with docCosts, matching the applied figure the notice itself counts
  // at above; without it the written totals stand as before.
  if (supplier && range && range.from && docCosts) {
    const deltas = purchaseCreditPeriodDelta({ documents, items, from: range.from, to: range.to });
    for (const document of documents || []) {
      if (!isLiveDocument(document)) continue;
      if (division && division !== 'consolidated' && document.division !== division) continue;
      const delta = deltas.get(document.id);
      const costEntry = docCosts.get(document.id);
      if (!delta || !costEntry) continue;
      const party = eligible.get(document.partyId);
      if (!party) continue;
      // Missing-item lines carry no correction (see profit.js).
      let deltaTotal = 0;
      for (const [index, change] of delta.lines) {
        if (costEntry.lines.some((entry) => entry.index === index)) deltaTotal += change.delta;
      }
      if (deltaTotal) bucket(party, document.division).returns += deltaTotal;
    }
  }
  const rows = [...byParty.values()]
    // A correction can be a row's only movement when the stranding return
    // sits in another division than the notice; keep it visible then.
    .filter((row) => row.documents > 0 || row.returns !== 0 || row.purchases !== 0)
    .map((row) => {
      const profit = row.revenue - row.cost;
      return { ...row, profit, net: row.purchases - row.returns, margin: row.revenue ? divRoundUpBp(profit, row.revenue) : 0 };
    });
  rows.sort((a, b) => (supplier ? b.net - a.net : b.profit - a.profit));
  const totals = emptyTotals(columns);
  rows.forEach((row) => sumInto(totals, row));
  return { id: `party-profitability-${role}`, columns, rows, totals };
}

export function agingReport({ parties, documents, payments, openingBalances, role, asOf, division, options, items }) {
  const columns = [
    { key: 'name', labelKey: 'reports.columns.party', type: 'text' },
    { key: 'notDue', labelKey: 'reports.aging.notDue', type: 'money', total: true },
    { key: 'd1_7', labelKey: 'reports.aging.d1_7', type: 'money', total: true },
    { key: 'd8_30', labelKey: 'reports.aging.d8_30', type: 'money', total: true },
    { key: 'd31_60', labelKey: 'reports.aging.d31_60', type: 'money', total: true },
    { key: 'd61plus', labelKey: 'reports.aging.d61plus', type: 'money', total: true },
    // Unallocated credit is its own column and the total is NET of it:
    // buckets − credit = total, so the report never reads gross while the
    // party balance (and the overdue box) already netted the credit away.
    { key: 'credit', labelKey: 'reports.columns.unallocatedCredit', type: 'money', total: true },
    { key: 'total', labelKey: 'reports.columns.totalNet', type: 'money', total: true },
  ];
  const rows = [];
  const byParty = groupRecordsByParty(documents, payments, openingBalances);
  for (const party of parties || []) {
    // No role-flag filter: legacy data with a removed role still owes, and a
    // party with nothing on this side ages to zero and drops out below. An
    // opening balance alone (no documents) must show here too.
    // ONE whole-party aging, sliced by document division afterwards:
    // allocations and credit documents (returns, compensation, discount
    // notices) are read across every division first, so a voucher or a
    // return booked in another division still lowers the remaining of
    // the invoice it settled, in that invoice's division row — filtering
    // the records by division before aging dropped that settlement from
    // the invoice's row and counted it again as credit in its own, and
    // the division rows summed past the party balance. The slices sum to
    // the whole-party total, so nothing vanishes and nothing doubles.
    const partyDocuments = byParty.documents.get(party.id) || [];
    const aging = computeAging({
      partyId: party.id, role, asOf, items: referencedItems(partyDocuments, items),
      documents: partyDocuments,
      payments: byParty.payments.get(party.id) || [],
      openingBalances: byParty.openingBalances.get(party.id) || [],
      partyDivision: party.division,
    }, options || {});
    const slices = new Map();
    const slice = (itemDivision) => {
      const key = itemDivision || party.division || null;
      if (!slices.has(key)) {
        slices.set(key, {
          partyId: party.id, name: party.name, division: key,
          notDue: 0, d1_7: 0, d8_30: 0, d31_60: 0, d61plus: 0, total: 0, credit: 0,
        });
      }
      return slices.get(key);
    };
    for (const item of aging.items) {
      const row = slice(item.division);
      row[item.bucket] += item.remaining;
      row.total += item.remaining;
    }
    for (const [creditDivision, amount] of aging.creditByDivision) {
      slice(creditDivision).credit += amount;
    }
    for (const row of slices.values()) {
      if (division && division !== 'consolidated' && row.division !== division) continue;
      // row.total accumulated the gross buckets; net it against the
      // slice's unallocated credit. A slice holding only credit (an
      // overpayment with no open invoice) still shows, net negative —
      // dropping it hid money held for the party.
      row.grossTotal = row.total;
      row.total = row.grossTotal - row.credit;
      if (row.grossTotal === 0 && row.credit === 0) continue;
      rows.push(row);
    }
  }
  rows.sort((a, b) => b.total - a.total);
  const totals = emptyTotals(columns);
  rows.forEach((row) => sumInto(totals, row));
  return { id: `aging-${role}`, columns, rows, totals };
}

/**
 * ملخص العملاء / ملخص الموردين: one row per party and document division
 * for the chosen period (a moved party keeps a row in each division it
 * booked in; a normal party still reads as one row).
 *
 * Opening balance is the balance brought forward at the period start (the opening row
 * plus every movement before `from`), never the current balance, so for every row
 *   opening + net sales - net collections = ending balance
 * holds for any range, and the supplier row carries the same opening column so that
 *   opening + net purchases - paid = ending balance
 * holds there too. Net collections carry the money paid at invoice time, the
 * discount given on a collection, and the money handed back on a return, because all
 * three move the balance without being a collection record of their own. Cheques follow
 * the same setting as the balance itself: a bounced or cancelled cheque never counts.
 */
export function partySummaryReport({ parties, documents, payments, openingBalances, range, division, role, options, items }) {
  const supplier = role === 'supplier';
  const from = (range && range.from) || '';
  const to = (range && range.to) || '';
  const primary = supplier ? 'purchase' : 'sale';

  const columns = supplier
    ? [
      { key: 'name', labelKey: 'reports.columns.party', type: 'text', printWidth: 1.7 },
      { key: 'scope', labelKey: 'reports.columns.scope', type: 'text', printWidth: 1.1 },
      // The supplier row carries its opening balance first, exactly like the customer row,
      // so a supplier with an old balance ties on screen: opening + net - paid = ending.
      { key: 'opening', labelKey: 'reports.columns.summaryOpening', printLabelKey: 'reports.columns.summaryOpeningShort', type: 'money', total: true, printWidth: 1.35 },
      { key: 'purchases', labelKey: 'reports.columns.summaryPurchases', printLabelKey: 'reports.columns.summaryPurchasesShort', type: 'money', total: true, printWidth: 1.35 },
      { key: 'returns', labelKey: 'reports.columns.summaryPurchaseReturns', printLabelKey: 'reports.columns.summaryReturnsShort', type: 'money', total: true, printWidth: 1.35 },
      { key: 'net', labelKey: 'reports.columns.summaryNet', printLabelKey: 'reports.columns.summaryNetShort', type: 'money', total: true, printWidth: 1.35 },
      { key: 'paid', labelKey: 'reports.columns.summaryPaid', printLabelKey: 'reports.columns.summaryPaidShort', type: 'money', total: true, printWidth: 1.35 },
      { key: 'ending', labelKey: 'reports.columns.summaryEnding', printLabelKey: 'reports.columns.summaryEndingShort', type: 'money', total: true, printWidth: 1.35 },
    ]
    : [
      { key: 'name', labelKey: 'reports.columns.party', type: 'text', printWidth: 2 },
      { key: 'scope', labelKey: 'reports.columns.scope', type: 'text', printWidth: 1.1 },
      { key: 'opening', labelKey: 'reports.columns.summaryOpening', printLabelKey: 'reports.columns.summaryOpeningShort', type: 'money', total: true, printWidth: 1.35 },
      { key: 'sales', labelKey: 'reports.columns.summarySales', printLabelKey: 'reports.columns.summarySalesShort', type: 'money', total: true, printWidth: 1.35 },
      { key: 'returns', labelKey: 'reports.columns.summaryReturns', printLabelKey: 'reports.columns.summaryReturnsShort', type: 'money', total: true, printWidth: 1.35 },
      { key: 'net', labelKey: 'reports.columns.summaryNetSales', printLabelKey: 'reports.columns.summaryNetShort', type: 'money', total: true, printWidth: 1.35 },
      { key: 'collections', labelKey: 'reports.columns.summaryCollections', printLabelKey: 'reports.columns.summaryCollectionsShort', type: 'money', total: true, printWidth: 1.35 },
      { key: 'ending', labelKey: 'reports.columns.summaryEnding', printLabelKey: 'reports.columns.summaryEndingShort', type: 'money', total: true, printWidth: 1.35 },
    ];

  const eligible = new Map();
  for (const party of parties || []) {
    if (supplier ? !party.isSupplier : !party.isCustomer) {
      // A removed role with anything left on this side — documents, payments
      // or an opening balance alone — keeps its balance visible here.
      const wantedTypes = supplier
        ? ['purchase', 'purchaseReturn', 'purchaseCredit'] : ['sale', 'saleReturn', 'compensation'];
      const hasMovements = (documents || []).some((doc) => isLiveDocument(doc) && doc.partyId === party.id && wantedTypes.includes(doc.type))
        || (payments || []).some((pay) => isLiveRecord(pay) && pay.partyId === party.id && pay.role === role)
        || (openingBalances || []).some((row) => isLiveRecord(row) && row.partyId === party.id && row.role === role);
      if (!hasMovements) continue;
    }
    eligible.set(party.id, party);
  }

  // Settlement follows the invoice, exactly as in aging and the division
  // dashboard: a voucher or a return/notice booked in one division that
  // settles an invoice booked in another lowers THAT invoice's division
  // row here too, so the ending balance by division is the aging slice
  // (total - credit) and the dashboard figure, never a third number.
  // Booking every movement in its own division read feed 1,000 / meds 0
  // where aging read feed 600 / meds 400 for the same book.
  //
  // The row is built from cumulative readings at the two period edges.
  // At any cutoff, per party and division:
  //   slice = openingRows + primaryTotals - returnsAttributed - settled
  // where slice is the aging slice at that cutoff, primaryTotals are the
  // invoices in their own division, returnsAttributed is the credit
  // documents' gross spread along the aging credit segments (FIFO
  // consumption in the invoice's division, leftover in the credit
  // document's), and settled is the remainder — pointed money in the
  // invoice's division, unpointed money and refunds in the voucher's,
  // paidNow with its invoice, a return's refund along the return's
  // settlement path. The period columns are the difference of the two
  // edges, so when an in-period invoice absorbs a pre-period return or
  // voucher that sat as credit in another division, the attribution shift
  // books in this period (the same correction the discount-notice delta
  // always made) instead of silently restating the opening. A dual-role
  // party's other-side documents never enter this side's reading, so a
  // customer summary over a party that is also a supplier with a discount
  // notice reads the customer side only instead of crashing on the notice.
  const dayBefore = (date) => {
    const time = Date.parse(`${date}T00:00:00Z`);
    return Number.isFinite(time) ? new Date(time - DAY_MS).toISOString().slice(0, 10) : date;
  };
  const byParty = groupRecordsByParty(documents, payments, openingBalances);
  const addTo = (map, divisionKey, amount) => {
    if (!amount) return;
    map.set(divisionKey, (map.get(divisionKey) || 0) + amount);
  };

  // Cumulative attributed returns at a cutoff: each credit document's
  // gross follows its contribution along the aging segments. Earliest
  // credit documents fill the consumed segments first and the latest keep
  // the leftover, matching aging; a contribution cancelled by an
  // over-refunded return, and a non-positive contribution itself, keep
  // their gross in their own division. Proportional gross shares are
  // rounded by largest remainder so each document's gross sums exactly.
  const attributedReturns = (aging) => {
    const totals = new Map();
    const segments = (aging.creditSegments || [])
      .map((segment) => ({ division: segment.division, left: segment.amount }));
    let segmentIndex = 0;
    const contributions = [...(aging.creditContributions || [])]
      .sort((a, b) => compareChronological(a, b)
        || (String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0));
    for (const contribution of contributions) {
      const gross = Math.trunc(contribution.gross || 0);
      if (!gross) continue;
      if (contribution.amount <= 0) {
        addTo(totals, contribution.division, gross);
        continue;
      }
      const portions = [];
      let left = contribution.amount;
      while (left > 0 && segmentIndex < segments.length) {
        const segment = segments[segmentIndex];
        if (segment.left <= 0) { segmentIndex += 1; continue; }
        const take = Math.min(left, segment.left);
        portions.push({ division: segment.division, amount: take });
        segment.left -= take;
        left -= take;
        if (!segment.left) segmentIndex += 1;
      }
      if (left > 0) portions.push({ division: contribution.division, amount: left });
      const shares = portions.map((portion) => {
        const exact = gross * portion.amount;
        return {
          division: portion.division,
          value: Math.floor(exact / contribution.amount),
          remainder: exact % contribution.amount,
        };
      });
      let assigned = shares.reduce((sum, share) => sum + share.value, 0);
      shares.sort((a, b) => b.remainder - a.remainder);
      for (const share of shares) {
        if (assigned >= gross) break;
        share.value += 1;
        assigned += 1;
      }
      for (const share of shares) addTo(totals, share.division, share.value);
    }
    return totals;
  };

  const readingAt = (party, cutoff) => {
    // cutoff null is the empty book before everything (no `from`).
    const empty = { slice: new Map(), openingRows: new Map(), primary: new Map(), returns: new Map(), settled: new Map() };
    if (!cutoff) return empty;
    const partyDocuments = byParty.documents.get(party.id) || [];
    const aging = computeAging({
      partyId: party.id, role, asOf: cutoff, items: referencedItems(partyDocuments, items),
      documents: partyDocuments,
      payments: byParty.payments.get(party.id) || [],
      openingBalances: byParty.openingBalances.get(party.id) || [],
      partyDivision: party.division,
    }, options || {});
    const slice = new Map();
    for (const item of aging.items) addTo(slice, item.division || party.division || null, item.remaining);
    for (const [creditDivision, amount] of aging.creditByDivision) {
      addTo(slice, creditDivision || party.division || null, -amount);
    }
    const openingRows = new Map();
    for (const opening of byParty.openingBalances.get(party.id) || []) {
      if (opening.role !== role) continue;
      // Same rule as aging (H6): an explicit date counts from that date;
      // no date = brought forward before every movement, at any cutoff.
      if (!openingCountsAt(opening, cutoff)) continue;
      addTo(openingRows, recordDivision(opening, party), Math.trunc(opening.amount || 0));
    }
    const primaryTotals = new Map();
    for (const document of partyDocuments) {
      if (!isLiveDocument(document) || document.type !== primary) continue;
      if (String(document.date || '') > cutoff) continue;
      addTo(primaryTotals, document.division || party.division || null,
        computeDocumentTotals(document).total);
    }
    const returns = attributedReturns(aging);
    const settled = new Map();
    const divisions = new Set([
      ...slice.keys(), ...openingRows.keys(), ...primaryTotals.keys(), ...returns.keys(),
    ]);
    for (const divisionKey of divisions) {
      addTo(settled, divisionKey,
        (openingRows.get(divisionKey) || 0) + (primaryTotals.get(divisionKey) || 0)
        - (returns.get(divisionKey) || 0) - (slice.get(divisionKey) || 0));
    }
    return { slice, openingRows, primary: primaryTotals, returns, settled };
  };

  const rows = [];
  for (const party of eligible.values()) {
    const before = readingAt(party, from ? dayBefore(from) : null);
    const end = readingAt(party, to || '9999-12-31');
    // The opening column carries the stored opening rows effective by
    // the period end plus the net of everything before the period. An
    // opening explicitly dated after the period end is not in this
    // period's opening or ending — the same cutoff aging reads (H6);
    // an undated row is brought forward and always counts.
    const openingAll = new Map();
    for (const opening of byParty.openingBalances.get(party.id) || []) {
      if (opening.role !== role) continue;
      if (!openingCountsAt(opening, to || '9999-12-31')) continue;
      addTo(openingAll, recordDivision(opening, party), Math.trunc(opening.amount || 0));
    }
    const divisions = new Set([
      ...before.slice.keys(), ...end.slice.keys(), ...openingAll.keys(),
      ...before.primary.keys(), ...end.primary.keys(),
      ...before.returns.keys(), ...end.returns.keys(),
      ...before.settled.keys(), ...end.settled.keys(),
    ]);
    for (const scope of divisions) {
      if (division && division !== 'consolidated' && scope !== division) continue;
      const opening = (openingAll.get(scope) || 0)
        + (before.slice.get(scope) || 0) - (before.openingRows.get(scope) || 0);
      const sales = (end.primary.get(scope) || 0) - (before.primary.get(scope) || 0);
      const returns = (end.returns.get(scope) || 0) - (before.returns.get(scope) || 0);
      const settled = (end.settled.get(scope) || 0) - (before.settled.get(scope) || 0);
      const net = sales - returns;
      const ending = opening + net - settled;
      if (!opening && !sales && !returns && !settled && !ending) continue;
      rows.push(supplier
        ? { partyId: party.id, name: party.name, scope, opening, purchases: sales, returns, net, paid: settled, ending }
        : { partyId: party.id, name: party.name, scope, opening, sales, returns, net, collections: settled, ending });
    }
  }
  rows.sort((a, b) => (b.ending - a.ending) || a.name.localeCompare(b.name));

  const totals = emptyTotals(columns);
  rows.forEach((row) => sumInto(totals, row));
  return { id: `party-summary-${supplier ? 'supplier' : 'customer'}`, columns, rows, totals, totalsRow: true };
}

export function supplierDuesReport({ parties, documents, payments, openingBalances, asOf, division, options, items }) {
  const columns = [
    { key: 'number', labelKey: 'reports.columns.number', type: 'text' },
    { key: 'party', labelKey: 'reports.columns.supplier', type: 'text' },
    { key: 'dueDate', labelKey: 'reports.columns.dueDate', type: 'date' },
    { key: 'days', labelKey: 'reports.columns.daysLeft', type: 'number' },
    { key: 'remaining', labelKey: 'reports.columns.remaining', type: 'money', total: true },
  ];
  const asOfTime = new Date(`${asOf}T00:00:00Z`).getTime();
  const rows = [];
  const byParty = groupRecordsByParty(documents, payments, openingBalances);
  for (const party of parties || []) {
    // No supplier-flag filter: a removed role with due invoices still shows.
    // Same whole-party aging as agingReport, sliced by the invoice's own
    // division: a payment or a discount notice booked in another division
    // lowers this invoice's remaining here, once.
    const partyDocuments = byParty.documents.get(party.id) || [];
    const aging = computeAging({
      partyId: party.id, role: 'supplier', asOf, items: referencedItems(partyDocuments, items),
      documents: partyDocuments,
      payments: byParty.payments.get(party.id) || [],
      openingBalances: byParty.openingBalances.get(party.id) || [],
      partyDivision: party.division,
    }, options || {});
    for (const item of aging.items) {
      if (item.remaining <= 0) continue;
      // Every open item is a due: purchase invoices, the opening balance
      // (due the day it was struck) and refund debt (due the day the
      // money was handed back). Dropping the opening balance made the
      // schedule total disagree with the supplier balance by exactly
      // that amount.
      const itemDivision = item.division || party.division || null;
      if (division && division !== 'consolidated' && itemDivision !== division) continue;
      const dueTime = new Date(`${item.dueDate}T00:00:00Z`).getTime();
      const days = Number.isFinite(dueTime) ? Math.floor((dueTime - asOfTime) / DAY_MS) : 0;
      const suffix = item.kind === 'opening' ? ' — رصيد افتتاحي'
        : item.kind === 'adjustment' ? ' — دين رد نقدي' : '';
      rows.push({
        kind: item.kind,
        number: item.number || '—',
        party: `${party.name}${suffix}`,
        partyId: party.id, division: itemDivision,
        dueDate: item.dueDate, days, remaining: item.remaining,
      });
    }
    // The supplier's unallocated credit (a payment not pointed at any
    // invoice) is an explicit negative line per division, so the dues
    // total is NET — it never reads gross while the supplier balance
    // already netted the credit away, and with the opening/refund rows
    // above it equals the sum of the supplier balances in scope. The
    // credit line is exactly the aging slice's credit, in its own
    // division: a division schedule never nets another division's.
    for (const [creditDivision, amount] of aging.creditByDivision) {
      if (!amount) continue;
      const itemDivision = creditDivision || party.division || null;
      if (division && division !== 'consolidated' && itemDivision !== division) continue;
      rows.push({
        kind: 'unallocatedCredit',
        number: '—',
        party: `${party.name} — رصيد دائن غير مخصص`,
        partyId: party.id,
        division: itemDivision,
        dueDate: '',
        days: null,
        credit: amount,
        remaining: -amount,
      });
    }
  }
  // Due rows by days left; credit lines last, never sorted as due.
  rows.sort((a, b) => (a.days === null) - (b.days === null) || (a.days || 0) - (b.days || 0));
  const totals = emptyTotals(columns);
  rows.forEach((row) => sumInto(totals, row));
  // The total is the NET of gross dues less unallocated credit, and it
  // equals the supplier balances in scope; the split rides along so the
  // screen/print can say so instead of one unexplained figure.
  const grossDue = rows.filter((row) => row.kind !== 'unallocatedCredit')
    .reduce((sum, row) => sum + row.remaining, 0);
  const unallocatedCredit = rows.filter((row) => row.kind === 'unallocatedCredit')
    .reduce((sum, row) => sum + (row.credit || 0), 0);
  return {
    id: 'supplier-dues', columns, rows, totals,
    meta: { grossDue, unallocatedCredit, netDue: totals.remaining },
  };
}

export function treasuryMovementReport({ accounts, accountBalances, range, division }) {
  const columns = [
    { key: 'date', labelKey: 'reports.columns.date', type: 'date' },
    { key: 'account', labelKey: 'reports.columns.account', type: 'text' },
    { key: 'kind', labelKey: 'reports.columns.type', type: 'text' },
    { key: 'inflow', labelKey: 'reports.columns.inflow', type: 'money', total: true },
    { key: 'outflow', labelKey: 'reports.columns.outflow', type: 'money', total: true },
    { key: 'balanceAfter', labelKey: 'reports.columns.balance', type: 'money' },
  ];
  const rows = [];
  let opening = 0;
  for (const account of accounts || []) {
    if (division && division !== 'consolidated' && account.division !== 'shared' && account.division !== division) continue;
    const entry = accountBalances.get(account.id);
    if (!entry) continue;
    opening += entry.opening;
    for (const movement of entry.movements) {
      // The opening figure is carried forward: everything before the range
      // belongs in it, or a February report opens at January's starting point.
      if (range && range.from && movement.date < range.from) { opening += movement.amount; continue; }
      if (!inRange(movement.date, range)) continue;
      rows.push({
        date: movement.date,
        account: account.name,
        accountId: account.id,
        division: account.division,
        kind: movement.kind,
        refId: movement.refId,
        createdAt: movement.createdAt || '',
        seq: movement.seq || 0,
        amount: movement.amount,
        inflow: movement.amount > 0 ? movement.amount : 0,
        outflow: movement.amount < 0 ? -movement.amount : 0,
      });
    }
  }
  rows.sort(compareChronological);
  const totals = emptyTotals(columns);
  rows.forEach((row) => sumInto(totals, row));
  let running = opening;
  for (const row of rows) { running += row.amount; row.balanceAfter = running; }
  const closing = opening + totals.inflow - totals.outflow;
  return { id: 'treasury', columns, rows, totals, meta: { opening, closing, basis: 'cash' } };
}

export function expensesByCategoryReport({ expenses, range, division }) {
  const columns = [
    { key: 'category', labelKey: 'reports.columns.category', type: 'text' },
    { key: 'scope', labelKey: 'reports.columns.scope', type: 'text' },
    { key: 'count', labelKey: 'reports.columns.count', type: 'number', total: true },
    { key: 'amount', labelKey: 'reports.columns.amount', type: 'money', total: true },
  ];
  const map = new Map();
  for (const expense of expenses || []) {
    if (!isLiveRecord(expense)) continue;
    if (division && division !== 'consolidated') {
      // A division's category total must equal its income-statement direct
      // expenses: shared expenses live in المجمّع only, exactly as in profit.js.
      // Including them here made the two reports differ by the shared amount.
      if (expense.scope !== division) continue;
    }
    if (!inRange(expense.date, range)) continue;
    const key = `${expense.scope}|${expense.category}`;
    const row = map.get(key) || { category: expense.category, scope: expense.scope, count: 0, amount: 0 };
    row.count += 1;
    row.amount += Math.trunc(expense.amount || 0);
    map.set(key, row);
  }
  const rows = [...map.values()].sort((a, b) => b.amount - a.amount);
  const totals = emptyTotals(columns);
  rows.forEach((row) => sumInto(totals, row));
  return { id: 'expenses-by-category', columns, rows, totals };
}

export function stockValuationReport({ items, itemState, division, includeCost }) {
  const columns = [
    { key: 'name', labelKey: 'reports.columns.item', type: 'text' },
    { key: 'qty3', labelKey: 'reports.columns.onHand', type: 'qty', total: true },
    { key: 'avgCost', labelKey: 'reports.columns.avgCost', type: 'money' },
    { key: 'value', labelKey: 'reports.columns.value', type: 'money', total: true },
  ];
  const rows = [];
  const consolidated = !division || division === 'consolidated';
  for (const item of items || []) {
    if (division && division !== 'consolidated' && item.division !== division) continue;
    // Consolidated valuation follows the dashboard's stock-value rule
    // (CB-25): a division that hides stock value (chicks) stays out of
    // the consolidated total, rows and all, so the two «قيمة المخزون»
    // figures are one number. Asking for that division by name still
    // values its shelf explicitly.
    if (consolidated && !divisionCountsStockValue(item.division)) continue;
    // Legacy items may carry tracksStock: undefined — they track stock
    // everywhere else, so they belong in the valuation too (H8).
    if (item.tracksStock === false) continue;
    const state = itemState.get(item.id);
    if (!state) continue;
    if (state.qty3 === 0 && state.valuePiasters === 0) continue;
    rows.push({
      itemId: item.id,
      name: itemDisplayName(item),
      division: item.division,
      qty3: state.qty3,
      avgCost: includeCost ? costPerBaseUnit(state) : null,
      value: includeCost ? state.valuePiasters : null,
      unit: item.baseUnit,
    });
  }
  rows.sort((a, b) => (b.value || 0) - (a.value || 0));
  const totals = includeCost ? emptyTotals(columns) : {};
  if (includeCost) rows.forEach((row) => sumInto(totals, row));
  return {
    id: 'stock-valuation', columns: includeCost ? columns : columns.slice(0, 2), rows,
    totals: nullMixedUnitQtyTotal(rows, totals),
    meta: { excludedStockValueDivisions: consolidated ? DIVISION_IDS.filter((id) => !divisionCountsStockValue(id)) : [] },
  };
}

export function slowMovingReport({ items, documents, itemState, division, asOf, days = 60 }) {
  // A past asOf is a historical reading: stock and last sale both stop at
  // asOf. The caller passes today's itemState, so replay only the
  // movements dated up to asOf whenever a later movement exists.
  const datedDocuments = (documents || []).filter((document) => String(document.date || '') <= String(asOf || ''));
  if (datedDocuments.length !== (documents || []).length) {
    itemState = replayStock({ documents: datedDocuments, items }).itemState;
    documents = datedDocuments;
  }
  const columns = [
    { key: 'name', labelKey: 'reports.columns.item', type: 'text' },
    { key: 'qty3', labelKey: 'reports.columns.onHand', type: 'qty', total: true },
    { key: 'lastSale', labelKey: 'reports.columns.lastSale', type: 'date' },
    { key: 'days', labelKey: 'reports.columns.daysIdle', type: 'number' },
    { key: 'value', labelKey: 'reports.columns.value', type: 'money', total: true },
  ];
  const asOfTime = new Date(`${asOf}T00:00:00Z`).getTime();
  const lastSale = new Map();
  const lastMovement = new Map();
  for (const document of documents || []) {
    // A draft (or deleted) document never moved anything; it must not
    // make a never-sold item look recently sold, or fresh stock look old.
    if (document.status === 'draft' || document.deletedAt) continue;
    if (String(document.date || '') > String(asOf || '')) continue;
    // Idle age runs from the last movement that says the shelf is alive:
    // a sale, or goods entering (a purchase, a sale return coming back).
    // Reading lastSale alone put stock bought yesterday at the top of
    // the slow-moving report (+60) simply because it had never sold.
    const isSale = document.type === 'sale';
    if (!isSale && document.type !== 'purchase' && document.type !== 'saleReturn') continue;
    for (const line of document.lines || []) {
      if (isSale) {
        const current = lastSale.get(line.itemId);
        if (!current || document.date > current) lastSale.set(line.itemId, document.date);
      }
      const current = lastMovement.get(line.itemId);
      if (!current || document.date > current) lastMovement.set(line.itemId, document.date);
    }
  }
  const rows = [];
  for (const item of items || []) {
    if (division && division !== 'consolidated' && item.division !== division) continue;
    if (item.tracksStock === false) continue;
    const state = itemState.get(item.id);
    if (!state || state.qty3 <= 0) continue;
    const date = lastSale.get(item.id) || null;
    const movementDate = lastMovement.get(item.id) || null;
    const daysIdle = movementDate
      ? Math.floor((asOfTime - new Date(`${movementDate}T00:00:00Z`).getTime()) / DAY_MS)
      : null;
    if (movementDate && daysIdle < days) continue;
    // No movement record at all (legacy stock): days is null (the table
    // prints «—»), not a -1 the reader has to decode, and the row stays
    // — unknown age is not proof the stock is fresh.
    rows.push({
      itemId: item.id, name: itemDisplayName(item), division: item.division, unit: item.baseUnit,
      qty3: state.qty3, lastSale: date, lastMovement: movementDate, days: daysIdle,
      value: state.valuePiasters,
    });
  }
  rows.sort((a, b) => (b.days === null ? 999999 : b.days) - (a.days === null ? 999999 : a.days));
  const totals = emptyTotals(columns);
  rows.forEach((row) => sumInto(totals, row));
  return { id: 'slow-moving', columns, rows, totals: nullMixedUnitQtyTotal(rows, totals) };
}

/**
 * Expiry report (medicines, no lots): what is close to expiring, what has expired with
 * quantity still on hand, and the two groups that must never be dropped silently:
 * stock with no expiry entered ('غير محدد') and sales that had nothing to charge
 * ('بدون تاريخ صلاحية').
 */
export function nearExpiryReport({ items, documents, expiry, asOf, division, thresholds }) {
  if (division && division !== 'consolidated' && division !== 'meds') {
    return { id: 'near-expiry', columns: [], rows: [], totals: {} };
  }
  // Same historical rule as slow-moving: lots are what had arrived and
  // not yet left by asOf, never today's lots read at a past date.
  if (Array.isArray(documents)
    && documents.some((document) => String(document.date || '') > String(asOf || ''))) {
    expiry = replayStock({
      documents: documents.filter((document) => String(document.date || '') <= String(asOf || '')),
      items,
    }).expiry;
  }
  const data = buildExpiryReport({ items, expiry, asOf, thresholds });
  const columns = [
    { key: 'name', labelKey: 'reports.columns.item', type: 'text' },
    { key: 'expiry', printAlign: 'right', labelKey: 'reports.columns.expiryMonth', type: 'month' },
    { key: 'daysLeft', labelKey: 'reports.columns.daysLeft', type: 'number' },
    { key: 'qty3', labelKey: 'reports.columns.onHand', type: 'qty', total: true },
    { key: 'group', labelKey: 'reports.columns.group', type: 'text' },
  ];
  const rows = [
    ...data.near.map((row) => ({ ...row, group: 'reports.expiry.near' })),
    ...data.expired.map((row) => ({ ...row, group: 'reports.expiry.expired' })),
    ...data.undated.map((row) => ({ itemId: row.itemId, name: row.name, expiry: null, daysLeft: null, qty3: row.qty3, unit: row.unit, group: 'reports.expiry.undated' })),
    ...data.unallocated.map((row) => ({ itemId: row.itemId, name: row.name, expiry: null, daysLeft: null, qty3: row.qty3, unit: row.unit, group: 'reports.expiry.unallocated' })),
  ];
  const totals = emptyTotals(columns);
  rows.forEach((row) => sumInto(totals, row));
  return { id: 'near-expiry', columns, rows, totals: nullMixedUnitQtyTotal(rows, totals), meta: { thresholds: data.thresholds } };
}

/** Received and issued cheques by status, with due dates. */
export function chequesReport({ payments, parties, division, direction, status }) {
  const partyById = new Map((parties || []).map((party) => [party.id, party]));
  // Direction is a column of its own and the money totals split وارد /
  // صادر (H2): one mixed total added what is owed TO us to what we owe.
  // `amount` keeps each row's face value with no column total; the two
  // direction columns carry the totals every renderer prints.
  // Print widths are sized for A4 portrait with the index column
  // (CB-33): at the generic widths this 11-column table gave «م» a
  // negative inner width and money columns 64px, so amounts painted
  // over each other. «المبلغ» is print-hidden — وارد/صادر already carry
  // the same figure per row and the totals — while screen/Excel/CSV
  // keep every column.
  const columns = [
    { key: 'date', labelKey: 'reports.columns.date', type: 'date', printWidth: 1.3 },
    { key: 'direction', labelKey: 'payments.direction', type: 'text', printWidth: 0.8 },
    { key: 'party', labelKey: 'reports.columns.party', type: 'text', printWidth: 2.2 },
    { key: 'number', labelKey: 'reports.columns.chequeNumber', type: 'text', printWidth: 1.3 },
    { key: 'bankName', labelKey: 'reports.columns.bank', type: 'text', printWidth: 1.7 },
    { key: 'dueDate', labelKey: 'reports.columns.dueDate', type: 'date', printWidth: 1.3 },
    { key: 'status', labelKey: 'reports.columns.status', type: 'text', printWidth: 1.1 },
    { key: 'amount', labelKey: 'reports.columns.amount', type: 'money', printHidden: true },
    { key: 'inflow', labelKey: 'reports.columns.inflow', type: 'money', total: true, printWidth: 1.5 },
    { key: 'outflow', labelKey: 'reports.columns.outflow', type: 'money', total: true, printWidth: 1.5 },
  ];
  const rows = [];
  for (const payment of payments || []) {
    if (!isLiveRecord(payment) || !isChequePayment(payment)) continue;
    if (division && division !== 'consolidated' && payment.division !== division) continue;
    if (direction && payment.direction !== direction) continue;
    if (status && (payment.cheque.status || 'pending') !== status) continue;
    const party = partyById.get(payment.partyId);
    const amount = Math.trunc(payment.amount || 0);
    const incoming = payment.direction === 'in';
    rows.push({
      date: payment.date,
      // Arabic face value (the generic renderer prints text as-is) with
      // the code beside it for programmatic readers.
      direction: incoming ? 'وارد' : 'صادر',
      directionCode: incoming ? 'in' : 'out',
      party: party ? party.name : '',
      partyId: payment.partyId,
      division: payment.division,
      number: payment.cheque.number || '',
      bankName: payment.cheque.bankName || '',
      dueDate: payment.cheque.dueDate || '',
      status: chequeStatusLabelKey(payment.cheque.status),
      amount,
      inflow: incoming ? amount : 0,
      outflow: incoming ? 0 : amount,
      paymentId: payment.id,
    });
  }
  rows.sort((a, b) => (a.dueDate === b.dueDate ? 0 : a.dueDate < b.dueDate ? -1 : 1));
  const totals = emptyTotals(columns);
  // One rule everywhere (cheques screen, Excel, this report): the money
  // totals count live cheques only. Bounced/cancelled rows still print
  // for the record, but their amount is not money in hand or owed.
  // totals.amount stays as the legacy live-cheques sum for old readers;
  // it is not a printed column total any more.
  totals.amount = 0;
  for (const row of rows) {
    if (row.status === 'cheque.status.bounced' || row.status === 'cheque.status.cancelled') continue;
    sumInto(totals, row);
  }
  return {
    id: 'cheques', columns, rows, totals,
    meta: { inflowTotal: totals.inflow, outflowTotal: totals.outflow },
  };
}

/**
 * «المبيعات آخر ١٢ شهراً» — NET sales per month, by the same definition as the dashboard
 * card: gross, less discounts, less sale returns (a compensation deducts no
 * revenue under the F-09 policy, only its cost). It used to plot the
 * sum of totals.total, so December read 2,370.49 under a card reading 2,300.49.
 * netSalesByMonth is that same definition in one pass (a sale contributes its
 * total — subtotal less invoice discount — which is gross less both discounts;
 * returns come off), instead of twelve computeProfit calls
 * each rescanning every document and expense. Callers may still pass
 * expenses/docCosts; net sales never read them.
 */
export function monthlyNetSales({ documents, division, months = 12, asOf }) {
  // The caller passes the device's local day; the fallback only keeps the function total.
  const now = new Date(`${asOf || localToday()}T00:00:00Z`);
  const keys = [];
  for (let index = months - 1; index >= 0; index -= 1) {
    const date = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - index, 1));
    keys.push(date.toISOString().slice(0, 7));
  }
  if (!keys.length) return [];
  const lastKey = keys[keys.length - 1];
  const lastDay = new Date(Date.UTC(Number(lastKey.slice(0, 4)), Number(lastKey.slice(5, 7)), 0)).getUTCDate();
  const byMonth = netSalesByMonth(documents, {
    from: `${keys[0]}-01`,
    to: `${lastKey}-${String(lastDay).padStart(2, '0')}`,
  });
  return keys.map((key) => {
    const month = byMonth[key] || { chicks: 0, feed: 0, meds: 0 };
    const value = division === 'consolidated'
      ? month.chicks + month.feed + month.meds
      : (month[division] || 0);
    return { key, value };
  });
}

/** Income statement: one division, or the three side by side plus shared and company net. */
export function incomeStatementReport({ documents, docCosts, expenses, range, division, items }) {
  const profit = computeProfit({ documents, docCosts, expenses, range, items });
  if (division && division !== 'consolidated') {
    // One list, built by incomeStatement() and rendered here. A second hand-built list
    // drifted: it had no «تعويضات» row, so the printed lines added to 2,350.49 under a
    // صافي المبيعات of 2,300.49. The rows below are that function's rows, nothing else.
    const statement = incomeStatement({ division, documents, docCosts, expenses, range, items });
    const columns = [
      { key: 'label', labelKey: 'reports.columns.line', type: 'text' },
      { key: 'amount', labelKey: 'reports.columns.amount', type: 'money', total: false },
    ];
    const rows = statement.rows.map((row) => ({
      key: row.key,
      label: `reports.lines.${row.key}`,
      amount: row.amount,
      strong: Boolean(row.total),
    }));
    return { id: 'income-statement', columns, rows, totals: {}, meta: { basis: 'accrual' } };
  }
  const columns = [
    { key: 'label', labelKey: 'reports.columns.line', type: 'text' },
    ...DIVISION_IDS.map((id) => ({ key: id, labelKey: `divisions.${id}`, type: 'money', total: false })),
    { key: 'total', labelKey: 'reports.columns.total', type: 'money', total: false },
  ];
  const rows = [
    { label: 'reports.lines.netSales', ...pick(profit, 'netSales'), total: profit.netSalesTotal },
    { label: 'reports.lines.cogs', ...pick(profit, 'cogs', -1), total: -profit.cogsTotal },
    { label: 'reports.lines.grossProfit', ...pick(profit, 'grossProfit'), total: profit.grossProfitTotal },
    { label: 'reports.lines.directExpenses', ...pick(profit, 'directExpenses', -1), total: -profit.directExpensesTotal },
    { label: 'reports.lines.divisionProfit', ...pick(profit, 'divisionProfit'), total: profit.divisionProfitTotal, strong: true },
    { label: 'reports.lines.sharedExpenses', chicks: 0, feed: 0, meds: 0, total: -profit.sharedExpenses },
    { label: 'reports.lines.companyNetProfit', chicks: null, feed: null, meds: null, total: profit.companyNetProfit, strong: true },
  ];
  return { id: 'income-statement', columns, rows, totals: {}, meta: { basis: 'accrual' } };
}

function pick(profit, field, sign = 1) {
  const out = {};
  for (const id of DIVISION_IDS) out[id] = profit.divisions[id][field] * sign;
  return out;
}

/** One page: the day's sales, purchases, cash movements and cheque movements. */
export function todaySummaryReport({ documents, payments, accounts, accountBalances, asOf, division, items }) {
  const scope = (row) => !division || division === 'consolidated' || row.division === division || row.division === 'shared';
  const docs = (documents || []).filter((document) => isLiveDocument(document) && scope(document) && document.date === asOf);
  // Payments are NOT date-filtered here: todayFigures checks each kind's own date,
  // and a cheque received last week but cleared today is today's collection.
  const pays = (payments || []).filter((payment) => isLiveRecord(payment) && scope(payment));
  const figures = todayFigures({ documents: docs, payments: pays, asOf });
  let sales = 0;
  let purchases = 0;
  // Applied, not written: a legacy notice beyond its eligible purchases must
  // not send today's purchases negative by the excess. The pool is computed
  // over the whole book up to asOf, not only today's documents — and not
  // beyond asOf either: a stranding return dated after that day must not
  // trim the notice in that day's reading.
  const creditApplied = purchaseCreditApplied({ documents, items, asOf });
  for (const document of docs) {
    const totals = computeDocumentTotals(document);
    if (document.type === 'sale') sales += totals.total;
    if (document.type === 'saleReturn') sales -= totals.total;
    if (document.type === 'purchase') purchases += totals.total;
    if (document.type === 'purchaseReturn') purchases -= totals.total;
    if (document.type === 'purchaseCredit') purchases -= (creditApplied.get(document.id) || { total: 0 }).total;
  }
  // A return today that strands an earlier notice: today's net purchases
  // movement carries the trim, like every other period reading, instead
  // of showing the full refund beside the earlier day's full discount.
  if (asOf) {
    const deltas = purchaseCreditPeriodDelta({ documents, items, from: asOf, to: asOf });
    for (const document of documents || []) {
      if (!isLiveDocument(document) || !scope(document)) continue;
      const delta = deltas.get(document.id);
      if (delta) purchases -= delta.total;
    }
  }
  const columns = [
    { key: 'label', labelKey: 'reports.columns.line', type: 'text' },
    { key: 'amount', labelKey: 'reports.columns.amount', type: 'money', total: false },
  ];
  const rows = [
    { key: 'sales', label: 'reports.lines.salesToday', amount: sales },
    { key: 'purchases', label: 'reports.lines.purchasesToday', amount: purchases },
    { key: 'collected', label: 'reports.lines.collectedToday', amount: figures.collected },
    { key: 'paid', label: 'reports.lines.paidToday', amount: figures.paid },
    { key: 'chequesReceived', label: 'reports.lines.chequesReceivedToday', amount: figures.chequesReceivedToday },
    { key: 'chequesIssued', label: 'reports.lines.chequesIssuedToday', amount: figures.chequesIssuedToday },
    { key: 'chequesClearedIn', label: 'reports.lines.chequesClearedInToday', amount: figures.chequesClearedIn },
    { key: 'chequesClearedOut', label: 'reports.lines.chequesClearedOutToday', amount: figures.chequesClearedOut },
  ];
  if (!division || division === 'consolidated') {
    let treasury = 0;
    for (const account of accounts || []) {
      const entry = accountBalances && accountBalances.accounts ? accountBalances.accounts.get(account.id) : null;
      treasury += entry ? entry.balance : Math.trunc(account.openingBalance || 0);
    }
    rows.push({ key: 'treasury', label: 'reports.lines.treasuryTotal', amount: treasury });
  }
  return { id: 'today-summary', columns, rows, totals: {}, meta: { basis: 'cash', date: asOf } };
}

export function itemsWithoutCostReport({ items, division, itemState }) {
  const columns = [
    { key: 'name', labelKey: 'reports.columns.item', type: 'text' },
    { key: 'baseUnit', labelKey: 'reports.columns.unit', type: 'text' },
    { key: 'tracksStock', labelKey: 'reports.columns.tracksStock', type: 'bool' },
    { key: 'defaultCost', labelKey: 'reports.columns.defaultCost', type: 'money' },
  ];
  const rows = [];
  for (const item of items || []) {
    if (!isLiveRecord(item)) continue;
    if (division && division !== 'consolidated' && item.division !== division) continue;
    if (!itemWithoutCost(item, itemState ? itemState.get(item.id) : null)) continue;
    rows.push({ itemId: item.id, name: itemDisplayName(item), division: item.division, baseUnit: item.baseUnit, tracksStock: item.tracksStock !== false, defaultCost: Math.trunc(item.defaultCost || 0) });
  }
  return { id: 'items-without-cost', columns, rows, totals: {} };
}

export function auditReport({ auditLog, range, division, userNames }) {
  const columns = [
    { key: 'at', labelKey: 'reports.columns.at', type: 'datetime' },
    { key: 'user', labelKey: 'reports.columns.user', type: 'text' },
    { key: 'action', labelKey: 'reports.columns.action', type: 'text' },
    { key: 'entity', labelKey: 'reports.columns.entity', type: 'text' },
    { key: 'summary', labelKey: 'reports.columns.summary', type: 'text' },
  ];
  const rows = [];
  for (const entry of auditLog || []) {
    if (division && division !== 'consolidated' && entry.division && entry.division !== division) continue;
    // Cairo day, not UTC (H8): 00:30 Cairo is still yesterday in UTC.
    if (range && !inRange(cairoDayOf(entry.at), range)) continue;
    const name = userNames && entry.userId ? userNames[entry.userId] : '';
    rows.push({
      at: entry.at,
      user: name || entry.userId,
      action: auditActionLabel(entry.action),
      entity: auditEntityLabel(entry.entity),
      entityId: entry.entityId,
      summary: auditSummaryLabel(entry.summary),
      division: entry.division,
    });
  }
  rows.sort((a, b) => (a.at < b.at ? 1 : -1));
  return { id: 'audit', columns, rows, totals: {} };
}

export function statementReport({ partyId, role, documents, payments, openingBalances, items, options }) {
  const rows = buildStatement({ partyId, role, documents, payments, openingBalances, items }, options || {});
  const columns = [
    { key: 'date', labelKey: 'reports.columns.date', type: 'date' },
    { key: 'number', labelKey: 'reports.columns.number', type: 'text' },
    { key: 'debit', labelKey: 'reports.columns.debit', type: 'money', total: true },
    { key: 'credit', labelKey: 'reports.columns.credit', type: 'money', total: true },
    { key: 'balanceAfter', labelKey: 'reports.columns.balance', type: 'money' },
  ];
  const totals = emptyTotals(columns);
  rows.forEach((row) => sumInto(totals, row));
  return { id: 'statement', columns, rows, totals };
}

/** Documents whose party or item no longer exists are surfaced instead of hidden. */
export function integrityReport({ documents, parties, items }) {
  const partyIds = new Set((parties || []).map((party) => party.id));
  const itemIds = new Set((items || []).map((item) => item.id));
  const rows = [];
  for (const document of documents || []) {
    if (!isLiveDocument(document)) continue;
    if (!partyIds.has(document.partyId)) {
      rows.push({ kind: 'missingParty', documentId: document.id, number: document.number, division: document.division, date: document.date });
    }
    for (const line of document.lines || []) {
      if (!itemIds.has(line.itemId)) {
        rows.push({ kind: 'missingItem', documentId: document.id, number: document.number, division: document.division, date: document.date });
      }
    }
  }
  return { id: 'integrity', columns: [], rows, totals: {} };
}

/**
 * «تاريخ الصنف»: every transaction that ever touched one item, from its first
 * movement, one row per document (historical duplicate lines of the same item
 * in one invoice aggregate into that document's single row). Quantity and unit
 * print as transacted (طن/كيلو/شيكارة), signed by the stock effect; the
 * running balance is always in the base unit so it ties to stock valuation.
 * Expiry months on the lines print on the same row. Totals in meta.summary:
 * purchases, sales and what remains, quantity in base unit plus money.
 */
export function itemHistoryReport({ item, documents, parties, docCosts }) {
  // Print widths are sized (with the smaller item-history print font in
  // reports.js) so every numeric column — above all the last two, expiry and
  // stock balance — fits on the transaction's single line inside the row:
  // «1,000 شيكارة» and the «رصيد المخزون» header both fit the balance column.
  const columns = [
    { key: 'date', labelKey: 'reports.columns.date', type: 'date', printWidth: 1.4 },
    { key: 'docType', printAlign: 'center', labelKey: 'reports.columns.type', type: 'text', printWidth: 1.3 },
    { key: 'number', labelKey: 'reports.columns.number', type: 'text', printWidth: 1.75 },
    { key: 'party', labelKey: 'reports.columns.party', type: 'text', printWidth: 2.6 },
    { key: 'qty3', labelKey: 'reports.columns.qty', type: 'qty', printWidth: 1.7 },
    { key: 'price', labelKey: 'reports.columns.price', type: 'money', printWidth: 1.15 },
    { key: 'total', labelKey: 'reports.columns.total', type: 'money', printWidth: 1.35 },
    { key: 'expiry', printAlign: 'center', labelKey: 'reports.columns.expiryMonth', type: 'text', printWidth: 1.1 },
    { key: 'balanceAfter3', labelKey: 'reports.columns.stockBalance', type: 'qty', unitKey: 'baseUnit', printWidth: 1.71 },
  ];
  if (!item) return { id: 'item-history', columns, rows: [], totals: {}, meta: { summary: [] } };
  const partyById = new Map((parties || []).map((party) => [party.id, party]));
  const rows = [];
  let balance3 = 0;
  const sums = {
    purchase: { qty3: 0, money: 0 },
    sale: { qty3: 0, money: 0 },
    saleReturn: { qty3: 0, money: 0 },
    purchaseReturn: { qty3: 0, money: 0 },
    compensation: { qty3: 0, money: 0 },
    purchaseCredit: { qty3: 0, money: 0 },
  };
  const ordered = sortDocuments((documents || []).filter((document) => document
    && !document.deletedAt && document.status !== 'draft'));
  // Expiry on a sale/compensation line is blank as typed — FEFO decided it
  // in the replay. Read the allocation the replay recorded (docCosts), so
  // the history names the expiry months the goods actually left from.
  const costsByDocument = docCosts || replayStock({ documents: ordered, items: [item] }).docCosts;
  // A discount notice row and its summary count what APPLIED on this item,
  // not the written excess of a legacy notice beyond its eligible purchases.
  const creditApplied = purchaseCreditApplied({ documents, items: [item] });
  for (const document of ordered) {
    const totals = computeDocumentTotals(document);
    const lines = totals.lines.filter((line) => line.itemId === item.id);
    if (!lines.length) continue;
    const effect = STOCK_EFFECT[document.type] || 0;
    const baseQty3 = lines.reduce((sum, line) => sum + toBaseQty3(item, line.qty3 || 0, line.unit), 0);
    const total = document.type === 'purchaseCredit'
      ? lines.reduce((sum, line) => sum
        + (((creditApplied.get(document.id) || { lines: new Map() }).lines.get(line.index)) || 0), 0)
      : lines.reduce((sum, line) => sum + line.netAfterInvoiceDiscount, 0);
    const sameUnit = lines.every((line) => line.unit === lines[0].unit);
    const enteredQty3 = sameUnit
      ? lines.reduce((sum, line) => sum + Math.trunc(line.qty3 || 0), 0)
      : baseQty3;
    const unit = sameUnit ? (lines[0].unit || item.baseUnit) : item.baseUnit;
    // purchaseCredit (إشعار خصم) never moves stock: its quantity prints as
    // «—» and its money is negative (a discount off the supplier), never a
    // positive quantity that looks like stock coming in.
    const sign = effect === 0 ? -1 : effect;
    balance3 += effect * baseQty3;
    if (sums[document.type]) {
      sums[document.type].qty3 += baseQty3;
      sums[document.type].money += total;
    }
    const costLines = costsByDocument && costsByDocument.get(document.id)
      ? costsByDocument.get(document.id).lines : [];
    const allocatedExpiries = [];
    for (const line of lines) {
      const costLine = costLines.find((entry) => entry.index === line.index);
      for (const row of (costLine && costLine.expiryAllocation) || []) {
        if (row.expiry && !allocatedExpiries.includes(row.expiry)) allocatedExpiries.push(row.expiry);
      }
    }
    const expiryValues = allocatedExpiries.length
      ? allocatedExpiries
      : [...new Set(lines.map((line) => line.expiry).filter(Boolean))];
    const expiries = expiryValues
      .map((expiry) => `${String(expiry).slice(5, 7)}/${String(expiry).slice(0, 4)}`);
    const party = partyById.get(document.partyId);
    rows.push({
      date: document.date,
      docType: `reports.itemHistory.types.${document.type}`,
      number: document.number,
      party: party ? party.name : '',
      partyId: document.partyId,
      division: document.division,
      qty3: effect === 0 ? null : sign * enteredQty3,
      unit,
      price: enteredQty3 ? mulDivRoundHalfUp(total, 1000, enteredQty3) : 0,
      total: sign * total,
      expiry: expiries.join('، '),
      balanceAfter3: item.tracksStock === false ? null : balance3,
      baseUnit: item.baseUnit,
    });
  }
  const summary = [
    { labelKey: 'reports.itemHistory.purchases', qty3: sums.purchase.qty3, unit: item.baseUnit, money: sums.purchase.money },
    { labelKey: 'reports.itemHistory.sales', qty3: sums.sale.qty3, unit: item.baseUnit, money: sums.sale.money },
  ];
  if (sums.saleReturn.qty3 || sums.saleReturn.money) {
    summary.push({ labelKey: 'reports.itemHistory.saleReturns', qty3: sums.saleReturn.qty3, unit: item.baseUnit, money: sums.saleReturn.money });
  }
  if (sums.purchaseReturn.qty3 || sums.purchaseReturn.money) {
    summary.push({ labelKey: 'reports.itemHistory.purchaseReturns', qty3: sums.purchaseReturn.qty3, unit: item.baseUnit, money: sums.purchaseReturn.money });
  }
  if (sums.compensation.qty3 || sums.compensation.money) {
    summary.push({ labelKey: 'reports.itemHistory.compensations', qty3: sums.compensation.qty3, unit: item.baseUnit, money: sums.compensation.money });
  }
  if (sums.purchaseCredit.money) summary.push({ labelKey: 'reports.itemHistory.purchaseCredits', qty3: null, unit: item.baseUnit, money: -sums.purchaseCredit.money });
  summary.push({ labelKey: 'reports.itemHistory.remaining', qty3: item.tracksStock === false ? null : balance3, unit: item.baseUnit, money: null });
  return {
    id: 'item-history',
    columns,
    rows,
    totals: {},
    meta: { itemId: item.id, itemName: itemDisplayName(item), summary },
  };
}

/**
 * «تقرير ملخص مشتريات المورد»: one row per item bought from ONE supplier in
 * the period — net quantity (purchases minus purchase returns) and net money
 * (after line/invoice discounts, returns and applied discount notices), with
 * the grand money total at the bottom. The client reads it for the annual
 * volume discount: how many tons/sacks/kilos exactly, and for how much.
 * Feed quantities print in all three units from the same net base quantity;
 * other divisions keep their base unit and the ton/kilo cells stay «—».
 */
export function supplierPurchasesSummaryReport({ supplier, items, documents, range, division }) {
  const columns = [
    { key: 'name', labelKey: 'reports.columns.item', type: 'text', printWidth: 2.5 },
    { key: 'qty3', labelKey: 'reports.columns.netQty', type: 'qty', unitKey: 'unit', printWidth: 1.7 },
    { key: 'tonQty3', labelKey: 'reports.columns.tonQty', type: 'qty', unitKey: 'tonUnit', printWidth: 1.4 },
    { key: 'kiloQty3', labelKey: 'reports.columns.kiloQty', type: 'qty', unitKey: 'kiloUnit', printWidth: 1.5 },
    // Wide enough for the full «إجمالي الفلوس الصافي» header on one printed
    // line — at 1.9 it ran past the page edge in the PDF sample.
    { key: 'money', labelKey: 'reports.columns.netMoney', type: 'money', total: true, printWidth: 2.45 },
  ];
  const empty = {
    id: 'supplier-purchases', columns, rows: [], totals: { money: 0 },
    meta: { supplierId: supplier ? supplier.id : '', supplierName: supplier ? supplier.name : '', subjectName: supplier ? supplier.name : '' },
  };
  if (!supplier) return empty;
  const itemById = new Map((items || []).map((item) => [item.id, item]));
  const byItem = new Map();
  const rowFor = (item) => {
    if (!byItem.has(item.id)) {
      byItem.set(item.id, {
        itemId: item.id, name: itemDisplayName(item), division: item.division,
        unit: item.baseUnit, tonUnit: 'طن', kiloUnit: 'كيلو', qty3: 0, money: 0,
      });
    }
    return byItem.get(item.id);
  };
  // Historical period, as in item/party profitability: a notice counts at
  // what applied as of the period end, before a later return stranded it.
  const creditApplied = purchaseCreditApplied({
    documents, items, asOf: range && range.to ? range.to : undefined,
  });
  for (const document of documents || []) {
    if (!document || document.deletedAt || document.status === 'draft') continue;
    if (document.partyId !== supplier.id) continue;
    if (division && division !== 'consolidated' && document.division !== division) continue;
    if (!inRange(document.date, range)) continue;
    const sign = document.type === 'purchase' ? 1
      : document.type === 'purchaseReturn' ? -1
        : document.type === 'purchaseCredit' ? 0 : null;
    if (sign === null) continue;
    for (const line of computeDocumentTotals(document).lines) {
      const item = itemById.get(line.itemId);
      if (!item) continue;
      const row = rowFor(item);
      if (document.type === 'purchaseCredit') {
        // Applied discount notice: money off, no quantity moves.
        const applied = ((creditApplied.get(document.id) || { lines: new Map() }).lines.get(line.index)) || 0;
        row.money -= applied;
        continue;
      }
      row.qty3 += sign * toBaseQty3(item, line.qty3 || 0, line.unit);
      row.money += sign * line.netAfterInvoiceDiscount;
    }
  }
  // The stranding correction, as in division profit: a return in this
  // period trimming an earlier notice books the trim here (money back up
  // by the trimmed discount), so January keeps its 800 and February reads
  // -800 instead of both periods overshooting the whole book. A later
  // purchase un-stranding one reverses symmetrically.
  if (range && range.from) {
    const deltas = purchaseCreditPeriodDelta({ documents, items, from: range.from, to: range.to });
    for (const document of documents || []) {
      if (!document || document.partyId !== supplier.id) continue;
      if (division && division !== 'consolidated' && document.division !== division) continue;
      const delta = deltas.get(document.id);
      if (!delta) continue;
      for (const line of computeDocumentTotals(document).lines) {
        const change = delta.lines.get(line.index);
        const item = itemById.get(line.itemId);
        if (!change || !item) continue;
        rowFor(item).money -= change.delta;
      }
    }
  }
  const rows = [...byItem.values()]
    .filter((row) => row.qty3 !== 0 || row.money !== 0)
    .map((row) => {
      const item = itemById.get(row.itemId);
      const feed = item && item.division === 'feed';
      return {
        ...row,
        tonQty3: feed && unitFactor(item, 'طن') ? fromBaseQty3(item, row.qty3, 'طن') : null,
        kiloQty3: feed && unitFactor(item, 'كيلو') ? fromBaseQty3(item, row.qty3, 'كيلو') : null,
      };
    })
    .sort((a, b) => b.money - a.money || a.name.localeCompare(b.name));
  return {
    id: 'supplier-purchases',
    columns,
    rows,
    totals: { money: rows.reduce((sum, row) => sum + row.money, 0) },
    meta: { supplierId: supplier.id, supplierName: supplier.name, subjectName: supplier.name },
  };
}

/**
 * Default period for the supplier purchases summary: from the first purchase
 * ever booked from this supplier (in scope) until today — the client reads
 * the whole relationship for the annual discount, then narrows it himself.
 */
export function supplierPurchasesDefaultRange({ documents, supplierId, division, today }) {
  let first = '';
  for (const document of documents || []) {
    if (!document || document.deletedAt || document.status === 'draft') continue;
    if (document.type !== 'purchase' || document.partyId !== supplierId) continue;
    if (division && division !== 'consolidated' && document.division !== division) continue;
    if (document.date && (!first || document.date < first)) first = document.date;
  }
  // A future-dated first purchase must not invert the range (from after to
  // showed zero rows): the period then runs to that purchase itself.
  return { from: first || today, to: first && first > today ? first : today };
}

export const REPORT_TYPES = [
  'todaySummary',
  'sales',
  'purchases',
  'supplierPurchases',
  'itemProfitability',
  'customerProfitability',
  'supplierProfitability',
  'customerAging',
  'supplierAging',
  'supplierDues',
  'treasury',
  'expenses',
  'stockValuation',
  'itemHistory',
  'slowMoving',
  'nearExpiry',
  'itemsWithoutCost',
  'incomeStatement',
  'cheques',
  'audit',
];

export function reportAllowedForDivision(reportId, division) {
  if (reportId === 'nearExpiry') return division === 'meds' || division === 'consolidated';
  if (reportId === 'treasury') return division === 'consolidated';
  if (reportId === 'audit') return true;
  return true;
}

export function roleForDocumentType(type) {
  return DOCUMENT_TYPE_ROLE[type] || 'customer';
}

export function divisionsInScope(division) {
  return division && division !== 'consolidated' ? [division] : DIVISION_IDS.slice();
}
