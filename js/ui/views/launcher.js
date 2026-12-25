// Launcher: the app opens here. Four tiles, one per programme, matching the
// owner's mockup. A division tile opens that division's own books; the fourth
// tile opens the consolidated area.

import { DIVISION_IDS, DOCUMENT_TYPE_ROLE } from '../../config/divisions.js';
import { APP_VERSION } from '../../config/version.js';
import { can, visibleDivisions } from '../../auth/permissions.js';
import { computeAging, effectiveAllocations } from '../../domain/ledger.js';
import { chequeAlerts, chequeCountsForParty, chequeStatus, isChequePayment, normaliseChequeMode } from '../../domain/cheques.js';
import { t } from '../../i18n/ar.js';
import { el } from '../components.js';
import { digits, today } from '../format.js';
import { navigate, routeFor } from '../../router.js';

/**
 * What is actually late, counted one per document so the number means «how many
 * things are overdue», not «how many parties are annoyed»: open customer amounts
 * past their due date + open supplier amounts past theirs (invoices, opening
 * balances and refund debt alike) + pending cheques whose
 * date has passed. Things that are only *due soon* are the dashboard's job.
 *
 * One pass for every tile: documents, payments and opening balances are grouped
 * by party once, each party's aging runs on its own rows only, and the
 * consolidated badge is the sum over all parties — never a second full scan.
 * (The old shape ran computeAging over the whole book per party, per tile.)
 */
