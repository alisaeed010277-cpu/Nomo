// «فحص سلامة البيانات» — read-only. It reports what it finds and never changes a record;
// the owner decides what to do, and the recovery runbook says how.

import { el, card, pageHeader, emptyState, button, chip, sectionTitle } from '../components.js';
import { t } from '../../i18n/ar.js';
import { checkIntegrity } from '../../domain/integrity.js';
import { dateTime, digits } from '../format.js';
import { toast } from '../toast.js';

const TONE = { high: 'negative', medium: 'warning', low: 'neutral' };

export async function render(ctx) {
  const { store, container } = ctx;
  const body = el('div', { class: 'stack' });
  container.appendChild(pageHeader({
    title: t('integrity.title'),
    subtitle: t('integrity.subtitle'),
  }));
  container.appendChild(body);

  async function run() {
    body.replaceChildren(el('p', { class: 'muted' }, t('common.loading')));
    const dataset = await store.loadDataset();
    const cached = await store.derived();
    const result = checkIntegrity(dataset, { cached });
    body.replaceChildren();

    const summary = el('div', { class: 'kpi-grid' },
      el('div', { class: 'kpi' },
        el('span', { class: 'kpi__label' }, t('integrity.findings')),
        el('strong', { class: 'kpi__value' }, digits(String(result.findings.length))),
        el('span', { class: 'kpi__hint' }, t('integrity.findingsHint'))),
      el('div', { class: 'kpi' },
        el('span', { class: 'kpi__label' }, t('integrity.checksum')),
        el('strong', { class: 'kpi__value mono' }, result.checksum),
        el('span', { class: 'kpi__hint' }, t('integrity.checksumHint'))),
      el('div', { class: 'kpi' },
        el('span', { class: 'kpi__label' }, t('integrity.checkedAt')),
        el('strong', { class: 'kpi__value kpi__value--date' }, dateTime(result.checkedAt)),
        el('span', { class: 'kpi__hint' }, t('integrity.records', { count: digits(String(result.counts.documents)) }))));
    body.appendChild(summary);

    if (!result.findings.length) {
      body.appendChild(emptyState({ title: t('integrity.cleanTitle'), hint: t('integrity.cleanHint') }));
    } else {
      const found = card({ title: t('integrity.foundTitle') });
      const card_ = found.querySelector('.card__body');
      for (const finding of result.findings) {
        card_.appendChild(el('div', { class: 'stack' },
          el('div', { class: 'row-actions' },
            chip(t(`integrity.checks.${finding.code}`), TONE[finding.severity] || 'warning'),
            el('span', { class: 'muted' }, digits(String(finding.count)))),
          ...finding.samples.map((sample) => el('p', { class: 'muted mono' }, sample))));
      }
      body.appendChild(found);
    }

    const countsCard = card({ title: t('integrity.countsTitle') });
    const counts = countsCard.querySelector('.card__body');
    for (const [key, value] of Object.entries(result.counts)) {
      counts.appendChild(el('div', { class: 'summary-row' },
        el('span', {}, t(`backup.stores.${key}`) === `backup.stores.${key}` ? key : t(`backup.stores.${key}`)),
        el('strong', {}, digits(String(value)))));
    }
    body.appendChild(countsCard);
    body.appendChild(el('p', { class: 'muted' }, t('integrity.readOnlyNote')));
    body.appendChild(el('div', { class: 'row-actions' },
      button({ label: t('integrity.rerun'), onClick: () => run() })));
  }

  await run();
}
