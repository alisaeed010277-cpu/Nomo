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
 * What is actually late in one division, counted one per document so the number means
 * «how many things are overdue», not «how many parties are annoyed»: open customer
 * invoices past their due date + open supplier invoices past theirs + pending cheques
 * whose date has passed. Things that are only *due soon* are the dashboard's job.
 */
function overdueInvoices(dataset, parties, role, asOf, options) {
  let count = 0;
  for (const party of parties) {
    if (role === 'supplier' && !party.isSupplier) continue;
    if (role === 'customer' && !party.isCustomer) continue;
    const aging = computeAging({
      partyId: party.id,
      role,
      documents: dataset.documents,
      payments: dataset.payments,
      openingBalances: dataset.openingBalances,
      asOf,
    }, options);
    count += aging.items.filter((item) => item.kind === 'document' && item.daysOverdue > 0).length;
  }
  return count;
}

export function urgentAlertCount(dataset, division, chequeOptions) {
  const scope = (row) => division === 'consolidated' || row.division === division;
  const asOf = today();
  const parties = dataset.parties.filter(scope);
  const options = chequeOptions || {};
  const customers = overdueInvoices(dataset, parties, 'customer', asOf, options);
  const suppliers = overdueInvoices(dataset, parties, 'supplier', asOf, options);
  const cheques = chequeAlerts(dataset.payments.filter(scope), asOf);
  return customers + suppliers + cheques.received.overdue.length + cheques.issued.overdue.length;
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
      el('span', { class: 'tile__title' }, divisionName(division)),
      el('span', { class: 'tile__subtitle' }, isConsolidated ? t('launcher.consolidatedSubtitle') : t('launcher.tileSubtitle', { division: divisionName(division) })))));
  }
  wrapper.appendChild(grid);
  wrapper.appendChild(el('p', { class: 'launcher__hint' }, t('launcher.hint')));
  container.appendChild(wrapper);
}
