// Users and devices administration.
// MILESTONE 3 fills this in (user list, add/edit with presets and per-flag overrides,
// reset PIN, disable user, devices list and revoke). The route exists in M1 so the
// navigation never breaks; it renders a single notice and no half-built UI.

import { t } from '../../i18n/ar.js';
import { el, pageHeader, emptyState } from '../components.js';

export const MILESTONE = 3;

export async function render(ctx) {
  ctx.container.appendChild(pageHeader({ title: t('nav.users'), subtitle: t('users.subtitle') }));
  ctx.container.appendChild(emptyState({
    title: t('users.milestoneTitle'),
    hint: t('users.milestoneHint'),
  }));
}
