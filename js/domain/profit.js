// Profit figures. Always derived from documents and expenses, never stored.
// Accrual basis for profit, cash basis for treasury (see reports.js).
//
// M3 profit model (the allocation idea is gone; js/domain/allocation.js stays on disk
// but is imported by no screen, and no allocationPolicies row is read here):
//   netSales(division)      = sales - invoice discounts - sale returns
//   grossProfit(division)   = netSales - COGS
//   divisionProfit(division)= grossProfit - direct expenses of that division
//   companyNetProfit        = sum of the three divisionProfit values - shared expenses
// Shared expenses live only under المجمّع; a division holds only its own direct expenses.

import { DIVISION_IDS } from '../config/divisions.js';
import {
  computeDocumentTotals, purchaseCreditApplied, purchaseCreditCogsShare, purchaseCreditPeriodDelta,
  isLiveDocument, isLiveRecord,
} from './ledger.js';

export function inRange(date, range) {
  if (!range) return true;
  const value = String(date || '');
  if (range.from && value < range.from) return false;
  if (range.to && value > range.to) return false;
  return true;
}

export function filterByRange(records, range, dateField = 'date') {
  return (records || []).filter((record) => inRange(record[dateField], range));
}

/** Revenue, cost of goods sold, direct expenses and division profit for one period. */
export function computeDivisionRevenue({ division, documents, docCosts, expenses, range, items }) {
  let sales = 0;
  let discounts = 0;
  let saleReturns = 0;
  let compensations = 0;
  let compensationCost = 0;
  let purchases = 0;
  let purchaseReturnGain = 0;
  let purchaseCreditPeriodCorrection = 0;
  let cogs = 0;
  // A period ending before a purchase return that strands a legacy notice
  // reads the notice at what applied AS OF the period end: the final-net
  // cap in docCosts belongs to the whole book, and booking it into the
  // earlier period understated that period's discount (and its COGS share)
  // by the stranded excess. No period end = the whole book, final cap.
  // Items ride along so a notice on a missing item applies 0 here exactly
  // as it does on the supplier balance/summary, which always pass them.
  const creditAppliedAsOf = range && range.to
    ? purchaseCreditApplied({ documents, items, asOf: range.to })
    : null;
  const itemById = new Map((items || []).map((item) => [item && item.id, item]));
  for (const document of documents || []) {
    if (!isLiveDocument(document)) continue;
    if (document.division !== division) continue;
    if (!inRange(document.date, range)) continue;
    const totals = computeDocumentTotals(document);
    const costEntry = docCosts && docCosts.get(document.id) ? docCosts.get(document.id) : null;
    const cost = costEntry ? costEntry.totalCost : 0;
    if (document.type === 'sale') {
      // `sales` is the GROSS line value, before any discount: the income statement prints
      // sales, then discounts as a negative line, then net sales, and the three have to
      // add up. Totals.total is already net of the invoice discount, so adding it here and
      // subtracting discounts below took the discount off twice — the dashboard showed
      // 2,230.98 of net sales where the month's own report totalled 2,370.49 net.
      sales += totals.subtotal + totals.lineDiscountTotal;
      discounts += totals.discountTotal;
      cogs += cost;
    } else if (document.type === 'saleReturn') {
      saleReturns += totals.total;
      cogs -= cost;
      // Shortfall variance the return settled (C4) books to COGS here.
      cogs += costEntry ? Math.trunc(costEntry.cogsAdjustment || 0) : 0;
    } else if (document.type === 'compensation') {
      // COMPENSATION POLICY — proposed, pending Ali's approval (F-09):
      // free goods out of stock earn no sale revenue, so nothing is deducted
      // from net sales; only their cost is charged (written 100, cost 70 ->
      // profit effect -70). The written total stays in `compensations` as
      // information, its cost in `compensationCost` (already inside cogs),
      // and item/party profitability read the same -cost. Hidden from the
      // menus until Ali approves this policy.
      compensations += totals.total;
      compensationCost += cost;
      cogs += cost;
    } else if (document.type === 'purchase') {
      purchases += totals.total;
      // Covering a negative shelf at a new price: the difference from
      // what the earlier sale charged is COGS in the purchase period
      // (C4), never wiped from stock value.
      cogs += costEntry ? Math.trunc(costEntry.cogsAdjustment || 0) : 0;
    } else if (document.type === 'purchaseCredit') {
      // Net purchases fall by the APPLIED discount only: a legacy notice
      // beyond its eligible purchases (or stranded by a later return in old
      // data) must not invent a benefit in the figures. Without docCosts
      // there is no applied figure, so the written total stands. In a
      // period with an end date the applied amount is the as-of-period-end
      // cap (creditAppliedAsOf above), re-split into its COGS share at that
      // amount from the basis the replay recorded.
      if (costEntry && creditAppliedAsOf) {
        const asOfEntry = creditAppliedAsOf.get(document.id);
        for (const line of costEntry.lines) {
          const applied = asOfEntry ? (asOfEntry.lines.get(line.index) || 0) : (line.creditApplied || 0);
          purchases -= applied;
          cogs -= purchaseCreditCogsShare(line, applied);
        }
      } else {
        const applied = costEntry
          ? costEntry.lines.reduce((sum, line) => sum + (line.creditApplied || 0), 0)
          : totals.total;
        purchases -= applied;
        // cost is the negative COGS share of the applied discount (the rest
        // lowered stock value in the replay), so this raises gross profit by
        // exactly the share for goods already sold — all of it for an item
        // that does not track stock.
        cogs += cost;
      }
    } else if (document.type === 'purchaseReturn') {
      // Net purchases: the dashboard card sits beside net sales, so a purchase
      // return must come off it instead of leaving the gross figure standing.
      purchases -= totals.total;
      // Returning goods for more than the cost they leave stock at is a gain
      // (for less, a loss): it belongs in profit, through COGS, in the
      // return's own period. Buy 10 @ 100, return 4 @ 120: the 80.00 gain
      // used to vanish — stock fell by the 400.00 cost, purchases by the
      // 480.00 refund, and profit saw neither. Only when the replay cost is
      // known; without docCosts there is no honest gain to book.
      if (costEntry) {
        // An untracked item (tracksStock === false) held no stock, so its
        // return gains nothing (H1) — per line, so a mixed invoice only
        // books the tracked lines' gain. The replay already costs an
        // untracked return at its refund; this guards docCosts built
        // any other way when items are known.
        let gain = totals.total - cost;
        if (items) {
          gain = 0;
          for (const line of totals.lines) {
            const item = itemById.get(line.itemId);
            if (item && item.tracksStock === false) continue;
            const costLine = costEntry.lines.find((entry) => entry.index === line.index);
            gain += line.netAfterInvoiceDiscount - (costLine ? costLine.costPiasters : 0);
          }
        }
        purchaseReturnGain += gain;
        cogs -= gain;
      }
    }
  }
  // The stranding correction, in the period where it happens: a return in
  // THIS period that trims a notice from an earlier period reverses the
  // excess discount here — purchases rise by the trim and COGS by its COGS
  // share (re-split at the before/end applied amounts, like the historical
  // reading above) — instead of leaving the earlier period's full discount
  // standing beside this period's full refund, which summed the two
  // periods past the whole book by the trim. A later purchase un-stranding
  // a notice reverses symmetrically (negative correction). Only with
  // docCosts: without the replay there is no applied figure or split basis
  // to correct against, and the written totals above stand as before.
  if (range && range.from && docCosts) {
    const deltas = purchaseCreditPeriodDelta({ documents, items, from: range.from, to: range.to });
    for (const document of documents || []) {
      if (!isLiveDocument(document) || document.division !== division) continue;
      const delta = deltas.get(document.id);
      if (!delta) continue;
      const costEntry = docCosts.get(document.id);
      if (!costEntry) continue;
      // Only lines the replay actually costed can carry a correction: a
      // notice line on a missing item has no cost line and applied 0 in
      // every reading, so its phantom trim must not book here even when a
      // caller did not pass items.
      let deltaTotal = 0;
      for (const [index, change] of delta.lines) {
        const costLine = costEntry.lines.find((entry) => entry.index === index);
        if (!costLine) continue;
        deltaTotal += change.delta;
        cogs -= purchaseCreditCogsShare(costLine, change.end)
          - purchaseCreditCogsShare(costLine, change.before);
      }
      purchases -= deltaTotal;
      purchaseCreditPeriodCorrection -= deltaTotal;
    }
  }
  let directExpenses = 0;
  for (const expense of expenses || []) {
    if (!isLiveRecord(expense) || expense.scope !== division) continue;
    if (!inRange(expense.date, range)) continue;
    directExpenses += Math.trunc(expense.amount || 0);
  }
  const netSales = sales - discounts - saleReturns;
  const grossProfit = netSales - cogs;
  const divisionProfit = grossProfit - directExpenses;
  return {
    division,
    sales,
    discounts,
    saleReturns,
    compensations,
    compensationCost,
    purchases,
    purchaseReturnGain,
    // The purchases-side stranding correction booked in this period
    // (positive = an earlier notice was trimmed here); already inside
    // purchases and, by its COGS share, inside cogs.
    purchaseCreditPeriodCorrection,
    netSales,
    cogs,
    grossProfit,
    directExpenses,
    divisionProfit,
    // kept under its old name so older callers keep working
    contributionMargin: divisionProfit,
  };
}

