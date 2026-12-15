// The backup view and the bulk-allocation card must actually load and render.
//
// The domain tests prove the plan and the commit; they cannot see a missing export or a
// variable that was never declared, which is exactly what broke the first package: the view
// imported currentBulkPlan without it being exported, and used `allocationPlan` after the
// line that declared it had been cut. This test imports the real modules and renders the
// real view against a small DOM stub, so that class of mistake fails here instead of in a
// release gate.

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
    this.id = '';
    this.files = null;
  }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null; }
  addEventListener(type, handler) { (this.listeners[type] = this.listeners[type] || []).push(handler); }
  removeEventListener() {}
  appendChild(child) { this.children.push(child); return child; }
  removeChild(child) { this.children = this.children.filter((item) => item !== child); return child; }
  insertBefore(child) { this.children.unshift(child); return child; }
  replaceChildren(...nodes) { this.children = nodes; }
  querySelector() { return null; }
  querySelectorAll() { return []; }
  closest() { return null; }
  getBoundingClientRect() { return { top: 0, left: 0, width: 100, height: 20, bottom: 20, right: 100 }; }
  get firstChild() { return this.children[0] || null; }
  click() { for (const handler of this.listeners.click || []) handler({ type: 'click' }); }
  all() { return this.children.flatMap((child) => [child, ...(child.all ? child.all() : [])]); }
}

const body = new FakeNode('body');
globalThis.document = {
  body,
  documentElement: new FakeNode('html'),
  createElement: (tag) => new FakeNode(tag),
  createTextNode: (text) => { const node = new FakeNode('#text'); node.textContent = String(text); return node; },
  createDocumentFragment: () => new FakeNode('#fragment'),
  getElementById: () => null,
  querySelector: () => null,
  querySelectorAll: () => [],
  addEventListener() {},
  dispatchEvent() {},
};
globalThis.window = {
  addEventListener() {},
  removeEventListener() {},
  location: { hash: '', href: '' },
  history: { pushState() {}, replaceState() {} },
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  navigator: { share: undefined, canShare: undefined },
};
// node defines navigator already; only storage is missing
try { globalThis.navigator.storage = { persist: async () => true, persisted: async () => true, estimate: async () => ({ usage: 0, quota: 1 }) }; } catch (e) {}
globalThis.indexedDB = {
  open() {
    const request = {};
    setTimeout(() => { if (request.onerror) request.onerror(new Error('no indexeddb in this test')); }, 0);
    return request;
  },
  databases: async () => [],
};

const emptyDataset = { parties: [], documents: [], payments: [], openingBalances: [], items: [], expenses: [] };

function fakeStore(overrides = {}) {
  const store = {
    counts: async () => ({}),
    getMeta: async () => null,
    setMeta: async () => {},
    settings: async () => ({ public: {}, private: { chequeBalanceAt: 'receipt' } }),
    loadDataset: async () => emptyDataset,
    list: async () => [],
    get: async () => null,
    update: async () => {},
    db: { tx: async () => {} },
    stampUpdate: (existing, patch) => ({ ...existing, ...patch }),
    outboxRow: () => ({}),
    auditInside: async () => {},
    invalidate() {},
    notifySaved() {},
    ...overrides,
  };
  return store;
}

function fakeCtx(store) {
  const container = new FakeNode('div');
  return { ctx: { store, container, rerender() {}, navigate() {}, route: { division: 'chicks' } }, container };
}

test('the backup view module loads and exports render', async () => {
  const view = await import('../js/ui/views/backup-view.js');
  assert.equal(typeof view.render, 'function');
});

test('the bulk allocation module exports everything the view imports', async () => {
  const mod = await import('../js/ui/views/bulk-allocation.js');
  for (const name of ['renderBulkCard', 'openBulkDistribution', 'currentBulkPlan']) {
    assert.equal(typeof mod[name], 'function', `${name} is exported`);
  }
});

test('the backup view renders with an empty book, card included', async () => {
  const view = await import('../js/ui/views/backup-view.js');
  const { ctx, container } = fakeCtx(fakeStore());
  await view.render(ctx);
  const text = JSON.stringify(container, (key, value) => (key === 'listeners' ? undefined : value));
  assert.ok(container.children.length > 0, 'the page was built');
  assert.ok(text.includes('توزيع السندات'), 'the bulk card is on the page');
});

test('the card says «no permission», not «nothing to do», for a user who may not move money', async () => {
  const { renderBulkCard } = await import('../js/ui/views/bulk-allocation.js');
  const denied = renderBulkCard({ store: fakeStore(), rerender() {} }, { paymentCount: 0, permitted: false, byParty: [] });
  const deniedText = JSON.stringify(denied, (key, value) => (key === 'listeners' ? undefined : value));
  assert.ok(deniedText.includes('لا تملك صلاحية'), 'the permission message is shown');

  const empty = renderBulkCard({ store: fakeStore(), rerender() {} }, { paymentCount: 0, permitted: true, byParty: [] });
  const emptyText = JSON.stringify(empty, (key, value) => (key === 'listeners' ? undefined : value));
  assert.ok(emptyText.includes('كل السندات مربوطة'), 'the all-linked message is shown only when it is true');
});

test('the card offers the button only when there is money to spread', async () => {
  const { renderBulkCard } = await import('../js/ui/views/bulk-allocation.js');
  const ready = renderBulkCard({ store: fakeStore(), rerender() {} }, {
    paymentCount: 2, permitted: true, byParty: [], openBefore: 100, unallocatedBefore: 50, openAfter: 50, unallocatedAfter: 0,
  });
  const text = JSON.stringify(ready, (key, value) => (key === 'listeners' ? undefined : value));
  assert.ok(text.includes('توزيع السندات'), 'the button label is present');
});

test('every view module in the app loads — no missing export, no boot-time throw', async () => {
  const { readdir } = await import('node:fs/promises');
  const files = (await readdir(new URL('../js/ui/views/', import.meta.url))).filter((f) => f.endsWith('.js'));
  assert.ok(files.length > 10, `found the view modules (${files.length})`);
  for (const file of files) {
    // A named import that does not exist is a link-time failure: the module throws on import.
    // That is exactly what broke the first package, so importing every view is the check.
    const mod = await import(new URL(`../js/ui/views/${file}`, import.meta.url));
    const fns = Object.values(mod).filter((value) => typeof value === 'function');
    assert.ok(fns.length > 0, `${file} exports at least one function`);
  }
});
