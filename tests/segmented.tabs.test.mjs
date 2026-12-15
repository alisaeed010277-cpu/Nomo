// The tab strips own their own selection state.
//
// The shared list screens (المرتجعات, التعويضات) hold more than one document type and
// rebuild only the header and the rows when the type changes. Before this test the strip
// was painted once, at build time, so after tapping «مرتجع مشتريات» the screen listed
// purchase returns while «مرتجع مبيعات» stayed highlighted and aria-selected="true".
//
// This drives the real components against a small DOM stub: click a tab, then read the
// attributes a user and a screen reader both see.

import test from 'node:test';
import assert from 'node:assert/strict';

class FakeNode {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.attributes = {};
    this.listeners = {};
    this.className = '';
    this.dataset = {};
    this.style = {};
    this.textContent = '';
    this.value = '';
  }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null; }
  addEventListener(type, handler) { (this.listeners[type] = this.listeners[type] || []).push(handler); }
  appendChild(child) { this.children.push(child); return child; }
  removeChild(child) { this.children = this.children.filter((item) => item !== child); return child; }
  get firstChild() { return this.children[0] || null; }
  click() { for (const handler of this.listeners.click || []) handler({ type: 'click' }); }
  all() { return this.children.flatMap((child) => [child, ...(child.all ? child.all() : [])]); }
}

globalThis.document = {
  body: new FakeNode('body'),
  createElement: (tag) => new FakeNode(tag),
  createTextNode: (text) => { const node = new FakeNode('#text'); node.textContent = String(text); return node; },
  createDocumentFragment: () => new FakeNode('#fragment'),
  getElementById: () => null,
};

// sheet.js attaches a popstate listener when it is imported; nothing here opens a sheet.
globalThis.window = {
  addEventListener() {},
  removeEventListener() {},
  location: { hash: '' },
  history: { pushState() {}, replaceState() {} },
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
};
// node already defines navigator; the components do not read it here.

const { segmented, tabs } = await import('../js/ui/components.js');

function tabButtons(strip) {
  return strip.children.filter((node) => node.getAttribute('role') === 'tab');
}

function selection(button) {
  return {
    selected: button.getAttribute('aria-selected'),
    active: String(button.className).includes('--active'),
  };
}

test('segmented: the highlight and aria-selected move to the tab you tapped', () => {
  const seen = [];
  const strip = segmented({
    options: [
      { value: 'saleReturn', label: 'مرتجع مبيعات' },
      { value: 'purchaseReturn', label: 'مرتجع مشتريات' },
    ],
    value: 'saleReturn',
    onChange: (value) => seen.push(value),
  });

  const [sale, purchase] = tabButtons(strip);
  assert.deepEqual(selection(sale), { selected: 'true', active: true });
  assert.deepEqual(selection(purchase), { selected: 'false', active: false });

  purchase.click();

  assert.deepEqual(seen, ['purchaseReturn'], 'the caller still hears about the change');
  assert.deepEqual(selection(purchase), { selected: 'true', active: true }, 'the tapped tab is the selected one');
  assert.deepEqual(selection(sale), { selected: 'false', active: false }, 'the tab you left is no longer selected');

  // tapping back and forth keeps exactly one active tab
  sale.click();
  const actives = tabButtons(strip).filter((button) => selection(button).active);
  assert.equal(actives.length, 1);
  assert.deepEqual(selection(sale), { selected: 'true', active: true });
});

test('tabs: the same rule holds for the counted strip', () => {
  const seen = [];
  const strip = tabs({
    items: [
      { value: 'in', label: 'مستلمة من العملاء', count: 1 },
      { value: 'out', label: 'مصروفة للموردين', count: 0 },
    ],
    active: 'in',
    onChange: (value) => seen.push(value),
  });

  const [incoming, outgoing] = tabButtons(strip);
  outgoing.click();

  assert.deepEqual(seen, ['out']);
  assert.deepEqual(selection(outgoing), { selected: 'true', active: true });
  assert.deepEqual(selection(incoming), { selected: 'false', active: false });
});

test('a caller that rebuilds only the panel below still shows the right tab', () => {
  // This mirrors documents.renderList: the change handler re-renders the header and the
  // rows, and never touches the strip it was given.
  let renderedType = null;
  const strip = segmented({
    options: [
      { value: 'compensation', label: 'تعويض' },
      { value: 'purchaseCredit', label: 'إشعار خصم من مورد' },
    ],
    value: 'compensation',
    onChange: (value) => { renderedType = value; },
  });

  tabButtons(strip)[1].click();

  assert.equal(renderedType, 'purchaseCredit', 'the panel re-rendered for the new type');
  assert.equal(tabButtons(strip)[1].getAttribute('aria-selected'), 'true', 'and the strip agrees with it');
});
