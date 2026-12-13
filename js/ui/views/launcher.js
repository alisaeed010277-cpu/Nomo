// Launcher: the app opens here. Four tiles, one per programme, matching the
// owner's mockup. A division tile opens that division's own books; the fourth
// tile opens the consolidated area.

import { DIVISION_IDS } from '../../config/divisions.js';
import { can, visibleDivisions } from '../../auth/permissions.js';
import { computeOverdueList, computeSupplierDues } from '../../domain/ledger.js';
import { chequeUrgentCount } from '../../domain/cheques.js';
import { t } from '../../i18n/ar.js';
import { el } from '../components.js';
import { today } from '../format.js';
import { navigate, routeFor } from '../../router.js';

/**
 * Urgent alerts of one division: overdue customers + cheques due within 7 days (or
 * overdue, both directions) + supplier dues within 7 days. Zero shows no badge.
 */
export function urgentAlertCount(dataset, division, chequeOptions) {
  const scope = (row) => division === 'consolidated' || row.division === division;
  const asOf = today();
  const overdue = computeOverdueList({
    parties: dataset.parties.filter(scope),
    documents: dataset.documents,
    payments: dataset.payments,
    openingBalances: dataset.openingBalances,
    role: 'customer',
    asOf,
  }, chequeOptions || {});
  const dues = computeSupplierDues({
    parties: dataset.parties.filter(scope),
    documents: dataset.documents,
    payments: dataset.payments,
    openingBalances: dataset.openingBalances,
    asOf,
  }, chequeOptions || {});
  const cheques = chequeUrgentCount(dataset.payments.filter(scope), asOf);
  return overdue.length + dues.soon.length + dues.overdue.length + cheques;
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

  wrapper.appendChild(el('div', { class: 'launcher__brand' },
    el('div', { class: 'launcher__logo' },
      el('img', { class: 'launcher__logo-img', src: './assets/logo.png', alt: t('app.name') })),
    el('h1', { class: 'launcher__name' }, t('app.name')),
    el('p', { class: 'launcher__tagline' }, t('app.tagline'))));

  const grid = el('div', { class: 'launcher__grid' });
  let dataset = null;
  try {
    dataset = await ctx.store.loadDataset();
  } catch {
    dataset = null;
  }
  const settings = ctx.settings || (dataset ? await ctx.store.settings() : null);
  const chequeOptions = settings ? { chequeBalanceAt: settings.private.chequeBalanceAt } : {};
  for (const division of launcherTiles()) {
    const isConsolidated = division === 'consolidated';
    let badge = 0;
    if (dataset) {
      try {
        badge = urgentAlertCount(dataset, division, chequeOptions);
      } catch {
        badge = 0;
      }
    }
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
      el('span', { class: 'tile__title' }, t(`divisions.${division}`)),
      el('span', { class: 'tile__subtitle' }, isConsolidated ? t('launcher.consolidatedSubtitle') : t('launcher.tileSubtitle', { division: t(`divisions.${division}`) })))));
  }
  wrapper.appendChild(grid);
  wrapper.appendChild(el('p', { class: 'launcher__hint' }, t('launcher.hint')));
  container.appendChild(wrapper);
}
