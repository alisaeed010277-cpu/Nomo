// 3.3.8: live-check display/report defects. Totals were right; ordering,
// labels and one shared-expense definition were not.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildStatement, computeAccountBalances } from '../js/domain/ledger.js';
import {
  supplierDuesReport, treasuryMovementReport, expensesByCategoryReport, incomeStatementReport,
} from '../js/domain/reports.js';
import { csvCell, exportText } from '../js/docs/csv.js';
import { statementSheet } from '../js/docs/xlsx.js';
import { buildStatementPlan } from '../js/docs/documents.js';
import { createFakeIndexedDB } from './fixtures/fake-idb.mjs';
import { openDatabase, createDbAccess, SYNCED_STORES, SCHEMA_VERSION } from '../js/db.js';
import { createAppStore } from '../js/store.js';
import { buildBackupFile, importBackup } from '../js/backup.js';

const line = (unitPrice) => [{ itemId: 'i1', qty3: 1000, unit: 'k', unitPrice, discountType: 'amount', discountValue: 0 }];
const doc = (overrides) => ({
  deletedAt: null, status: 'posted', division: 'feed', partyId: 'p1', paidNow: 0, lines: line(10000), ...overrides,
});

test('supplier dues days count from asOf, not the due day-of-month', () => {
  const parties = [{ id: 'p1', name: 'مورد', division: 'feed', isSupplier: true, isCustomer: false }];
  const documents = [
    doc({ id: 'a', type: 'purchase', date: '2026-12-20', dueDate: '2027-01-19', number: 'P1' }),
    doc({ id: 'b', type: 'purchase', date: '2026-12-21', dueDate: '2027-01-20', number: 'P2' }),
  ];
  const report = supplierDuesReport({
    parties, documents, payments: [], openingBalances: [], asOf: '2026-12-21', division: 'feed',
  });
  assert.deepEqual(report.rows.map((row) => row.days), [29, 30]);
});

test('reports view never passes a future period-end as asOf', () => {
  const source = readFileSync(new URL('../js/ui/views/reports.js', import.meta.url), 'utf8');
  assert.match(source, /const asOf = r\.to && r\.to < today\(\) \? r\.to : today\(\);/);
});

test('statement same-day rows follow creation order, running balance sequential', () => {
  // Ids deliberately reverse creation order: the old refId sort scrambled this.
  const documents = [
    doc({ id: 'zzz', type: 'sale', date: '2026-12-21', createdAt: '2026-12-21T08:00:00Z', number: 'S1', paidNow: 4000 }),
    doc({ id: 'aaa', type: 'saleReturn', date: '2026-12-21', createdAt: '2026-12-21T09:00:00Z', number: 'R1', lines: line(5000), paidNow: 2000 }),
  ];
  const payments = [{
    id: 'mmm', partyId: 'p1', role: 'customer', direction: 'in', amount: 1000, discount: 0,
    date: '2026-12-21', createdAt: '2026-12-21T10:00:00Z',
  }];
  const rows = buildStatement({ partyId: 'p1', role: 'customer', documents, payments, openingBalances: [] });
  assert.deepEqual(rows.map((row) => row.balanceAfter), [10000, 6000, 1000, 3000, 2000]);
  assert.deepEqual(rows.map((row) => row.label), ['sale', 'paidNow', 'saleReturn', 'refundPaid', 'collection']);
});

test('statement totals are one definition in print plan and Excel, refund included', () => {
  const movements = [
    { date: '2026-12-21', label: 'بيع', reference: 'S1', kind: 'sale', debit: 10000, credit: 0, balance: 10000 },
    { date: '2026-12-21', label: 'مرتجع', reference: 'R1', kind: 'saleReturn', debit: 0, credit: 5000, balance: 5000 },
    { date: '2026-12-21', label: 'مسترد', reference: 'R1', kind: 'paidNow', debit: 2000, credit: 0, balance: 7000 },
  ];
  const totals = { debit: 12000, credit: 5000 };
  const sheet = statementSheet({ party: { name: 'عميل' }, movements, opening: 0, closing: 7000, totals });
  assert.equal(sheet.totals[4].value, 120);
  assert.equal(sheet.totals[5].value, 50);
  const plan = buildStatementPlan({
    party: { name: 'عميل', isCustomer: true }, movements, settings: { public: {} },
    period: '', opening: 0, closing: 7000, totals,
  });
  // 3.3.18 reference cards: invoices 100, paid/refunded 20, returns 50, due 70;
  // Excel keeps the debit/credit totals definition above.
  const text = JSON.stringify(plan);
  assert.match(text, /100\.00/);
  assert.match(text, /70\.00/);
});