export function urgentAlertCounts(dataset, chequeOptions) {
  const asOf = today();
  const options = chequeOptions || {};
  const counts = { consolidated: 0 };
  for (const division of DIVISION_IDS) counts[division] = 0;

  const groupByParty = (rows) => {
    const map = new Map();
    for (const row of rows || []) {
      if (!row || !row.partyId) continue;
      if (!map.has(row.partyId)) map.set(row.partyId, []);
      map.get(row.partyId).push(row);
    }
    return map;
  };
  const documentsByParty = groupByParty(dataset.documents);
  const paymentsByParty = groupByParty(dataset.payments);
  const openingsByParty = groupByParty(dataset.openingBalances);
  const suppressedConsolidated = new Set();
  const suppressedByDivision = new Map();

  for (const party of dataset.parties || []) {
    for (const role of ['customer', 'supplier']) {
      // No role-flag filter: a removed role with overdue invoices still alerts.
      const aging = computeAging({
        partyId: party.id,
        role,
        documents: documentsByParty.get(party.id) || [],
        payments: paymentsByParty.get(party.id) || [],
        openingBalances: openingsByParty.get(party.id) || [],
        items: dataset.items,
        asOf,
        partyDivision: party.division,
      }, options);
      // The badge sits on the tile of the invoice's own division, never
      // the party's current one: a moved party's overdue feed invoice
      // alerts on feed, where its dashboard shows it.
      const paymentById = new Map((paymentsByParty.get(party.id) || [])
        .map((payment) => [payment.id, payment]));
      // Invoices, opening balances and refund debt all turn overdue;
      // counting invoices alone kept the other two silent. A refund debt
      // paid by a still-pending cheque still counts here while the cheque
      // itself is not yet overdue (the debt is late today); once the
      // cheque is overdue the cheque alert below counts that one thing,
      // so the aging item steps aside instead of double-counting it.
      const isExcludedChequeDebt = (item) => {
        const sourcePayment = item.paymentId ? paymentById.get(item.paymentId) : null;
        return Boolean(sourcePayment && isChequePayment(sourcePayment)
          && chequeStatus(sourcePayment) === 'pending'
          && sourcePayment.cheque && String(sourcePayment.cheque.dueDate || '') < asOf);
      };
      // Compound oldest-first: aging allocated same-division credit
      // across invoices AND refund debt alike, oldest first. Rebuild the
      // gross overdue debts and the whole credit pool, then allocate
      // once, oldest first — the consolidated badge nets the whole pool,
      // each division badge only its own slice. An excluded
      // cheque-refund debt fully covered here suppresses its cheque
      // alert below; partly covered, the cheque counts it once.
      const coveredAdjustments = aging.creditCoveredAdjustments || [];
      const coveredByKey = new Map(coveredAdjustments.map((row) => [
        `${row.paymentId || ''}\u0000${row.documentId || ''}\u0000${row.date}\u0000${row.division || ''}`, row,
      ]));
      const grossOverdue = [];
      const seenAdjustment = new Set();
      for (const item of aging.items) {
        if (item.daysOverdue <= 0) continue;
        const key = `${item.paymentId || ''}\u0000${item.documentId || ''}\u0000${item.date}\u0000${item.division || ''}`;
        const covered = item.kind === 'adjustment' ? coveredByKey.get(key) : null;
        if (covered) seenAdjustment.add(key);
        grossOverdue.push({
          ...item,
          remaining: item.remaining + (covered ? covered.covered : (item.creditApplied || 0)),
          excludedCheque: isExcludedChequeDebt(item),
        });
      }
      for (const row of coveredAdjustments) {
        const key = `${row.paymentId || ''}\u0000${row.documentId || ''}\u0000${row.date}\u0000${row.division || ''}`;
        if (seenAdjustment.has(key) || row.remaining > 0) continue;
        const daysOverdue = Math.floor((new Date(`${asOf}T00:00:00Z`).getTime()
          - new Date(`${row.dueDate}T00:00:00Z`).getTime()) / 86400000);
        if (!(daysOverdue > 0)) continue;
        const item = {
          kind: 'adjustment', division: row.division, date: row.date, dueDate: row.dueDate,
          paymentId: row.paymentId, documentId: row.documentId,
          remaining: row.total, daysOverdue,
        };
        grossOverdue.push({ ...item, excludedCheque: isExcludedChequeDebt(item) });
      }
      // «عند التحصيل»: a pending cheque does not settle the invoice in
      // aging until it clears, so an overdue invoice + its own overdue
      // cheque counted the one debt twice (receipt mode counted it
      // once). The cheque alert below is that one thing. For the count,
      // an allocated cheque covers ITS invoice first, capped at that
      // invoice's remaining — exactly as receipt mode settles it — and
      // only the excess over the invoice, plus the unallocated part,
      // joins the oldest-first credit pool. Pooling the allocated part
      // whole let a cheque pointed at a newer invoice cover older ones
      // instead and undercount. A cheque pointed at a not-yet-due
      // invoice settles nothing overdue beyond its excess.
      const chequePoolByDivision = new Map();
      let chequePoolTotal = 0;
      if (normaliseChequeMode(options.chequeBalanceAt) === 'clearing') {
        const overdueByDocument = new Map(grossOverdue
          .filter((item) => item.kind === 'document' && item.documentId)
          .map((item) => [item.documentId, item]));
        const agingByDocument = new Map(aging.items
          .filter((item) => item.kind === 'document' && item.documentId)
          .map((item) => [item.documentId, item]));
        const documentById = new Map((documentsByParty.get(party.id) || [])
          .map((document) => [document.id, document]));
        // Remaining each invoice can still absorb from directed cheques,
        // cumulative across cheques: gross for an overdue invoice (the
        // pool credit is re-allocated below), aging remaining otherwise.
        const directedLeft = new Map();
        const addPool = (division, amount) => {
          if (amount <= 0) return;
          chequePoolTotal += amount;
          const key = division || party.division;
          chequePoolByDivision.set(key, (chequePoolByDivision.get(key) || 0) + amount);
        };
        for (const payment of paymentsByParty.get(party.id) || []) {
          if (payment.role !== role || !isChequePayment(payment)
            || chequeStatus(payment) !== 'pending'
            || chequeCountsForParty(payment, 'clearing')
            || String(payment.cheque.dueDate || '') >= asOf
            || String(payment.date || '') > asOf) continue;
          const reducing = role === 'customer' ? payment.direction === 'in' : payment.direction === 'out';
          if (!reducing) continue;
          const budget = Math.max(0, Math.trunc(payment.amount || 0) + Math.trunc(payment.discount || 0));
          let pointed = 0;
          for (const allocation of effectiveAllocations(payment)) {
            pointed += allocation.amount;
            const target = overdueByDocument.get(allocation.documentId);
            if (target) {
              if (!directedLeft.has(allocation.documentId)) {
                directedLeft.set(allocation.documentId, target.remaining);
              }
              const cover = Math.min(allocation.amount, directedLeft.get(allocation.documentId));
              directedLeft.set(allocation.documentId, directedLeft.get(allocation.documentId) - cover);
              target.remaining -= cover;
              addPool(target.division || party.division, allocation.amount - cover);
            } else if (agingByDocument.has(allocation.documentId)) {
              const agingItem = agingByDocument.get(allocation.documentId);
              if (!directedLeft.has(allocation.documentId)) {
                directedLeft.set(allocation.documentId, Math.max(0, agingItem.remaining));
              }
              const cover = Math.min(allocation.amount, directedLeft.get(allocation.documentId));
              directedLeft.set(allocation.documentId, directedLeft.get(allocation.documentId) - cover);
              addPool(agingItem.division || party.division, allocation.amount - cover);
            } else if (!documentById.has(allocation.documentId)) {
              addPool(payment.division || party.division, allocation.amount);
            } else {
              // The invoice exists but is not in aging at all — fully
              // settled (or otherwise closed) before this cheque. The
              // whole allocation is excess: pool it under the invoice's
              // division, but only for an invoice of this role; a legacy
              // allocation pointed at the other role's invoice settles
              // nothing here and must not invent pool credit.
              const settled = documentById.get(allocation.documentId);
              if (DOCUMENT_TYPE_ROLE[settled.type] === role) {
                addPool(settled.division || party.division, allocation.amount);
              }
            }
          }
          addPool(payment.division || party.division, budget - pointed);
        }
      }
      const allocate = (items, credit) => {
        let left = Math.max(0, Math.trunc(credit || 0));
        let count = 0;
        const suppressedCheques = new Set();
        for (const item of [...items].sort((a, b) => b.daysOverdue - a.daysOverdue)) {
          const covered = Math.min(left, item.remaining);
          left -= covered;
          const uncovered = item.remaining - covered > 0;
          if (item.excludedCheque) {
            if (!uncovered && item.paymentId) suppressedCheques.add(item.paymentId);
          } else if (uncovered) count += 1;
        }
        return { count, suppressedCheques };
      };
      const coveredTotal = coveredAdjustments.reduce((sum, row) => sum + row.covered, 0)
        + aging.items.filter((item) => item.kind !== 'adjustment')
          .reduce((sum, item) => sum + (item.creditApplied || 0), 0);
      const consolidated = allocate(grossOverdue,
        (aging.creditRemaining || 0) + coveredTotal + chequePoolTotal);
      counts.consolidated += consolidated.count;
      for (const id of consolidated.suppressedCheques) suppressedConsolidated.add(id);
      for (const division of DIVISION_IDS) {
        const coveredHere = coveredAdjustments
          .filter((row) => row.division === division)
          .reduce((sum, row) => sum + row.covered, 0)
          + aging.items.filter((item) => item.kind !== 'adjustment'
            && (item.division || party.division) === division)
            .reduce((sum, item) => sum + (item.creditApplied || 0), 0);
        const result = allocate(
          grossOverdue.filter((item) => (item.division || party.division) === division),
          (aging.creditByDivision ? aging.creditByDivision.get(division) || 0 : 0)
            + coveredHere + (chequePoolByDivision.get(division) || 0),
        );
        counts[division] += result.count;
        for (const id of result.suppressedCheques) {
          if (!suppressedByDivision.has(division)) suppressedByDivision.set(division, new Set());
          suppressedByDivision.get(division).add(id);
        }
      }
    }
  }

  const cheques = chequeAlerts(dataset.payments || [], asOf);
  for (const row of [...cheques.received.overdue, ...cheques.issued.overdue]) {
    if (!suppressedConsolidated.has(row.paymentId)) counts.consolidated += 1;
    if (row.division !== 'consolidated' && counts[row.division] !== undefined
      && !(suppressedByDivision.get(row.division) || new Set()).has(row.paymentId)) {
      counts[row.division] += 1;
    }
  }
  return counts;
}

