// المستخدمون: the owner's up-to-5 full-access users, their devices, and PIN resets.
// Purpose is accountability, not restriction: every user has full access, roles are not
// shown, and the server refuses to disable the last active user.

import { el, card, pageHeader, emptyState, button, inlineError, field, textInput, listRow } from '../components.js';
import { t } from '../../i18n/ar.js';
import * as api from '../../sync/api.js';
import { getSession, isValidUsername, normalizePinDigits } from '../../auth/session.js';
import { openSheet, confirmSheet } from '../sheet.js';
import { toast } from '../toast.js';
import { dateTime, digits } from '../format.js';

export const MILESTONE = 4;

export async function render(ctx) {
  const { container, app } = ctx;
  const session = getSession();
  container.appendChild(pageHeader({
    title: t('users.title'),
    subtitle: t('users.subtitle'),
    actions: session && session.workspaceId
      ? el('div', { class: 'row-actions' }, button({
        label: t('users.add'),
        onClick: () => openAddUser({ ctx, limit: state.limit }),
      }))
      : null,
  }));

  if (!session || !session.workspaceId) {
    container.appendChild(emptyState({
      title: t('users.unlinkedTitle'),
      hint: t('users.unlinkedHint'),
    }));
    return;
  }

  const holder = el('div', { class: 'stack' });
  container.appendChild(holder);
  holder.appendChild(el('p', { class: 'muted' }, t('common.loading')));

  let response = null;
  try {
    response = await api.listUsers(session.token);
  } catch (error) {
    holder.replaceChildren();
    if (error instanceof api.SyncHttpError && (error.status === 401 || error.status === 403)) {
      holder.appendChild(emptyState({
        title: t('users.loginTitle'),
        hint: t('users.loginHint'),
        actionLabel: t('sync.login'),
        onAction: () => app.openLogin('expired'),
      }));
      return;
    }
    holder.appendChild(emptyState({
      title: t('users.errorTitle'),
      hint: t('users.errorHint'),
      actionLabel: t('sync.retry'),
      onAction: () => ctx.rerender(),
    }));
    return;
  }

  const users = response.users || [];
  state.limit = Number(response.limit) || 5;
  // Remember id -> name locally so documents and the audit trail can name the person.
  // It lives in meta, not settings: it is a local display cache (never synced), and
  // saving it into settings bumped the settings rev and wrote an audit row on every
  // visit to this page. Readers merge meta over any legacy settings copy.
  const names = {};
  for (const user of users) names[user.id] = user.displayName || user.username;
  await ctx.store.setMeta('userNames', names).catch(() => {});
  holder.replaceChildren();
  const rows = el('div', { class: 'stack' });
  for (const user of users) {
    const title = `${user.displayName} (${user.username})${user.current ? ` — ${t('users.you')}` : ''}`;
    const parts = [
      user.lastSeenAt ? t('sync.devicesLastSeen', { date: dateTime(user.lastSeenAt) }) : t('users.never'),
      t('users.deviceCount', { count: digits(user.deviceCount || 0) }),
    ];
    if (!user.active) parts.push(t('users.disabled'));
    if (user.mustChangePin) parts.push(t('users.mustChangePin'));
    rows.appendChild(el('div', { class: 'user-row' },
      el('div', { class: 'user-row__head' },
        el('strong', { class: 'user-row__title' }, title),
        el('span', { class: 'user-row__subtitle' }, parts.join(' · '))),
      el('div', { class: 'user-row__actions' },
        button({ label: t('users.devices'), tone: 'ghost', onClick: () => openDevices({ ctx, user, token: session.token }) }),
        button({
          label: t('users.resetPin'),
          tone: 'ghost',
          onClick: () => openResetPin({ ctx, user, token: session.token }),
        }),
        user.current
          ? null
          : button({
            label: user.active ? t('users.disable') : t('users.enable'),
            tone: user.active ? 'danger' : 'ghost',
            onClick: () => toggleActive({ ctx, user, token: session.token }),
          }))));
  }
  holder.appendChild(card({
    title: t('users.title'),
    // The cap counts ACTIVE users only, so the counter does too: a disabled
    // user must not make the screen claim the limit is already reached.
    subtitle: t('users.count', { count: digits(users.filter((user) => user.active).length), limit: digits(state.limit) }),
    children: rows,
  }));
  holder.appendChild(el('p', { class: 'muted' }, t('users.hint')));
}

