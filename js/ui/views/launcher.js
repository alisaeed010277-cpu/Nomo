// Launcher: the app opens here. Four tiles, one per programme, matching the
// owner's mockup. A division tile opens that division's own books; the fourth
// tile opens the consolidated area.

import { DIVISION_IDS } from '../../config/divisions.js';
import { can, visibleDivisions } from '../../auth/permissions.js';
import { computeAging } from '../../domain/ledger.js';
import { chequeAlerts } from '../../domain/cheques.js';
import { t } from '../../i18n/ar.js';
import { el } from '../components.js';
import { today } from '../format.js';
import { navigate, routeFor } from '../../router.js';

/**
 * What is actually late, counted one per document so the number means «how many
 * things are overdue», not «how many parties are annoyed»: open customer invoices
 * past their due date + open supplier invoices past theirs + pending cheques whose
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

  for (const party of dataset.parties || []) {
    let overdue = 0;
    for (const role of ['customer', 'supplier']) {
      if (role === 'customer' && !party.isCustomer) continue;
      if (role === 'supplier' && !party.isSupplier) continue;
      const aging = computeAging({
        partyId: party.id,
        role,
        documents: documentsByParty.get(party.id) || [],
        payments: paymentsByParty.get(party.id) || [],
        openingBalances: openingsByParty.get(party.id) || [],
        asOf,
      }, options);
      overdue += aging.items.filter((item) => item.kind === 'document' && item.daysOverdue > 0).length;
    }
    if (overdue) {
      counts.consolidated += overdue;
      if (party.division !== 'consolidated' && counts[party.division] !== undefined) counts[party.division] += overdue;
    }
  }

  const cheques = chequeAlerts(dataset.payments || [], asOf);
  for (const row of [...cheques.received.overdue, ...cheques.issued.overdue]) {
    counts.consolidated += 1;
    if (row.division !== 'consolidated' && counts[row.division] !== undefined) counts[row.division] += 1;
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
  container.appendChild(wrapper);
}
