// Document totals + stock replay with weighted-average cost. Pure functions.
import { lineTotal, roundHalfUp } from './money.js';

// A line: {itemId, qty3 (base units), qtyInUnit3, unit, unitPrice (piasters per chosen unit),
//          discountType: 'none'|'percent'|'value', discountValue (bp for percent, piasters for value),
//          lotNo, expiry, linkedDocId}
export function lineGross(line) {
  const q = line.qtyInUnit3 != null ? line.qtyInUnit3 : line.qty3;
  return lineTotal(q, line.unitPrice || 0);
}
export function lineDiscount(line) {
  const g = lineGross(line);
  if (line.discountType === 'percent') return roundHalfUp((g * (line.discountValue || 0)) / 10000);
  if (line.discountType === 'value') return Math.min(g, line.discountValue || 0);
  return 0;
}
export function lineNet(line) { return lineGross(line) - lineDiscount(line); }

// Distribute invoice-level discount proportionally across lines (largest remainder).
export function distributeInvoiceDiscount(lines, invoiceDiscount) {
  const nets = lines.map(lineNet);
  const total = nets.reduce((a, b) => a + b, 0);
  const shares = lines.map(() => 0);
  if (!invoiceDiscount || total <= 0) return shares;
  const disc = Math.min(invoiceDiscount, total);
  let assigned = 0;
  const rems = [];
  nets.forEach((net, i) => {
    const exact = (disc * net) / total;
    shares[i] = Math.floor(exact);
    assigned += shares[i];
    rems.push({ i, rem: exact - shares[i] });
  });
  rems.sort((a, b) => b.rem - a.rem);
  let left = disc - assigned;
  for (let k = 0; left > 0; k = (k + 1) % rems.length) { shares[rems[k].i] += 1; left -= 1; }
  return shares;
}

export function documentTotals(doc) {
  const lines = doc.lines || [];
  const gross = lines.reduce((a, l) => a + lineGross(l), 0);
  const lineDisc = lines.reduce((a, l) => a + lineDiscount(l), 0);
  const invDisc = Math.min(doc.invoiceDiscount || 0, gross - lineDisc);
  const total = gross - lineDisc - invDisc;
  const paidNow = doc.paidNow || 0;
  return { gross, lineDiscount: lineDisc, invoiceDiscount: invDisc, total, paidNow, remaining: total - paidNow };
}
// Effective net per line after its share of invoice discount.
export function effectiveLineNets(doc) {
  const shares = distributeInvoiceDiscount(doc.lines || [], doc.invoiceDiscount || 0);
  return (doc.lines || []).map((l, i) => lineNet(l) - shares[i]);
}

