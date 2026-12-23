// 3.3.15 UI group: the external-audit UI items — devices crash, disabled-account
// treasury total, blocked-screen branches, voucher division choice, cheque
// totals/clearing/action date, launcher alert performance shape, merged company
// card, delete routing, report export/period bar, PWA icons, threshold error,
// recurring templates, stable sorts, userNames in meta, pairing username.
// Static source checks plus two logical ones (launcher counts, account totals),
// because the views themselves need a browser DOM to render.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { hasKey } from '../js/i18n/ar.js';
import { accountTotals } from '../js/domain/treasury.js';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const users = read('js/ui/views/users.js');
const accounts = read('js/ui/views/accounts.js');
const login = read('js/ui/views/login.js');
const payments = read('js/ui/views/payments.js');
const cheques = read('js/ui/views/cheques.js');
const launcher = read('js/ui/views/launcher.js');
const settings = read('js/ui/views/settings.js');
const reports = read('js/ui/views/reports.js');
const expenses = read('js/ui/views/expenses.js');
const documents = read('js/ui/views/documents.js');
const sheet = read('js/ui/sheet.js');
const sw = read('sw.js');

test('4.1 users view imports listRow (devices sheet no longer crashes)', () => {
  assert.match(users, /import \{[^}]*\blistRow\b[^}]*\} from '\.\.\/components\.js';/);
  assert.match(users, /listRow\(\{/);
});

