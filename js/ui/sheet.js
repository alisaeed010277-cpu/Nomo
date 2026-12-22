// Bottom sheets with a real history state, so one Back press closes the sheet
// and never exits the app from inside it.

import { t } from '../i18n/ar.js';
import { toast } from './toast.js';
import { isEditDeletePassword, EDIT_DELETE_PASSWORD } from '../store.js';

export { EDIT_DELETE_PASSWORD };

const stack = [];
// Closing a sheet pops the history entry we pushed; that popstate must not close the
// sheet underneath it, so the next pop event is consumed instead.
let pendingHistoryPops = 0;

function sheetHost() {
  let host = document.getElementById('sheet-host');
  if (!host) {
    host = document.createElement('div');
    host.id = 'sheet-host';
    host.className = 'sheet-host';
    document.body.appendChild(host);
  }
  return host;
}

export function sheetDepth() {
  return stack.length;
}

export function closeTopSheet(fromHistory, force) {
  const top = stack[stack.length - 1];
  if (top && top.dirty === true && !force) {
    // × , backdrop, Escape and a history pop all land here: say why instead of
    // dropping the draft. The explicit «إلغاء» button passes force.
    toast(t('common.unsavedBlock'), { tone: 'warning' });
    return false;
  }
  const entry = stack.pop();
  if (!entry) return false;
  entry.node.classList.remove('sheet--open');
  entry.backdrop.classList.remove('sheet-backdrop--open');
  if (!fromHistory && entry.pushedState) {
    pendingHistoryPops += 1;
    history.back();
  }
  setTimeout(() => {
    entry.node.remove();
    entry.backdrop.remove();
    document.dispatchEvent(new Event('pt:sheet-closed'));
  }, 180);
  if (typeof entry.onClose === 'function') entry.onClose();
  clearUnsavedIfEmpty();
  return true;
}

/** Closes the top sheet without touching history (used when the route itself changes). */
export function closeSheetSilently() {
  const entry = stack.pop();
  if (!entry) return false;
  entry.node.classList.remove('sheet--open');
  entry.backdrop.classList.remove('sheet-backdrop--open');
  setTimeout(() => {
    entry.node.remove();
    entry.backdrop.remove();
    document.dispatchEvent(new Event('pt:sheet-closed'));
  }, 180);
  if (typeof entry.onClose === 'function') entry.onClose();
  return true;
}

// A module-level mirror on globalThis: whichever copy of this module the views and the
// router end up holding, the answer about unsaved work is the same one.
export function setUnsaved(value) {
  globalThis.__nomoUnsaved = Boolean(value);
  if (!value) stack.forEach((entry) => { entry.dirty = false; });
}

export function hasDirtySheet() {
  return stack.some((entry) => entry.dirty === true) || globalThis.__nomoUnsaved === true;
}

function clearUnsavedIfEmpty() {
  if (!stack.length) globalThis.__nomoUnsaved = false;
}

export function closeAllSheets() {
  while (stack.length) {
    const entry = stack.pop();
    entry.node.remove();
    entry.backdrop.remove();
    if (typeof entry.onClose === 'function') entry.onClose();
  }
  clearUnsavedIfEmpty();
}

/**
 * Opens a sheet.
 * options: { title, subtitle, content (Node), actions: [{label, tone, onClick, primary}],
 *            size: 'auto'|'full', onClose, id }
 */
export function openSheet(options) {
  const host = sheetHost();
  const backdrop = document.createElement('div');
  backdrop.className = 'sheet-backdrop';
  const node = document.createElement('section');
  node.className = `sheet sheet--${options.size || 'auto'}`;
  node.setAttribute('role', 'dialog');
  node.setAttribute('aria-modal', 'true');
  node.setAttribute('aria-label', options.title || '');

  const handle = document.createElement('div');
  handle.className = 'sheet__handle';
  node.appendChild(handle);

  const header = document.createElement('header');
  header.className = 'sheet__header';
  const titleWrap = document.createElement('div');
  const title = document.createElement('h2');
  title.className = 'sheet__title';
  title.textContent = options.title || '';
  titleWrap.appendChild(title);
  if (options.subtitle) {
    const subtitle = document.createElement('p');
    subtitle.className = 'sheet__subtitle';
    subtitle.textContent = options.subtitle;
    titleWrap.appendChild(subtitle);
  }
  header.appendChild(titleWrap);
  const closeButton = document.createElement('button');
  closeButton.type = 'button';
  closeButton.className = 'icon-button';
  closeButton.setAttribute('aria-label', t('common.close'));
  closeButton.textContent = '×';
  closeButton.addEventListener('click', () => closeTopSheet());
  header.appendChild(closeButton);
  node.appendChild(header);

  const body = document.createElement('div');
  body.className = 'sheet__body';
  if (options.content) body.appendChild(options.content);
  node.appendChild(body);

  if (options.summary) {
    const summary = document.createElement('div');
    summary.className = 'sheet__summary';
    summary.appendChild(options.summary);
    node.appendChild(summary);
  }

  if (options.actions && options.actions.length) {
    const footer = document.createElement('footer');
    footer.className = 'sheet__footer';
    for (const action of options.actions) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = `button ${action.primary ? 'button--primary' : 'button--ghost'}${action.tone ? ` button--${action.tone}` : ''}`;
      button.textContent = action.label;
      if (action.disabled) button.disabled = true;
      button.addEventListener('click', async () => {
        if (action.closeOnClick !== false) closeTopSheet();
        if (typeof action.onClick === 'function') await action.onClick();
      });
      footer.appendChild(button);
    }
    node.appendChild(footer);
  }

  host.appendChild(backdrop);
  host.appendChild(node);
  const entry = { node, backdrop, onClose: options.onClose, pushedState: true, dirty: false, id: options.id || `sheet-${stack.length + 1}` };
  stack.push(entry);
  history.pushState({ sheet: entry.id }, '');
  backdrop.addEventListener('click', () => closeTopSheet());
  requestAnimationFrame(() => {
    backdrop.classList.add('sheet-backdrop--open');
    node.classList.add('sheet--open');
    const focusable = node.querySelector('input, select, textarea, button');
    if (focusable && options.focus !== false) focusable.focus({ preventScroll: true });
  });
  return {
    node,
    body,
    close: () => closeTopSheet(),
    setBusy: (busy) => node.classList.toggle('sheet--busy', Boolean(busy)),
    // The router asks whether a sheet holds unsaved work before a route change
    // closes it: a draft is never thrown away without a word.
    setDirty: (value) => { entry.dirty = Boolean(value); },
    isDirty: () => entry.dirty === true,
  };
}

