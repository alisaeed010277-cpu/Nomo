// Every UI string must exist in js/i18n/ar.js: no hard-coded Arabic in views.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { t, hasKey, messages } from '../js/i18n/ar.js';

function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    const stat = statSync(path);
    if (stat.isDirectory()) out.push(...walk(path));
    else if (path.endsWith('.js')) out.push(path);
  }
  return out;
}

const files = walk('js').filter((path) => !path.includes('/i18n/'));

test('every literal t() key used in js/ exists', () => {
  const missing = new Set();
  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    const matches = source.matchAll(/\bt\(\s*'([^'\\]+)'/g);
    for (const match of matches) {
      const key = match[1];
      if (!hasKey(key)) missing.add(`${key} (${file})`);
    }
  }
  assert.deepEqual([...missing], []);
});

test('dynamic keys used with template strings exist', () => {
  const dynamic = [];
  for (const division of ['chicks', 'feed', 'meds', 'consolidated', 'shared']) dynamic.push(`divisions.${division}`);
  for (const type of ['sale', 'purchase', 'saleReturn', 'purchaseReturn', 'compensation', 'purchaseCredit']) dynamic.push(`documents.types.${type}`);
  for (const state of ['local', 'synced', 'syncing', 'pending', 'offline', 'error', 'locked']) dynamic.push(`status.${state}`);
  for (const kind of ['collection', 'payment', 'documentPaid', 'expense', 'transferIn', 'transferOut']) dynamic.push(`accounts.kinds.${kind}`);
  for (const method of ['fixedPercent', 'salesShare', 'equal', 'none']) dynamic.push(`allocation.methods.${method}`);
  for (const basis of ['accrual', 'cash']) dynamic.push(`reports.basis.${basis}`);
  for (const kind of ['daily', 'pre-risk', 'pre-migration', 'pre-import', 'manual']) dynamic.push(`backup.kinds.${kind}`);
  for (const kind of ['party', 'item', 'document']) dynamic.push(`search.kind.${kind}`);
  for (const period of ['today', 'week', 'month', 'custom']) dynamic.push(`period.${period}`);
  for (const store of ['parties', 'openingBalances', 'items', 'documents', 'payments', 'accounts', 'transfers', 'expenses', 'recurringExpenseTemplates', 'allocationPolicies', 'auditLog', 'settings']) dynamic.push(`backup.stores.${store}`);
  for (const title of ['sales', 'purchases', 'itemProfitability', 'customerProfitability', 'supplierProfitability', 'customerAging', 'supplierAging', 'supplierDues', 'treasury', 'expenses', 'stockValuation', 'slowMoving', 'nearExpiry', 'itemsWithoutCost', 'incomeStatement', 'audit']) dynamic.push(`reports.titles.${title}`);
  for (const income of ['netSales', 'cogs', 'gross', 'direct', 'contribution', 'allocated', 'net', 'company']) dynamic.push(`reports.income.${income}`);
  const missing = dynamic.filter((key) => !hasKey(key));
  assert.deepEqual(missing, []);
});

test('a list that holds two document types names each of them', () => {
  // «التعويضات» holds both a تعويض and an إشعار خصم من مورد; the empty state, the summary and
  // the «new» button read the active type, so both need their own words.
  for (const type of ['compensation', 'purchaseCredit']) {
    assert.equal(hasKey(`documents.byType.${type}.empty`), true, type);
    assert.equal(hasKey(`documents.byType.${type}.plural`), true, type);
  }
  assert.notEqual(t('documents.byType.compensation.empty'), t('documents.byType.purchaseCredit.empty'));
  assert.notEqual(t('documents.byType.compensation.plural'), t('documents.byType.purchaseCredit.plural'));
});

test('no Arabic literals are hard-coded in views', () => {
  const offenders = [];
  for (const file of files) {
    if (!file.includes('/ui/') && !file.includes('router') && !file.includes('main.js')) continue;
    const source = readFileSync(file, 'utf8')
      .replace(/\/\/[^\n]*/g, '')
      .replace(/\/\*[\s\S]*?\*\//g, '');
    const matches = source.matchAll(/(['"`])([^'"`]*[\u0600-\u06FF][^'"`]*)\1/g);
    for (const match of matches) {
      offenders.push(`${file}: ${match[2].slice(0, 40)}`);
    }
  }
  assert.deepEqual(offenders, []);
});

test('placeholders are replaced and unknown keys fall back to the key', () => {
  assert.equal(t('documents.summary', { plural: 'الفواتير', count: '3', total: '100' }), 'عدد الفواتير: 3 · الإجمالي 100');
  assert.equal(t('documents.deleteTitle', { noun: 'المرتجع' }), 'حذف المرتجع');
  assert.equal(t('nope.nothing'), 'nope.nothing');
  assert.equal(typeof messages.app.name, 'string');
});