test('2.7 userNames is cached in meta, never saved into settings', () => {
  assert.match(users, /setMeta\('userNames', names\)/);
  assert.doesNotMatch(users, /saveSettings\('private', \{ userNames/);
  // both readers merge meta over any legacy settings copy
  for (const source of [documents, reports]) {
    assert.match(source, /getMeta\('userNames', null\)/);
    assert.match(source, /settings\.private\.userNames/);
  }
});

test('1.3 treasury total is computed over ALL accounts, disabled-with-balance shown badged', () => {
  assert.match(accounts, /accountTotals\(derived\.accountBalances, dataset\.accounts\)/);
  assert.match(accounts, /disabledWithBalance/);
  assert.match(accounts, /accounts\.disabledBadge/);
  // the domain rule the screen now honours: 100 active + 777 disabled = 877
  const balances = {
    accounts: new Map([
      ['a1', { balance: 10000 }],
      ['a2', { balance: 77700 }],
      ['a3', { balance: 0 }],
    ]),
  };
  const totals = accountTotals(balances, [
    { id: 'a1', name: 'أ', kind: 'cash', active: true },
    { id: 'a2', name: 'ب', kind: 'bank', active: false },
    { id: 'a3', name: 'ج', kind: 'cash', active: false },
  ]);
  assert.equal(totals.total, 87700);
});

test('2.1 blocked screen has protocol/logo branches and restore only for mismatch', () => {
  const start = login.indexOf('export function showBlockedScreen');
  const end = login.indexOf('export function needsLogin');
  const body = login.slice(start, end);
  assert.match(body, /blockedProtocolTitle/);
  assert.match(body, /blockedLogoTitle/);
  assert.match(body, /blockedProtocolAction/);
  assert.match(body, /blockedLogoAction/);
  assert.match(body, /navigate\('consolidated', 'settings'\)/);
  assert.match(body, /location\.reload\(\)/);
  // the dangerous restore action exists exactly once, inside the mismatch branch
  assert.equal(body.split('sync.restoreSource').length - 1, 1);
  assert.ok(body.indexOf("kind === 'workspace-mismatch'") < body.indexOf('sync.restoreSource'));
  assert.ok(body.indexOf("kind === 'protocol'") < body.indexOf("kind === 'workspace-mismatch'"));
});

test('2.7 openPairRedeem keeps the username in the paired session', () => {
  const start = login.indexOf('export function openPairRedeem');
  const body = login.slice(start, login.indexOf('/* ------------------------------------------------------------- login flow */'));
  assert.match(body, /username: response\.user\.username/);
});

test('4.4 a voucher from المجمّع asks for the division instead of defaulting to chicks', () => {
  assert.doesNotMatch(payments, /consolidated' \? 'chicks'/);
  assert.match(payments, /needsDivisionChoice/);
  assert.match(payments, /payments\.chooseDivision/);
  assert.match(payments, /validation\.divisionRequired/);
  assert.match(payments, /division: needsDivisionChoice \? null : division/);
});

test('1.5 cheque tab count and Excel total both exclude bounced and cancelled', () => {
  assert.match(cheques, /const counted = cheques\.filter\(\(payment\) => !\['bounced', 'cancelled'\]\.includes\(payment\.cheque\.status\)\)/);
  assert.match(cheques, /all\.filter\(\(payment\) => !\['bounced', 'cancelled'\]\.includes\(payment\.cheque\.status\)\)/);
});

test('4.3 clearing validates the account before treasury warning and password, button disabled while loading', () => {
  const start = cheques.indexOf('function openClearSheet');
  const body = cheques.slice(start, cheques.indexOf('async function confirmAction'));
  assert.ok(body.indexOf('validation.accountRequired') < body.indexOf('confirmNegativeTreasury'));
  assert.ok(body.indexOf('validation.accountRequired') < body.indexOf('requirePasswordSheet'));
  assert.match(body, /clearButton\.disabled = true/);
  assert.match(body, /clearButton\.disabled = false/);
  assert.match(body, /accountsReady/);
});

test('1.6 bounce/cancel confirmation carries a chosen action date', () => {
  assert.match(cheques, /cheque\.bounceDate/);
  assert.match(cheques, /cheque\.cancelDate/);
  assert.match(cheques, /extraContent: field\(/);
  assert.match(cheques, /saveAction\(ctx, payment, action, \{ date: draft\.date \}/);
  assert.doesNotMatch(cheques, /saveAction\(ctx, payment, action, \{ date: today\(\) \}/);
  // the shared confirm sheet supports the extra field and validates before password
  assert.match(sheet, /extraContent/);
  assert.ok(sheet.indexOf('validate()') < sheet.indexOf('isEditDeletePassword(input.value)'));
});

test('3.1 launcher groups by party once and sums consolidated, no per-tile rescan', () => {
  assert.match(launcher, /export function urgentAlertCounts/);
  assert.match(launcher, /groupByParty\(dataset\.documents\)/);
  assert.match(launcher, /groupByParty\(dataset\.payments\)/);
  assert.match(launcher, /groupByParty\(dataset\.openingBalances\)/);
  assert.match(launcher, /alertCounts = urgentAlertCounts\(dataset, chequeOptions\)/);
  assert.doesNotMatch(launcher, /badge = urgentAlertCount\(dataset, division/);
});

test('3.1 launcher counts: overdue invoices and cheques per division, consolidated is the sum', async () => {
  globalThis.window = globalThis.window || { addEventListener() {} };
  globalThis.document = globalThis.document || { addEventListener() {} };
  const { urgentAlertCounts, urgentAlertCount } = await import('../js/ui/views/launcher.js');
  const day = (offset) => {
    const date = new Date();
    date.setDate(date.getDate() + offset);
    return date.toISOString().slice(0, 10);
  };
  const invoice = (id, type, division, partyId, dueDate) => ({
    id, type, division, partyId, date: day(-30), dueDate, paidNow: 0,
    lines: [{ itemId: 'i1', qty3: 1000, unitPrice: 10000, unit: 'وحدة', index: 0 }],
    invoiceDiscount: { type: 'amount', value: 0 },
  });
  const cheque = (id, division, direction, status, dueDate) => ({
    id, division, direction, partyId: 'c1', role: 'customer', method: 'cheque',
    date: day(-10), amount: 5000, allocations: [],
    cheque: { number: id, bankName: 'بنك', dueDate, status, statusDate: null, clearedAccountId: null },
  });
  const dataset = {
    parties: [
      { id: 'c1', division: 'chicks', isCustomer: true, isSupplier: false },
      { id: 's1', division: 'feed', isCustomer: false, isSupplier: true },
      { id: 'c2', division: 'meds', isCustomer: true, isSupplier: false },
    ],
    documents: [
      invoice('d1', 'sale', 'chicks', 'c1', day(-1)),
      invoice('d2', 'purchase', 'feed', 's1', day(-2)),
      invoice('d3', 'sale', 'meds', 'c2', day(10)),
    ],
    payments: [
      cheque('p1', 'chicks', 'in', 'pending', day(-1)),
      cheque('p2', 'feed', 'out', 'pending', day(-3)),
      cheque('p3', 'meds', 'in', 'cleared', day(-5)),
      cheque('p4', 'meds', 'in', 'pending', day(5)),
    ],
    openingBalances: [],
  };
  const counts = urgentAlertCounts(dataset, {});
  assert.deepEqual(
    { chicks: counts.chicks, feed: counts.feed, meds: counts.meds, consolidated: counts.consolidated },
    { chicks: 2, feed: 2, meds: 0, consolidated: 4 },
  );
  assert.equal(urgentAlertCount(dataset, 'consolidated', {}), 4);
  assert.equal(urgentAlertCount(dataset, 'chicks', {}), 2);
});

test('4.2 settings has one company card, one draft, one unified logo accept', () => {
  assert.equal(settings.split("title: t('settings.companyProfile')").length - 1, 1);
  assert.doesNotMatch(settings, /settings\.business'\)/);
  assert.equal(settings.split('accept:').length - 1, 1);
  assert.match(settings, /accept: 'image\/png,image\/jpeg,image\/webp'/);
  assert.doesNotMatch(settings, /image\/\*/);
  assert.match(settings, /const draftPublic = \{ \.\.\.settings\.public \}/);
  assert.match(settings, /saveSettings\('public', \{ \.\.\.draftPublic \}\)/);
  // every former second-card field survived the merge
  for (const key of ['activity', 'whatsapp', 'commercialRegister', 'taxNumber', 'email',
    'footerNote', 'invoiceTerms', 'signatureReceiver', 'signatureAccountant',
    'homeName', 'homeTagline', 'showInvoiceBalances']) {
    assert.ok(settings.includes(key), key);
  }
});

test('4.7 invalid expiry thresholds show an error and save nothing', () => {
  assert.match(settings, /settings\.expiryThresholdsInvalid/);
  assert.doesNotMatch(settings, /if \(!values\.length\) return;/);
});

test('4.5 deleting a document returns to its own list', () => {
  assert.match(documents, /document\.type === 'purchase' \? 'purchases'/);
  assert.match(documents, /'saleReturn' \|\| document\.type === 'purchaseReturn'\) \? 'returns'/);
});

test('4.6 reports: CSV header escaped, Excel date/bool/user, totals type, canAny, snapshot period bar', () => {
  assert.match(reports, /csvText\(t\(column\.labelKey\)\)/);
  assert.match(reports, /excelDate\(value\)/);
  assert.match(reports, /column\.type === 'bool'/);
  assert.match(reports, /common\.yes/);
  assert.match(reports, /userNames\[value\] \|\| exportText\(column, value, row\)/);
  assert.doesNotMatch(reports, /formatCell\(report\.totals\[column\.key\], 'money'\)/);
  assert.match(reports, /canAny\('viewCostProfit'\)/);
  assert.doesNotMatch(reports, /consolidated' \? 'chicks' : division/);
  assert.match(reports, /SNAPSHOT_REPORTS = \['stockValuation', 'itemsWithoutCost', 'cheques', 'itemHistory'\]/);
  assert.match(reports, /effectivePeriod\(state\.openId\)\.label/);
});

test('4.7 PNG icons are in the service-worker app shell', () => {
  for (const icon of ['./icons/icon.svg', './icons/icon-192.png', './icons/icon-512.png', './icons/icon-maskable-512.png']) {
    assert.ok(sw.includes(`'${icon}'`), icon);
  }
});

test('4.7 recurring templates filter by division and can be edited and deleted', () => {
  assert.match(expenses, /template\.scope === division/);
  assert.match(expenses, /openTemplateSheet\(ctx, \{ division, settings, template \}\)/);
  assert.match(expenses, /store\.update\('recurringExpenseTemplates', template\.id, draft\)/);
  assert.match(expenses, /store\.remove\('recurringExpenseTemplates', template\.id/);
  assert.match(expenses, /expenses\.noTemplatesInDivisionHint/);
});

test('4.7 payments, expenses and cheques sort with createdAt tie-break', () => {
  for (const source of [payments, expenses, cheques]) {
    assert.match(source, /createdAt/);
    assert.match(source, /localeCompare\(String\([ab]\.id/);
  }
});

test('every new i18n key exists', () => {
  for (const key of [
    'sync.blockedProtocolTitle', 'sync.blockedProtocolHint', 'sync.blockedProtocolAction',
    'sync.blockedLogoTitle', 'sync.blockedLogoHint', 'sync.blockedLogoAction', 'sync.blockedDataSafe',
    'accounts.disabledBadge', 'payments.chooseDivision', 'payments.chooseDivisionHint',
    'cheque.bounceDate', 'cheque.cancelDate', 'cheque.accountsLoading',
    'expenses.editTemplate', 'expenses.deleteTemplateTitle', 'expenses.deleteTemplateMessage',
    'expenses.templateDeleted', 'expenses.noTemplatesInDivisionHint',
    'settings.expiryThresholdsInvalid',
  ]) {
    assert.equal(hasKey(key), true, key);
  }
});