const STOCK_TYPES = new Set(['sale', 'purchase', 'saleReturn', 'purchaseReturn']);
function docOrder(a, b) {
  if (a.date !== b.date) return a.date < b.date ? -1 : 1;
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

// Replay all documents -> per-item stock state + COGS per document.
// items: Map id->item. Returns { items: Map id->{qty3, value, avgCost (piasters per base unit, float), lots:[{lotNo,expiry,qty3}]},
//   cogsByDoc: Map docId->piasters, provisionalDocs:Set, movements:[...] }
export function replayStock(documents, items) {
  const state = new Map();
  const get = (id) => {
    if (!state.has(id)) state.set(id, { qty3: 0, value: 0, lots: new Map() });
    return state.get(id);
  };
  const cogsByDoc = new Map();
  const provisionalDocs = new Set();
  const movements = [];
  const saleCostByDocItem = new Map(); // `${docId}|${itemId}` -> {qty3, cogs}
  const docs = documents.filter((d) => !d.deletedAt && STOCK_TYPES.has(d.type)).sort(docOrder);

  const lotAdd = (st, line, qty3) => {
    const key = `${line.lotNo || ''}|${line.expiry || ''}`;
    const lot = st.lots.get(key) || { lotNo: line.lotNo || '', expiry: line.expiry || '', qty3: 0 };
    lot.qty3 += qty3;
    st.lots.set(key, lot);
  };
  const lotRemoveFEFO = (st, qty3) => {
    const lots = [...st.lots.values()].filter((l) => l.qty3 > 0)
      .sort((a, b) => (a.expiry || '9999') < (b.expiry || '9999') ? -1 : 1);
    let left = qty3;
    for (const lot of lots) {
      if (left <= 0) break;
      const take = Math.min(lot.qty3, left);
      lot.qty3 -= take; left -= take;
    }
    if (left > 0) { // negative stock: record on empty lot
      const key = '|';
      const lot = st.lots.get(key) || { lotNo: '', expiry: '', qty3: 0 };
      lot.qty3 -= left; st.lots.set(key, lot);
    }
  };

  for (const doc of docs) {
    const nets = effectiveLineNets(doc);
    let docCogs = 0;
    (doc.lines || []).forEach((line, idx) => {
      const item = items.get(line.itemId);
      const qty3 = line.qty3 || 0;
      if (!item || qty3 === 0) return;
      if (!item.tracksStock) {
        if (doc.type === 'sale') {
          const c = roundHalfUp((qty3 * (item.defaultCost || 0)) / 1000);
          docCogs += c;
          if (!item.defaultCost) provisionalDocs.add(doc.id);
          movements.push({ itemId: line.itemId, division: doc.division, date: doc.date, qty3: 0, unitCost: item.defaultCost || 0, refType: doc.type, refId: doc.id, lotNo: line.lotNo || '', expiry: line.expiry || '', cogs: c });
        }
        return;
      }
      const st = get(line.itemId);
      if (doc.type === 'purchase') {
        st.qty3 += qty3; st.value += nets[idx];
        lotAdd(st, line, qty3);
        movements.push(mv(doc, line, qty3, qty3 ? Math.round((nets[idx] * 1000) / qty3) : 0, 0));
      } else if (doc.type === 'purchaseReturn') {
        // leaves at purchase cost (the line's own price)
        const outValue = nets[idx];
        st.qty3 -= qty3; st.value -= outValue;
        lotRemoveFEFO(st, qty3);
        movements.push(mv(doc, line, -qty3, qty3 ? Math.round((outValue * 1000) / qty3) : 0, 0));
      } else if (doc.type === 'sale') {
        let cogs;
        if (st.qty3 > 0) {
          cogs = roundHalfUp((qty3 * st.value) / st.qty3);
        } else {
          cogs = roundHalfUp((qty3 * (item.defaultCost || 0)) / 1000);
          provisionalDocs.add(doc.id);
        }
        st.qty3 -= qty3; st.value -= cogs;
        if (st.qty3 === 0) st.value = 0;
        lotRemoveFEFO(st, qty3);
        docCogs += cogs;
        const key = `${doc.id}|${line.itemId}`;
        const prev = saleCostByDocItem.get(key) || { qty3: 0, cogs: 0 };
        prev.qty3 += qty3; prev.cogs += cogs;
        saleCostByDocItem.set(key, prev);
        movements.push(mv(doc, line, -qty3, qty3 ? Math.round((cogs * 1000) / qty3) : 0, cogs));
      } else if (doc.type === 'saleReturn') {
        let inValue;
        const linked = line.linkedDocId ? saleCostByDocItem.get(`${line.linkedDocId}|${line.itemId}`) : null;
        if (linked && linked.qty3 > 0) {
          inValue = roundHalfUp((qty3 * linked.cogs) / linked.qty3);
        } else if (st.qty3 > 0) {
          inValue = roundHalfUp((qty3 * st.value) / st.qty3);
        } else {
          inValue = roundHalfUp((qty3 * (item.defaultCost || 0)) / 1000);
          provisionalDocs.add(doc.id);
        }
        st.qty3 += qty3; st.value += inValue;
        lotAdd(st, line, qty3);
        docCogs -= inValue; // returns reduce COGS
        movements.push(mv(doc, line, qty3, qty3 ? Math.round((inValue * 1000) / qty3) : 0, -inValue));
      }
    });
    cogsByDoc.set(doc.id, docCogs);
  }
  for (const st of state.values()) {
    st.avgCost = st.qty3 > 0 ? (st.value * 1000) / st.qty3 : 0;
    st.lots = [...st.lots.values()].filter((l) => l.qty3 !== 0)
      .sort((a, b) => (a.expiry || '9999') < (b.expiry || '9999') ? -1 : 1);
  }
  return { items: state, cogsByDoc, provisionalDocs, movements };
}
function mv(doc, line, qty3, unitCost, cogs) {
  return { itemId: line.itemId, division: doc.division, date: doc.date, qty3, unitCost, refType: doc.type, refId: doc.id, lotNo: line.lotNo || '', expiry: line.expiry || '', cogs };
}
export function fefoSuggestion(state, itemId) {
  const st = state.items.get(itemId);
  if (!st || !st.lots.length) return null;
  return st.lots.find((l) => l.qty3 > 0) || null;
}
