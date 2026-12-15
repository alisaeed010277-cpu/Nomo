// A printed receipt must not show a stored code where an Arabic word belongs.
//
// The cheque block on سند تحصيل / سند سداد printed payment.cheque.status raw, so a bounced
// cheque — the one a customer is most likely to ask about — carried «bounced» in Latin
// inside an otherwise Arabic paper. The label now comes from the same i18n keys the cheque
// screens use.

import test from 'node:test';
import assert from 'node:assert/strict';
import { buildReceiptPlan, chequeStatusText } from '../js/docs/documents.js';
import { t } from '../js/i18n/ar.js';

const settings = {
  public: { businessName: 'تجارة مستلزمات الدواجن' },
  private: {},
};

const party = { id: 'p1', name: 'عميل اختبار', phone: '01099990000' };

function receipt(cheque) {
  return buildReceiptPlan({
    payment: {
      id: 'pay-1',
      number: 'CH-R-0001',
      division: 'chicks',
      direction: 'in',
      role: 'customer',
      method: 'cheque',
      amount: 12000,
      date: '2026-12-14',
      partyId: 'p1',
      cheque,
    },
    party,
    settings,
    balanceBefore: -77451,
    balanceAfter: -89451,
    accountName: 'الخزينة',
  });
}

const STATUSES = [
  ['bounced', 'مرتد'],
  ['cleared', 'محصَّل'],
  ['pending', 'معلق'],
  ['cancelled', 'ملغي'],
];

test('the cheque status on the paper is Arabic, not the stored code', () => {
  for (const [code, arabic] of STATUSES) {
    assert.equal(chequeStatusText(code), arabic, `${code} prints «${arabic}»`);
  }
});

test('a receipt for each status carries the Arabic word and never the code', () => {
  for (const [code, arabic] of STATUSES) {
    const plan = JSON.stringify(receipt({ number: '900111', bankName: 'بنك مصر', dueDate: '2026-12-25', status: code, statusDate: '2026-12-14' }));
    assert.ok(plan.includes(arabic), `the paper says «${arabic}»`);
    assert.ok(!plan.includes(`"${code}"`), `the paper does not carry the raw «${code}»`);
  }
});

test('an unknown status prints a dash rather than a code', () => {
  assert.equal(chequeStatusText('something-new'), '—');
});

test('the rest of the cheque block is unchanged', () => {
  const plan = JSON.stringify(receipt({ number: '900111', bankName: 'بنك مصر', dueDate: '2026-12-25', status: 'bounced' }));
  assert.ok(plan.includes('900111'), 'the cheque number is printed');
  assert.ok(plan.includes('بنك مصر'), 'the bank is printed');
  assert.ok(plan.includes(t('cheque.status.bounced')), 'and the status comes from the shared i18n key');
});