/** Confirmation sheet with an optional typed confirmation. Resolves true when confirmed. */
export function confirmSheet({ title, message, confirmLabel, cancelLabel, tone, requireText, expected, expectedLabel, requirePassword, onConfirm, extraContent, validate }) {
  return new Promise((resolve) => {
    const content = document.createElement('div');
    const text = document.createElement('p');
    text.className = 'sheet__message';
    text.textContent = message || '';
    content.appendChild(text);
    // Optional caller-built controls (e.g. the date a cheque actually bounced) sit
    // between the message and the password, so the choice is made before confirming.
    if (extraContent) content.appendChild(extraContent);
    let input = null;
    if (requireText || requirePassword) {
      const field = document.createElement('label');
      field.className = 'field';
      const label = document.createElement('span');
      label.className = 'field__label';
      label.textContent = requirePassword ? t('common.enterPasswordToConfirm') : (expectedLabel || '');
      input = document.createElement('input');
      input.className = 'input';
      // The edit/delete password is typed masked: stars while typing (3.3.11).
      input.type = requirePassword ? 'password' : 'text';
      if (requirePassword) input.inputMode = 'numeric';
      input.autocomplete = 'off';
      field.appendChild(label);
      field.appendChild(input);
      const error = document.createElement('span');
      error.className = 'field__error';
      error.hidden = true;
      error.textContent = t(requirePassword ? 'validation.passwordMismatch' : 'validation.confirmMismatch');
      field.appendChild(error);
      content.appendChild(field);
    }
    let confirmed = false;
    const sheet = openSheet({
      title,
      content,
      onClose: () => resolve(confirmed),
      actions: [
        { label: cancelLabel || t('common.cancel'), onClick: () => {} },
        {
          label: confirmLabel || t('common.confirm'),
          primary: !tone || tone === 'danger',
          tone,
          closeOnClick: false,
          onClick: () => {
            // extra fields are checked before the password, so a missing date is
            // fixed in place instead of after a correct password was already typed
            if (typeof validate === 'function' && !validate()) return;
            if (requirePassword && input && !isEditDeletePassword(input.value)) {
              input.classList.add('input--error');
              const error = input.parentElement && input.parentElement.querySelector('.field__error');
              if (error) error.hidden = false;
              input.focus();
              return;
            }
            if (requireText && input && input.value.trim() !== String(expected || '').trim()) {
              input.classList.add('input--error');
              const error = input.parentElement && input.parentElement.querySelector('.field__error');
              if (error) error.hidden = false;
              input.focus();
              return;
            }
            confirmed = true;
            closeTopSheet();
            // callers may pass onConfirm (fire and forget) or await the returned promise;
            // both paths run exactly once.
            if (typeof onConfirm === 'function') {
              Promise.resolve()
                .then(() => onConfirm())
                .catch(() => {});
            }
          },
        },
      ],
    });
    if (input) {
      input.addEventListener('input', () => {
        input.classList.remove('input--error');
        const error = input.parentElement && input.parentElement.querySelector('.field__error');
        if (error) error.hidden = true;
      });
    }
    sheet.node.setAttribute('data-tone', tone || 'default');
  });
}

/**
 * Gate for editing an existing record (3.3.11): resolves true only when the
 * fixed edit/delete password was entered correctly; a wrong password shows
 * an Arabic error inside the sheet and nothing is saved.
 */
export function requirePasswordSheet({ title, message, confirmLabel } = {}) {
  return confirmSheet({
    title: title || t('common.editPasswordTitle'),
    message: message || t('common.editPasswordMessage'),
    confirmLabel: confirmLabel || t('common.confirm'),
    requirePassword: true,
  });
}

window.addEventListener('popstate', () => {
  if (pendingHistoryPops > 0) {
    pendingHistoryPops -= 1;
    return;
  }
  if (stack.length) closeTopSheet(true);
});

window.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && stack.length) {
    event.preventDefault();
    closeTopSheet();
  }
});