/** Net sales per division per month, computed from documents. */
export function netSalesByMonth(documents, range) {
  const out = {};
  for (const document of documents || []) {
    if (!isLiveDocument(document) || !DIVISION_IDS.includes(document.division)) continue;
    if (!inRange(document.date, range)) continue;
    const month = String(document.date || '').slice(0, 7);
    if (!out[month]) out[month] = { chicks: 0, feed: 0, meds: 0 };
    if (document.type === 'sale') {
      const totals = computeDocumentTotals(document);
      out[month][document.division] += totals.total;
    } else if (document.type === 'saleReturn') {
      // A compensation deducts no revenue (see the F-09 policy above), so
      // monthly net sales matches computeDivisionRevenue exactly.
      const totals = computeDocumentTotals(document);
      out[month][document.division] -= totals.total;
    }
  }
  return out;
}

/** Full profit picture for a period: every division plus the company. */
export function computeProfit({ documents, docCosts, expenses, range, items }) {
  const divisions = {};
  for (const division of DIVISION_IDS) {
    divisions[division] = computeDivisionRevenue({ division, documents, docCosts, expenses, range, items });
  }
  const periodExpenses = filterByRange(expenses, range);
  const sharedExpenses = periodExpenses
    .filter((expense) => isLiveRecord(expense) && expense.scope === 'shared')
    .reduce((sum, expense) => sum + Math.trunc(expense.amount || 0), 0);
  const divisionProfitTotal = DIVISION_IDS.reduce((sum, division) => sum + divisions[division].divisionProfit, 0);
  const directExpensesTotal = DIVISION_IDS.reduce((sum, division) => sum + divisions[division].directExpenses, 0);
  return {
    range,
    divisions,
    sharedExpenses,
    directExpensesTotal,
    divisionProfitTotal,
    contributionTotal: divisionProfitTotal,
    companyNetProfit: divisionProfitTotal - sharedExpenses,
    salesTotal: DIVISION_IDS.reduce((sum, division) => sum + divisions[division].sales, 0),
    netSalesTotal: DIVISION_IDS.reduce((sum, division) => sum + divisions[division].netSales, 0),
    cogsTotal: DIVISION_IDS.reduce((sum, division) => sum + divisions[division].cogs, 0),
    grossProfitTotal: DIVISION_IDS.reduce((sum, division) => sum + divisions[division].grossProfit, 0),
  };
}

