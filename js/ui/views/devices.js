// الأجهزة: the owner's device list, with rename and revoke.
// Revoking is server-side only: the device that was revoked keeps its data and locks to
// the login screen the next time it tries to sync.

import { el, card, pageHeader, emptyState, listRow, button, inlineError, field, textInput } from '../components.js';
import { t } from '../../i18n/ar.js';
import * as api from '../../sync/api.js';
import { ensureFreshAccess } from '../../sync/ensure-access.js';
import { getSession } from '../../auth/session.js';
import { openSheet, confirmSheet } from '../sheet.js';
import { toast } from '../toast.js';
import { dateTime, digits } from '../format.js';

export async function render(ctx) {
  const { container, app } = ctx;
  container.appendChild(pageHeader({ title: t('sync.devicesTitle'), subtitle: t('sync.devicesSubtitle') }));
  const session = getSession();
  if (!session || !session.workspaceId) {
    container.appendChild(emptyState({ title: t('sync.devicesUnlinkedTitle'), hint: t('sync.devicesUnlinkedHint') }));
    return;
  }
  const holder = el('div', { class: 'stack' });
  container.appendChild(holder);
  holder.appendChild(el('p', { class: 'muted' }, t('sync.devicesLoading')));

  let response = null;
  try {
    response = await api.listDevices((await ensureFreshAccess(ctx.store.db)).token);
  } catch (error) {
    holder.replaceChildren();
    if (error instanceof api.SyncHttpError && error.status === 401) {
      holder.appendChild(emptyState({
        title: t('sync.devicesLoginTitle'),
        hint: t('sync.devicesLoginHint'),
        actionLabel: t('sync.login'),
        onAction: () => app.openLogin('expired'),
      }));
      return;
    }
    holder.appendChild(emptyState({
      title: t('sync.devicesErrorTitle'),
      hint: t('sync.devicesErrorHint'),
      actionLabel: t('sync.retry'),
      onAction: () => ctx.rerender(),
    }));
    return;
  }

  holder.replaceChildren();
  const rows = el('div', { class: 'stack' });
  for (const device of response.devices || []) {
    const title = `${device.label} (${device.code})${device.current ? ` — ${t('sync.devicesCurrent')}` : ''}`;
    const subtitle = device.revokedAt
      ? t('sync.devicesRevokedAt', { date: dateTime(device.revokedAt) })
      : t('sync.devicesLastSeen', { date: device.lastSeenAt ? dateTime(device.lastSeenAt) : t('sync.never') });
    const trailing = device.revokedAt
      ? el('div', { class: 'row-actions' },
        button({ label: t('sync.devicesUnrevoke'), tone: 'primary', onClick: () => unrevoke({ ctx, device }) }))
      : el('div', { class: 'row-actions' },
        button({ label: t('sync.devicesRename'), tone: 'ghost', onClick: () => openRename({ ctx, device }) }),
        device.current ? null : button({ label: t('sync.devicesRevoke'), tone: 'danger', onClick: () => revoke({ ctx, device }) }));
    rows.appendChild(listRow({ title, subtitle, trailing }));
  }
  holder.appendChild(card({ title: t('sync.devicesTitle'), subtitle: t('sync.devicesCount', { count: digits((response.devices || []).length) }), children: rows }));

  const danger = el('div', { class: 'stack' });
  danger.appendChild(el('p', { class: 'muted' }, t('sync.signOutAllHint')));
  danger.appendChild(el('div', { class: 'row-actions' },
    button({ label: t('sync.signOutAll'), tone: 'danger', onClick: () => signOutAll({ ctx }) })));
  holder.appendChild(card({ title: t('sync.signOutAllTitle'), children: danger }));
}

function signOutAll({ ctx }) {
  confirmSheet({
    title: t('sync.signOutAll'),
    message: t('sync.signOutAllConfirm'),
    confirmLabel: t('sync.signOutAll'),
    tone: 'danger',
    onConfirm: async () => {
      try {
        await api.signOutAll((await ensureFreshAccess(ctx.store.db)).token);
        toast(t('sync.signOutAllDone'), { tone: 'success' });
        if (ctx.app && ctx.app.openLogin) ctx.app.openLogin('expired');
      } catch (error) {
        toast(t('sync.devicesErrorHint'), { tone: 'error' });
      }
    },
  });
}

function openRename({ ctx, device }) {
  const state = { label: device.label };
  const errorNode = el('div', {});
  const input = textInput({ value: device.label, onInput: (value) => { state.label = value; } });
  const body = el('div', { class: 'stack' }, field({ label: t('sync.devicesRenameLabel'), control: input }), errorNode);
  const sheet = openSheet({
    title: t('sync.devicesRename'),
    content: body,
    actions: [
      { label: t('common.cancel'), onClick: () => {} },
      {
        label: t('common.save'),
        primary: true,
        closeOnClick: false,
        onClick: async () => {
          if (!state.label.trim()) {
            sheet.showError(t('sync.devicesRenameRequired'));
            return;
          }
          try {
            await api.renameDevice(device.id, state.label.trim(), (await ensureFreshAccess(ctx.store.db)).token);
            toast(t('common.saved'), { tone: 'success' });
            sheet.close();
            ctx.rerender();
          } catch (error) {
            sheet.showError(t('sync.devicesErrorHint'));
          }
        },
      },
    ],
  });
}

function revoke({ ctx, device }) {
  confirmSheet({
    title: t('sync.devicesRevoke'),
    message: t('sync.devicesRevokeConfirm', { label: device.label }),
    confirmLabel: t('sync.devicesRevoke'),
    tone: 'danger',
    onConfirm: async () => {
      try {
        await api.revokeDevice(device.id, (await ensureFreshAccess(ctx.store.db)).token);
        toast(t('sync.devicesRevoked'), { tone: 'success' });
        ctx.rerender();
      } catch (error) {
        toast(t('sync.devicesErrorHint'), { tone: 'error' });
      }
    },
  });
}

function unrevoke({ ctx, device }) {
  confirmSheet({
    title: t('sync.devicesUnrevoke'),
    message: t('sync.devicesUnrevokeConfirm', { label: device.label }),
    confirmLabel: t('sync.devicesUnrevoke'),
    onConfirm: async () => {
      try {
        await api.unrevokeDevice(device.id, (await ensureFreshAccess(ctx.store.db)).token);
        toast(t('sync.devicesUnrevoked'), { tone: 'success' });
        ctx.rerender();
      } catch (error) {
        toast(t('sync.devicesErrorHint'), { tone: 'error' });
      }
    },
  });
}
