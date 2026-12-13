// Sync conflicts and rejected changes.
// MILESTONE 3 fills this in (the owner reviews losing versions and rejected pushes).
// The route exists in M1 so navigation never breaks.

import { t } from '../../i18n/ar.js';
import { el, pageHeader, emptyState } from '../components.js';

export const MILESTONE = 3;

export async function render(ctx) {
  ctx.container.appendChild(pageHeader({ title: t('nav.conflicts'), subtitle: t('conflicts.subtitle') }));
  ctx.container.appendChild(emptyState({
    title: t('conflicts.milestoneTitle'),
    hint: t('conflicts.milestoneHint'),
  }));
}