const state = { limit: 5 };

function pinFields() {
  const values = { pin: '', confirm: '' };
  const errorNode = el('div', {});
  const body = el('div', { class: 'stack' },
    field({
      label: t('users.pin'),
      control: textInput({ type: 'password', dir: 'ltr', onInput: (value) => { values.pin = value; } }),
      hint: t('users.pinHint'),
    }),
    field({
      label: t('users.pinConfirm'),
      control: textInput({ type: 'password', dir: 'ltr', onInput: (value) => { values.confirm = value; } }),
    }),
    errorNode);
  return { values, errorNode, body };
}

function validatePin({ values, errorNode }) {
  if (!values.pin || normalizePinDigits(values.pin).length < 6) {
    errorNode.replaceChildren(inlineError(t('users.pinTooShort')));
    return false;
  }
  if (normalizePinDigits(values.pin) !== normalizePinDigits(values.confirm)) {
    errorNode.replaceChildren(inlineError(t('users.pinMismatch')));
    return false;
  }
  return true;
}

function openAddUser({ ctx, limit }) {
  const display = { name: '', username: '' };
  const pin = pinFields();
  const body = el('div', { class: 'stack' },
    field({
      label: t('users.displayName'),
      control: textInput({ onInput: (value) => { display.name = value; } }),
    }),
    field({
      label: t('users.username'),
      control: textInput({ dir: 'ltr', onInput: (value) => { display.username = value; } }),
      hint: t('users.usernameHint'),
    }),
    pin.body);
  const sheet = openSheet({
    title: t('users.add'),
    content: body,
    actions: [
      { label: t('common.cancel'), onClick: () => {} },
      {
        label: t('common.save'),
        primary: true,
        closeOnClick: false,
        onClick: async () => {
          if (!display.name.trim() || !display.username.trim()) {
            sheet.showError(t('users.nameRequired'));
            return;
          }
          if (!isValidUsername(display.username)) {
            sheet.showError(t('users.usernameInvalid'));
            return;
          }
          if (!validatePin(pin)) { sheet.showError(pin.errorNode.textContent); return; }
          try {
            const session = getSession();
            await api.createUser({
              displayName: display.name.trim(),
              username: display.username.trim(),
              pin: normalizePinDigits(pin.values.pin),
            }, session.token);
            toast(t('users.created'), { tone: 'success' });
            sheet.close();
            ctx.rerender();
          } catch (error) {
            sheet.showError(userErrorText(error, limit));
          }
        },
      },
    ],
  });
}

function openResetPin({ ctx, user, token }) {
  const pin = pinFields();
  const sheet = openSheet({
    title: t('users.resetPin'),
    content: el('div', { class: 'stack' },
      el('p', { class: 'muted' }, t('users.resetPinHint', { name: user.displayName })),
      pin.body),
    actions: [
      { label: t('common.cancel'), onClick: () => {} },
      {
        label: t('users.resetPin'),
        primary: true,
        closeOnClick: false,
        onClick: async () => {
          if (!validatePin(pin)) { sheet.showError(pin.errorNode.textContent); return; }
          try {
            await api.updateUser(user.id, { pin: normalizePinDigits(pin.values.pin) }, token);
            toast(t('users.pinReset'), { tone: 'success' });
            sheet.close();
            ctx.rerender();
          } catch (error) {
            sheet.showError(userErrorText(error, state.limit));
          }
        },
      },
    ],
  });
}