export function urgentAlertCount(dataset, division, chequeOptions) {
  return urgentAlertCounts(dataset, chequeOptions)[division] || 0;
}

const TILE_IMAGE = {
  chicks: './assets/tiles/chicks.webp',
  feed: './assets/tiles/feed.webp',
  meds: './assets/tiles/meds.webp',
  consolidated: './assets/tiles/consolidated.webp',
};

/** The tiles this user may open, in the mockup's reading order. */
export function launcherTiles() {
  const allowed = visibleDivisions();
  const tiles = DIVISION_IDS.filter((division) => allowed.includes(division));
  if (can('viewConsolidated')) tiles.push('consolidated');
  return tiles;
}

/** A user with exactly one division and no consolidated area skips the launcher. */
export function singleDivisionTarget() {
  const allowed = visibleDivisions();
  if (can('viewConsolidated') || allowed.length !== 1) return null;
  return allowed[0];
}

export async function render(ctx) {
  const { container } = ctx;
  // a user with exactly one division and no consolidated area goes straight there
  const single = singleDivisionTarget();
  if (single) {
    location.replace(routeFor(single, 'dashboard'));
    return;
  }
  const wrapper = el('div', { class: 'launcher' });

  let dataset = null;
  try {
    dataset = await ctx.store.loadDataset();
  } catch {
    dataset = null;
  }
  const settings = ctx.settings || (dataset ? await ctx.store.settings() : null);
  // The block is the client's own identity when he set one, and the app's own otherwise:
  // an untouched book looks exactly as it always has.
  const brandName = (settings && settings.public && settings.public.homeName) || t('app.name');
  const brandTagline = (settings && settings.public && settings.public.homeTagline) || t('app.tagline');
  const clientLogo = (settings && settings.public && settings.public.logoDataUrl) || '';
  const brandLogo = clientLogo || './assets/logo.png';
  wrapper.appendChild(el('div', { class: 'launcher__brand' },
    // The app's own logo keeps its circle. A client's logo keeps its own shape instead: a wide
    // wordmark cropped into a 1:1 circle shows three letters and looks broken.
    el('div', { class: `launcher__logo${clientLogo ? ' launcher__logo--custom' : ''}` },
      el('img', { class: 'launcher__logo-img', src: brandLogo, alt: brandName })),
    // dir=auto: a client whose name is written in Latin letters gets its own direction, so a
    // trailing dot or a hyphen lands where he typed it instead of jumping to the other end.
    el('h1', { class: 'launcher__name', dir: 'auto' }, brandName),
    el('p', { class: 'launcher__tagline', dir: 'auto' }, brandTagline)));

  const grid = el('div', { class: 'launcher__grid' });
  const chequeOptions = settings ? { chequeBalanceAt: settings.private.chequeBalanceAt } : {};
  const divisionName = (id) => (settings && settings.private.divisionNames && settings.private.divisionNames[id])
    || t(`divisions.${id}`);
  let alertCounts = {};
  if (dataset) {
    try {
      alertCounts = urgentAlertCounts(dataset, chequeOptions);
    } catch {
      alertCounts = {};
    }
  }
  for (const division of launcherTiles()) {
    const isConsolidated = division === 'consolidated';
    const badge = alertCounts[division] || 0;
    grid.appendChild(el('button', {
      type: 'button',
      class: `tile tile--${division}`,
      dataset: { division },
      onClick: () => navigate(division, 'dashboard'),
    },
    badge > 0
      ? el('span', { class: 'tile__badge', 'aria-label': t('dashboard.urgentAlerts', { count: badge }) }, String(badge))
      : null,
    el('span', { class: 'tile__art' },
      el('img', { class: 'tile__img', src: TILE_IMAGE[division], alt: '', loading: 'eager', decoding: 'async' })),
    el('span', { class: 'tile__text' },
      el('span', { class: 'tile__title' }, divisionName(division)),
      el('span', { class: 'tile__subtitle' }, isConsolidated ? t('launcher.consolidatedSubtitle') : t('launcher.tileSubtitle', { division: divisionName(division) })))));
  }
  wrapper.appendChild(grid);
  wrapper.appendChild(el('p', { class: 'launcher__hint' }, t('launcher.hint')));
  // First page after login: the release number at the bottom, on phone and
  // desktop alike (the sidebar is hidden on the launcher), so it is known
  // without opening settings (owner request).
  wrapper.appendChild(el('p', { class: 'launcher__version' },
    t('settings.aboutVersion', { version: digits(APP_VERSION) })));
  container.appendChild(wrapper);
}