/** True when the profit identity holds: sum of division profits minus shared = company net. */
export function profitIdentityHolds(profit) {
  const sum = DIVISION_IDS.reduce((acc, division) => acc + profit.divisions[division].divisionProfit, 0);
  return sum - profit.sharedExpenses === profit.companyNetProfit;
}

/** Income statement for one division. */
export function incomeStatement({ division, documents, docCosts, expenses, range, items }) {
  const profit = computeProfit({ documents, docCosts, expenses, range, items });
  const figures = profit.divisions[division];
  const rows = [
    { key: 'sales', amount: figures.sales },
    { key: 'discounts', amount: -figures.discounts },
    { key: 'saleReturns', amount: -figures.saleReturns },
    { key: 'netSales', amount: figures.netSales, total: true },
    // The compensation line is its COST (F-09 policy), printed separately
    // from the rest of COGS so the charge is visible and the lines add up:
    // netSales - compensationCost - (cogs - compensationCost) = grossProfit.
    { key: 'compensations', amount: -figures.compensationCost },
    { key: 'cogs', amount: -(figures.cogs - figures.compensationCost) },
    { key: 'grossProfit', amount: figures.grossProfit, total: true },
    { key: 'directExpenses', amount: -figures.directExpenses },
    { key: 'divisionProfit', amount: figures.divisionProfit, total: true },
  ];
  return { division, rows, divisionProfit: figures.divisionProfit };
}

/** Consolidated income statement: the three divisions side by side, shared, company net. */
export function companyIncomeStatement({ documents, docCosts, expenses, range, items }) {
  const profit = computeProfit({ documents, docCosts, expenses, range, items });
  return {
    range,
    divisions: DIVISION_IDS.map((division) => ({
      division,
      netSales: profit.divisions[division].netSales,
      cogs: profit.divisions[division].cogs,
      grossProfit: profit.divisions[division].grossProfit,
      directExpenses: profit.divisions[division].directExpenses,
      divisionProfit: profit.divisions[division].divisionProfit,
    })),
    netSalesTotal: profit.netSalesTotal,
    cogsTotal: profit.cogsTotal,
    grossProfitTotal: profit.grossProfitTotal,
    directExpensesTotal: profit.directExpensesTotal,
    divisionProfitTotal: profit.divisionProfitTotal,
    sharedExpenses: profit.sharedExpenses,
    companyNetProfit: profit.companyNetProfit,
  };
}