test('treasury movements chronological with running balance and Arabic kinds', () => {
  const accounts = [{ id: 'cash', name: 'نقدي', division: 'shared', openingBalance: 1000 }];
  const documents = [
    doc({ id: 'zzz', type: 'sale', date: '2026-12-21', createdAt: '2026-12-21T08:00:00Z', paidNow: 5000, paidAccountId: 'cash' }),
    doc({ id: 'aaa', type: 'purchase', date: '2026-12-21', createdAt: '2026-12-21T09:00:00Z', paidNow: 2000, paidAccountId: 'cash' }),
  ];
  const balances = computeAccountBalances({ accounts, documents, payments: [], transfers: [], expenses: [] });
  assert.deepEqual(
    balances.accounts.get('cash').movements.map((row) => row.balanceAfter),
    [6000, 4000],
  );
  const report = treasuryMovementReport({
    accounts, accountBalances: balances.accounts,
    range: { from: '2026-12-01', to: '2026-12-31' }, division: 'consolidated',
  });
  assert.deepEqual(report.rows.map((row) => row.balanceAfter), [6000, 4000]);
  assert.equal(report.meta.closing, 4000);
  assert.equal(exportText({ key: 'kind' }, 'documentPaid'), 'مدفوع مع فاتورة');
  assert.equal(exportText({ key: 'kind' }, 'chequeIn'), 'شيك محصَّل');
  assert.equal(exportText({ key: 'kind' }, 'expense'), 'مصروف');
});

test('division expense-by-category equals income-statement direct expenses', () => {
  const expenses = [
    { id: 'e1', scope: 'feed', category: 'نقل', amount: 12345, date: '2026-12-21' },
    { id: 'e2', scope: 'feed', category: 'أخرى', amount: 2525, date: '2026-12-20' },
    { id: 'e3', scope: 'shared', category: 'إيجار', amount: 50, date: '2026-12-20' },
  ];
  const range = { from: '2026-12-01', to: '2026-12-31' };
  const byCategory = expensesByCategoryReport({ expenses, range, division: 'feed' });
  const income = incomeStatementReport({ documents: [], docCosts: new Map(), expenses, range, division: 'feed' });
  const direct = income.rows.find((row) => row.key === 'directExpenses');
  assert.equal(byCategory.totals.amount, 14870);
  assert.equal(-direct.amount, byCategory.totals.amount);
  const consolidated = expensesByCategoryReport({ expenses, range, division: 'consolidated' });
  assert.equal(consolidated.totals.amount, 14920);
});

test('CSV formula injection after spaces or tabs is neutralised', () => {
  for (const value of ['=2+2', ' =2+2', '\t=2+2', '  +2+2', '\t@SUM(A1)', ' -2+2']) {
    assert.match(csvCell({ type: 'text' }, value), /^"'/, value);
  }
  assert.equal(csvCell({ type: 'text' }, 'علف'), '"علف"');
});

test('audit datetime renders device-local, not UTC', async () => {
  process.env.TZ = 'Africa/Cairo';
  const { dateTime } = await import('../js/ui/format.js');
  assert.equal(dateTime('2026-12-21T08:34:00Z'), '21/12/2026 10:34');
});

test('alerts carry quantities and the document form clears old errors', () => {
  const dashboard = readFileSync(new URL('../js/ui/views/dashboard.js', import.meta.url), 'utf8');
  assert.match(dashboard, /alerts\.nearExpiry.*qty\(row\.qty3/);
  assert.match(dashboard, /alerts\.chicksLeft.*qty\(row\.qty3/);
  const documents = readFileSync(new URL('../js/ui/views/documents.js', import.meta.url), 'utf8');
  assert.match(documents, /querySelectorAll\('\.inline-error, \.error-list'\)\.forEach\(\(node\) => node\.remove\(\)\)/);
  const reports = readFileSync(new URL('../js/ui/views/reports.js', import.meta.url), 'utf8');
  assert.match(reports, /navigate\(division, 'integrity'\)/);
});

test('mergeOnly restore does not resurrect a record deleted after the backup', async () => {
  const factory = createFakeIndexedDB();
  const raw = await openDatabase({ factory, name: 'merge-tombstone' });
  const db = createDbAccess(raw);
  const store = createAppStore({ db, deviceId: 'dev-1', userId: 'owner-1' });
  await store.ensureMeta();
  const party = await store.create('parties', {
    division: 'feed', name: 'عميل سيحذف', isCustomer: true, isSupplier: false,
  });
  const snapshot = {};
  for (const storeName of SYNCED_STORES) snapshot[storeName] = await db.getAll(storeName);
  snapshot.parties = snapshot.parties.map((row) => (row.id === party.id
    ? { ...row, updatedAt: '2026-12-20T00:00:00.000Z' } : row));
  const file = buildBackupFile({
    data: snapshot, createdAt: '2026-12-20T00:00:00.000Z', schemaVersion: SCHEMA_VERSION,
  });
  // Delete after the backup: tombstone stamped later than the backup copy.
  const current = (await db.getAll('parties')).find((row) => row.id === party.id);
  await db.put('parties', { ...current, deletedAt: '2026-12-21T00:00:00.000Z', updatedAt: '2026-12-21T00:00:00.000Z' });
  store.invalidate();
  const result = await importBackup({
    dbAccess: db, store, backupDatabase: null,
    parsed: JSON.parse(JSON.stringify(file)),
    userId: 'owner-1', deviceId: 'dev-1', mergeOnly: true,
    clock: () => '2026-12-21T10:00:00.000Z',
  });
  assert.equal(result.ok, true);
  const after = (await db.getAll('parties')).find((row) => row.id === party.id);
  assert.equal(after.deletedAt, '2026-12-21T00:00:00.000Z');
  const outbox = await db.getAll('outbox');
  assert.equal(outbox.some((row) => row.entityId === party.id && row.op === 'put'
    && row.updatedAt === '2026-12-21T10:00:00.000Z'), false);
});
