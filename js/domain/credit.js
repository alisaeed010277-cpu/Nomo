// Credit terms: default credit days, per-party overrides, invoice due dates, and the
// overdue lists the dashboards and reports read.
//
// Owner's rules (brief 3.2): customers 35 days, suppliers 30 days, both editable in
// settings under المجمّع; a party may override with parties.creditDays; every invoice
// keeps its own editable dueDate (his 40-day exceptions). An open amount is overdue
// when today > dueDate, and the FIFO in ledger.js decides which invoices are still open.

import { computeAging, computeOverdueList, computeSupplierDues } from './ledger.js';

export const DEFAULT_CREDIT_DAYS = { customer: 35, supplier: 30 };

function toPositiveInt(value) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : null;
}

/**
 * Credit days for a party: the party's own value, else the settings default,
 * else 35/30. One named exception (Sara, 2027-01-02): a FEED supplier's
 * purchase invoice is due 35 days after its date automatically, whatever
 * the general supplier default says — feed terms are 35 at her office. A
 * feed supplier with his own agreed days on his card still keeps them, and
 * no other division or role is touched.
 */
export function creditDaysFor(party, role, settings, division) {
  const own = toPositiveInt(party && party.creditDays);
  if (own) return own;
  if (role === 'supplier' && (division || (party && party.division)) === 'feed') return 35;
  const privateSettings = (settings && settings.private) || settings || {};
  const fromSettings = toPositiveInt(role === 'supplier' ? privateSettings.creditDaysSupplier : privateSettings.creditDaysCustomer);
  if (fromSettings) return fromSettings;
  return role === 'supplier' ? DEFAULT_CREDIT_DAYS.supplier : DEFAULT_CREDIT_DAYS.customer;
}

/** ISO date + N days. */
export function dueDateFor(isoDate, days) {
  const base = new Date(`${String(isoDate || '').slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(base.getTime())) return '';
  base.setUTCDate(base.getUTCDate() + Math.trunc(days || 0));
  return base.toISOString().slice(0, 10);
}

/** Customers with an open invoice past its due date, biggest first. */
export function overdueCustomers(dataset, asOf, options = {}, division) {
  return computeOverdueList({
    parties: dataset.parties,
    documents: dataset.documents,
    payments: dataset.payments,
    openingBalances: dataset.openingBalances,
    items: dataset.items,
    role: 'customer',
    asOf,
    division,
  }, options);
}

/** Supplier invoices due within 7 days (or overdue). */
export function supplierDues(dataset, asOf, withinDays = 7, options = {}, division) {
  return computeSupplierDues({
    parties: dataset.parties,
    documents: dataset.documents,
    payments: dataset.payments,
    openingBalances: dataset.openingBalances,
    items: dataset.items,
    asOf,
    withinDays,
    division,
  }, options);
}

/** One party's aging, with the cheque setting applied. */
export function partyAging(dataset, partyId, role, asOf, options = {}) {
  const party = (dataset.parties || []).find((row) => row.id === partyId);
  return computeAging({
    partyId,
    role,
    documents: dataset.documents,
    payments: dataset.payments,
    openingBalances: dataset.openingBalances,
    items: dataset.items,
    asOf,
    partyDivision: party && party.division,
  }, options);
}
