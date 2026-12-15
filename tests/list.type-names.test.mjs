// A screen that holds more than one document type must name the type it is showing.
//
// المرتجعات holds مرتجع مبيعات and مرتجع مشتريات behind one tab strip, and التعويضات holds
// a تعويض and an إشعار خصم من مورد. When the type was not named, the purchase tab said
// «لا توجد مرتجعات» — true of the screen, useless to the person looking at an empty
// purchase-return list, who cannot tell whether they are on the right tab at all.
//
// documents.renderList reads documents.byType.<type>.empty and falls back to the
// generic list string, so the byType entry is what has to exist.

import test from 'node:test';
import assert from 'node:assert/strict';
import { t, hasKey } from '../js/i18n/ar.js';

// The type tabs each shared list screen renders (js/router.js + documents.renderList).
const SHARED_LISTS = {
  returns: [
    { type: 'saleReturn', word: 'مبيعات' },
    { type: 'purchaseReturn', word: 'مشتريات' },
  ],
  compensations: [
    { type: 'compensation', word: 'تعويض' },
    { type: 'purchaseCredit', word: 'إشعارات خصم' },
  ],
};

for (const [listKey, types] of Object.entries(SHARED_LISTS)) {
  test(`${listKey}: every tab names its own type in the empty state`, () => {
    for (const { type, word } of types) {
      const key = `documents.byType.${type}.empty`;
      assert.ok(hasKey(key), `${key} exists`);
      const text = t(key);
      assert.notEqual(text, key, `${key} resolves to a string`);
      assert.ok(text.includes(word), `«${text}» names the type (${word})`);
    }
    // and the two tabs of one screen do not read the same
    const texts = types.map(({ type }) => t(`documents.byType.${type}.empty`));
    assert.equal(new Set(texts).size, texts.length, 'each tab reads differently');
  });

  test(`${listKey}: every tab names its own type in the summary line`, () => {
    for (const { type, word } of types) {
      const key = `documents.byType.${type}.plural`;
      assert.ok(hasKey(key), `${key} exists`);
      assert.ok(t(key).includes(word), `«${t(key)}» names the type (${word})`);
    }
  });
}