function toggleActive({ ctx, user, token }) {
  if (user.active) {
    confirmSheet({
      title: t('users.disable'),
      message: t('users.disableConfirm', { name: user.displayName }),
      confirmLabel: t('users.disable'),
      tone: 'danger',
      onConfirm: async () => {
        try {
          await api.updateUser(user.id, { active: false }, token);
          toast(t('users.disabledToast'), { tone: 'success' });
          ctx.rerender();
        } catch (error) {
          toast(userErrorText(error, state.limit), { tone: 'error' });
        }
      },
    });
    return;
  }
  (async () => {
    try {
      await api.updateUser(user.id, { active: true }, token);
      toast(t('users.enabledToast'), { tone: 'success' });
      ctx.rerender();
    } catch (error) {
      toast(userErrorText(error, state.limit), { tone: 'error' });
    }
  })();
}

async function openDevices({ ctx, user, token }) {
  const holder = el('div', { class: 'stack' }, el('p', { class: 'muted' }, t('common.loading')));
  const sheet = openSheet({ title: `${t('users.devices')} · ${user.displayName}`, content: holder, size: 'tall' });
  try {
    const response = await api.listDevices(token);
    const mine = (response.devices || []).filter((device) => device.userId === user.id || device.user_id === user.id);
    const rows = el('div', { class: 'stack' });
    if (!mine.length) {
      rows.appendChild(el('p', { class: 'muted' }, t('users.noDevices')));
    }
    for (const device of mine) {
      rows.appendChild(listRow({
        title: `${device.label} (${device.code})${device.current ? ` — ${t('sync.devicesCurrent')}` : ''}`,
        subtitle: device.revokedAt
          ? t('sync.devicesRevokedAt', { date: dateTime(device.revokedAt) })
          : t('sync.devicesLastSeen', { date: device.lastSeenAt ? dateTime(device.lastSeenAt) : t('sync.never') }),
        trailing: device.revokedAt
          ? button({
            label: t('sync.devicesUnrevoke'),
            tone: 'primary',
            onClick: () => {
              confirmSheet({
                title: t('sync.devicesUnrevoke'),
                message: t('sync.devicesUnrevokeConfirm', { label: device.label }),
                confirmLabel: t('sync.devicesUnrevoke'),
                onConfirm: async () => {
                  try {
                    await api.unrevokeDevice(device.id, token);
                    toast(t('sync.devicesUnrevoked'), { tone: 'success' });
                    sheet.close();
                    ctx.rerender();
                  } catch (error) {
                    toast(t('sync.devicesErrorHint'), { tone: 'error' });
                  }
                },
              });
            },
          })
          : device.current
            ? null
            : button({
            label: t('sync.devicesRevoke'),
            tone: 'danger',
            onClick: () => {
              confirmSheet({
                title: t('sync.devicesRevoke'),
                message: t('sync.devicesRevokeConfirm', { label: device.label }),
                confirmLabel: t('sync.devicesRevoke'),
                tone: 'danger',
                onConfirm: async () => {
                  try {
                    await api.revokeDevice(device.id, token);
                    toast(t('sync.devicesRevoked'), { tone: 'success' });
                    sheet.close();
                    ctx.rerender();
                  } catch (error) {
                    toast(t('sync.devicesErrorHint'), { tone: 'error' });
                  }
                },
              });
            },
          }),
      }));
    }
    holder.replaceChildren(rows);
  } catch (error) {
    holder.replaceChildren(el('p', { class: 'inline-error' }, t('users.devicesError')));
  }
}

function userErrorText(error, limit) {
  const code = error instanceof api.SyncHttpError ? error.code : '';
  if (code === 'user-limit') return t('users.limitReached', { limit: digits(limit || 5) });
  if (code === 'username-taken') return t('users.usernameTaken');
  if (code === 'pin-too-short') return t('users.pinTooShort');
  if (code === 'last-active-user') return t('users.lastActive');
  if (code === 'invalid-username') return t('users.usernameInvalid');
  return t('users.errorHint');
}
