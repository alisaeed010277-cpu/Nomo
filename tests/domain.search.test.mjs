// Arabic normalisation and global search.

import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeArabic, normalizeNumber, searchAll } from '../js/domain/search.js';

test('normalizeArabic strips diacritics, tatweel and unifies letter forms', () => {
  assert.equal(normalizeArabic('أَحْمَد عَلِيّ'), 'احمد علي');
  assert.equal(normalizeArabic('مُحَمَّـــد'), 'محمد');
  assert.equal(normalizeArabic('مصطفى'), 'مصطفي');
  assert.equal(normalizeArabic('فاطمة'), 'فاطمه');
  assert.equal(normalizeArabic('١٢٣'), '123');
});

test('normalizeNumber unifies digits and case for document numbers', () => {
  assert.equal(normalizeNumber('fd-s-a-0001'), 'FD-S-A-0001');
  assert.equal(normalizeNumber('FD - S - A - ٠٠٠١'), 'FD-S-A-0001');
});

test('search finds parties, items and documents, with division labels available', () => {
  const data = {
    parties: [
      { id: 'p1', name: 'أحمد علي', division: 'feed', isCustomer: true },
      { id: 'p2', name: 'أحمد علي', division: 'meds', isSupplier: true },
    ],
    items: [{ id: 'i1', name: 'علف بادي 23%', division: 'feed' }],
    documents: [{ id: 'd1', number: 'FD-S-A-0001', division: 'feed', partyId: 'p1', type: 'sale' }],
  };
  const results = searchAll('احمد', data);
  // two parties plus the document whose party name matches
  assert.equal(results.length, 3);
  assert.equal(results[0].kind, 'party');
  const byNumber = searchAll('0001', data);
  assert.equal(byNumber[0].kind, 'document');
  const scoped = searchAll('احمد', data, { allowedDivisions: ['feed'] });
  // the feed party and the feed document that references it
  assert.equal(scoped.length, 2);
  assert.ok(scoped.every((row) => row.division === 'feed'));
});

test('search respects the caller scope and returns nothing for empty input', () => {
  const data = { parties: [{ id: 'p1', name: 'محمد', division: 'chicks', isCustomer: true }], items: [], documents: [] };
  assert.deepEqual(searchAll('', data), []);
  assert.equal(searchAll('محمد', data, { allowedDivisions: ['meds'] }).length, 0);
});
