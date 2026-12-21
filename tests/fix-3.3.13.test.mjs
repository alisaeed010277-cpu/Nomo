// 3.3.13: a raw {placeholder} must never reach the screen. Live on 3.3.12,
// editing an old invoice toasted «تم تحديث {noun}» because that one call site
// passed no params to t(). The call site now passes noun+number, and t()
// itself collapses any unresolved placeholder instead of leaking it.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { t, messages } from '../js/i18n/ar.js';

test('document update/save/delete messages name the record, no raw placeholder', () => {
  assert.equal(t('documents.updated', { noun: 'الفاتورة', number: 'MD-S-A-0003' }), 'تم تحديث الفاتورة MD-S-A-0003');
  assert.equal(t('documents.saved', { noun: 'الفاتورة', number: 'MD-S-A-0004' }), 'تم حفظ الفاتورة MD-S-A-0004');
  assert.equal(t('documents.deleted', { noun: 'الفاتورة' }), 'تم حذف الفاتورة');
  assert.equal(t('documents.deleteTitle', { noun: 'المرتجع' }), 'حذف المرتجع');
});

test('t() never leaks a raw placeholder when params are missing', () => {
  for (const key of ['documents.updated', 'documents.saved', 'documents.deleted', 'documents.deleteMessage', 'conflicts.restoreRefusedStock']) {
    assert.doesNotMatch(t(key), /\{\w+\}/, key);
    assert.doesNotMatch(t(key, {}), /\{\w+\}/, key);
  }
  assert.equal(t('documents.updated'), 'تم تحديث');
});

function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) out.push(...walk(path));
    else if (path.endsWith('.js')) out.push(path);
  }
  return out;
}

function flatten(object, prefix, out) {
  for (const [key, value] of Object.entries(object)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (typeof value === 'string') out[path] = value;
    else if (value && typeof value === 'object' && !Array.isArray(value)) flatten(value, path, out);
  }
  return out;
}

test('every literal t() call for a placeholder string passes params', () => {
  const flat = flatten(messages, '', {});
  const needsParams = new Set(Object.entries(flat)
    .filter(([, value]) => /\{\w+\}/.test(value))
    .map(([key]) => key));
  const offenders = [];
  for (const file of walk('js').filter((path) => !path.includes('/i18n/'))) {
    const source = readFileSync(file, 'utf8');
    for (const match of source.matchAll(/\bt\(\s*'([\w.]+)'\s*(,|\))/g)) {
      if (needsParams.has(match[1]) && match[2] === ')') offenders.push(`${match[1]} (${file})`);
    }
  }
  assert.deepEqual(offenders, []);
});
