// Display formatting and the controlled dd/mm/yyyy date field.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  dateTextFromIso, parseDateText, groupDateDigits, date, money, qty, percent,
  setDigitStyle, digits, balanceWords, monthLabel, addDays, endOfMonth,
} from '../js/ui/format.js';

test('dates are shown and typed as dd/mm/yyyy', () => {
  assert.equal(dateTextFromIso('2026-12-13'), '13/12/2026');
  assert.equal(date('2026-12-13'), '13/12/2026');
  assert.equal(dateTextFromIso(''), '');
  assert.equal(dateTextFromIso('nonsense'), '');
});

test('typing a date accepts slashes, dashes and Arabic-Indic digits', () => {
  assert.equal(parseDateText('13/12/2026'), '2026-12-13');
  assert.equal(parseDateText('13-12-2026'), '2026-12-13');
  assert.equal(parseDateText('13/12/26'), null);
  assert.equal(parseDateText('١٣/١٢/٢٠٢٦'), '2026-12-13');
  assert.equal(parseDateText('01122026'), '2026-12-01');
});

test('impossible dates are rejected', () => {
  assert.equal(parseDateText('31/02/2026'), null);
  assert.equal(parseDateText('00/01/2026'), null);
  assert.equal(parseDateText('13/13/2026'), null);
  assert.equal(parseDateText('13/12/1899'), null);
  assert.equal(parseDateText(''), null);
  assert.equal(parseDateText('13/12/202'), null);
});

test('leap days are handled', () => {
  assert.equal(parseDateText('29/02/2024'), '2024-02-29');
  assert.equal(parseDateText('29/02/2026'), null);
});

test('digits are grouped as they are typed', () => {
  assert.equal(groupDateDigits('1'), '1');
  assert.equal(groupDateDigits('13'), '13');
  assert.equal(groupDateDigits('131'), '13/1');
  assert.equal(groupDateDigits('1312'), '13/12');
  assert.equal(groupDateDigits('13122'), '13/12/2');
  assert.equal(groupDateDigits('13122026'), '13/12/2026');
});

test('the Arabic-Indic digit setting only changes presentation', () => {
  setDigitStyle('arabic');
  assert.equal(dateTextFromIso('2026-12-13'), '١٣/١٢/٢٠٢٦');
  assert.equal(digits('123'), '١٢٣');
  assert.equal(parseDateText('١٣/١٢/٢٠٢٦'), '2026-12-13');
  setDigitStyle('western');
  assert.equal(dateTextFromIso('2026-12-13'), '13/12/2026');
  assert.equal(money(123450), '1,234.50');
  assert.equal(qty(2500, 'كيلو'), '2.5 كيلو');
  assert.equal(percent(1250), '12.5%');
});

test('balance wording follows the role', () => {
  assert.deepEqual(balanceWords(500, 'customer'), { key: 'common.theyOwe', tone: 'negative', amount: 500 });
  assert.deepEqual(balanceWords(-500, 'customer'), { key: 'common.weOwe', tone: 'positive', amount: 500 });
  assert.deepEqual(balanceWords(500, 'supplier'), { key: 'common.weOwe', tone: 'negative', amount: 500 });
  assert.equal(balanceWords(0, 'customer').key, 'common.balanced');
});

test('month labels and date maths', () => {
  assert.equal(monthLabel('2026-12'), 'ديسمبر 2026');
  assert.equal(addDays('2026-12-31', 1), '2027-01-01');
  assert.equal(endOfMonth('2026-02-10'), '2026-02-28');
  assert.equal(endOfMonth('2024-02-10'), '2024-02-29');
});
