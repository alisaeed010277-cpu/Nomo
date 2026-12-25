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

/**
 * Closes ONE specific sheet, by identity — never "whatever is on top".
 * A save that finishes while another sheet (picker, confirm) sits over its editor
 * used to close that other sheet and leave the saved editor open behind it.
 * Closing an already-closed sheet is a no-op, so a second completion can never
 * close the next sheet either.
 * options: { fromHistory, force (discard a dirty draft), silent (no history pop),
 *            allowBusy (the sheet's own running action closing it on completion) }
 */
function closeEntry(entry, { fromHistory = false, force = false, silent = false, allowBusy = false } = {}) {
  const index = stack.indexOf(entry);
  if (index === -1) return false;
  if (entry.busy === true && !allowBusy && !silent) {
    // A save is running inside this sheet: closing it now would leave the save
    // completing over whatever opens next. Say so and stay.
    toast(t('common.savingWait'), { tone: 'warning' });
    return false;
  }
  if (entry.dirty === true && !force && !silent) {
    // × , backdrop, Escape and a history pop all land here: say why instead of
    // dropping the draft. The explicit «إلغاء» button passes force.
    toast(t('common.unsavedBlock'), { tone: 'warning' });
    return false;
  }
  // Sheets opened over this one (a picker over its editor) belong to it:
  // closing the editor underneath must not leave the picker orphaned over
  // the list, writing into a draft that no longer exists.
  const above = stack.slice(index + 1).filter((entryAbove) => entryAbove.child === true);
  for (const orphan of above) {
    stack.splice(stack.indexOf(orphan), 1);
    orphan.node.classList.remove('sheet--open');
    orphan.backdrop.classList.remove('sheet-backdrop--open');
    setTimeout(() => { orphan.node.remove(); orphan.backdrop.remove(); }, 180);
    if (typeof orphan.onClose === 'function') orphan.onClose();
  }
  stack.splice(index, 1);
  entry.node.classList.remove('sheet--open');
  entry.backdrop.classList.remove('sheet-backdrop--open');
  if (!silent && !fromHistory && entry.pushedState) {
    // Saving an editor while its child picker is open closes both: their
    // history entries must pop together, or the next two Back presses land
    // on dead entries and do nothing. Only a contiguous top segment (this
    // sheet plus its children, nothing else above) can pop as one jump.
    const segmentSize = 1 + above.length;
    // After removing this sheet and its children, stack.length === index
    // exactly when that segment was the top of the stack.
    if (stack.length === index) {
      pendingHistoryPops += 1;
      if (segmentSize > 1 && typeof history.go === 'function') history.go(-segmentSize);
      else history.back();
    }
  }
  // A sheet closed from underneath another keeps its history entry (a middle entry
  // cannot be popped); the pop that later lands on it is consumed by the closing
  // sheet above it, exactly like the pendingHistoryPops path.
  setTimeout(() => {
    entry.node.remove();
    entry.backdrop.remove();
    document.dispatchEvent(new Event('pt:sheet-closed'));
  }, 180);
  if (typeof entry.onClose === 'function') entry.onClose();
  return true;
}

export function closeTopSheet(fromHistory, force) {
  const top = stack[stack.length - 1];
  if (!top) return false;
  return closeEntry(top, { fromHistory: Boolean(fromHistory), force: Boolean(force) });
}

/**
 * Closes a sheet without touching history (used when the route itself changes).
 * Pass the sheet handle to close that sheet; with no handle, the top sheet.
 */
export function closeSheetSilently(sheet) {
  if (sheet && typeof sheet.closeSilently === 'function') return sheet.closeSilently();
  const top = stack[stack.length - 1];
  if (!top) return false;
  return closeEntry(top, { silent: true });
}

// Unsaved work outside a sheet (a settings card, the document editor's own
// flag) is registered PER OWNER, never as one global boolean: saving one
// settings card used to clear the guard of every other card, so leaving the
// page then dropped the other card's draft without a word (3.3.27). Each
// owner marks and clears only its own key; the route guard asks whether ANY
// key (or any dirty sheet) is still outstanding. The registry lives on
// globalThis so whichever copy of this module the views and the router end
// up holding, the answer about unsaved work is the same one.
function unsavedKeys() {
  if (!(globalThis.__nomoUnsavedKeys instanceof Set)) {
    globalThis.__nomoUnsavedKeys = new Set();
  }
  return globalThis.__nomoUnsavedKeys;
}

export function setUnsaved(value, key = 'default') {
  const keys = unsavedKeys();
  if (value) keys.add(key);
  else keys.delete(key);
  // Kept as a derived mirror for anything still reading the old boolean.
  globalThis.__nomoUnsaved = keys.size > 0;
}

/** True while the named owner (or, with no key, any owner) holds unsaved work. */
export function hasUnsaved(key) {
  const keys = unsavedKeys();
  return key === undefined ? keys.size > 0 : keys.has(key);
}

/** True while some OTHER owner than `key` still holds unsaved work. */
export function hasUnsavedExcept(key) {
  for (const held of unsavedKeys()) {
    if (held !== key) return true;
  }
  return false;
}

export function hasDirtySheet() {
  return stack.some((entry) => entry.dirty === true) || hasUnsaved();
}

export function closeAllSheets() {
  while (stack.length) {
    const entry = stack.pop();
    entry.node.remove();
    entry.backdrop.remove();
    if (typeof entry.onClose === 'function') entry.onClose();
  }
  // Keyed guards are NOT cleared here: they belong to owners outside the
  // sheet stack (settings cards), and closing sheets must not forgive them.
  // An owner that lives in a sheet clears its own key from its onClose.
}

/**
 * Opens a sheet.
 * options: { title, subtitle, content (Node), actions: [{label, tone, onClick, primary}],
 *            size: 'auto'|'full', onClose, id }
 */
export function openSheet(options) {
  // One sheet per title/key at a time, on EVERY screen: a double tap on
  // «جديد»/«تعديل» (or an async opener completing twice) must not stack two
  // editors, two pickers or two confirms. The second call gets the sheet
  // that is already open; its draft is the one the user sees.
  const dedupeKey = options.allowDuplicate ? null : (options.key || options.title || null);
  if (dedupeKey) {
    const existing = stack.find((entry) => entry.dedupeKey === dedupeKey);
    if (existing && existing.handle) return existing.handle;
  }
  const host = sheetHost();
  const backdrop = document.createElement('div');
  backdrop.className = 'sheet-backdrop';
  const node = document.createElement('section');
  node.className = `sheet sheet--${options.size || 'auto'}`;
  node.setAttribute('role', 'dialog');
  node.setAttribute('aria-modal', 'true');
  node.setAttribute('aria-label', options.title || '');
  // The entry exists before any button is wired, so every close path below can
  // name THIS sheet instead of closing whichever sheet is on top at click time.
  const entry = {
    node, backdrop, onClose: options.onClose, pushedState: true,
    dirty: false, busy: false, child: options.child === true, id: options.id || `sheet-${stack.length + 1}`,
    dedupeKey, handle: null, errorNode: null,
  };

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
  closeButton.addEventListener('click', () => closeEntry(entry));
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
    // Save errors live HERE, beside the save button the user just pressed —
    // never only at the top of a long form they have scrolled past.
    const errorNode = document.createElement('p');
    errorNode.className = 'sheet__save-error inline-error';
    errorNode.setAttribute('role', 'alert');
    errorNode.hidden = true;
    entry.errorNode = errorNode;
    node.appendChild(errorNode);
    const footer = document.createElement('footer');
    footer.className = 'sheet__footer';
    const actionButtons = [];
    for (const action of options.actions) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = `button ${action.primary ? 'button--primary' : 'button--ghost'}${action.tone ? ` button--${action.tone}` : ''}`;
      button.textContent = action.label;
      if (action.disabled) button.disabled = true;
      actionButtons.push(button);
      button.addEventListener('click', async () => {
        // ONE busy flag for the whole sheet, not one per button: «حفظ» and
        // «حفظ وجديد» are the same save, so a second tap on the OTHER button
        // (or on «إلغاء») while the first is running must not start it again.
        if (entry.busy) return;
        entry.busy = true;
        if (entry.errorNode) entry.errorNode.hidden = true;
        const wasDisabled = actionButtons.map((item) => item.disabled);
        actionButtons.forEach((item) => { item.disabled = true; });
        node.classList.add('sheet--busy');
        try {
          if (action.closeOnClick !== false) {
            // «إلغاء» is the explicit discard: it closes a dirty draft on
            // purpose. Every other implicit close (×, backdrop, Back,
            // Escape, route change) refuses while dirty.
            const discard = action.forceClose === true || action.label === t('common.cancel');
            closeEntry(entry, { allowBusy: true, force: discard });
          }
          if (typeof action.onClick === 'function') await action.onClick();
        } catch (error) {
          // An uncaught save failure shows at the save button, not silence.
          const message = error && error.code && t(error.code) !== error.code
            ? t(error.code)
            : String((error && error.message) || error || t('status.error'));
          if (entry.errorNode) {
            entry.errorNode.textContent = message;
            entry.errorNode.hidden = false;
          }
          toast(message, { tone: 'danger', duration: 6000 });
        } finally {
          entry.busy = false;
          node.classList.remove('sheet--busy');
          actionButtons.forEach((item, index) => { item.disabled = wasDisabled[index]; });
        }
      });
      footer.appendChild(button);
    }
    node.appendChild(footer);
  }

  // Every editor sheet tracks its own draft: any input/change inside a sheet
  // with actions marks it dirty, so × / backdrop / Back / Escape / route
  // change refuse with a word instead of silently dropping the draft — on
  // every screen, not only the document editor. Pickers (child, no actions)
  // and confirms (trackDirty: false) are exempt: their search/password
  // typing is not a draft.
  if (options.actions && options.actions.length && options.trackDirty !== false) {
    const markDirty = () => { entry.dirty = true; };
    node.addEventListener('input', markDirty, true);
    node.addEventListener('change', markDirty, true);
  }
  host.appendChild(backdrop);
  host.appendChild(node);
  stack.push(entry);
  // «حفظ وجديد» closes the saved editor silently and opens the next one in
  // its place: reusing that editor's history entry keeps ONE entry for the
  // pair, so cancelling the fresh editor pops straight to the list instead
  // of landing on the saved editor's dead entry (3.3.27).
  if (!options.reuseHistoryEntry) history.pushState({ sheet: entry.id }, '');
  backdrop.addEventListener('click', () => closeEntry(entry));
  requestAnimationFrame(() => {
    backdrop.classList.add('sheet-backdrop--open');
    node.classList.add('sheet--open');
    const focusable = node.querySelector('input, select, textarea, button');
    if (focusable && options.focus !== false) focusable.focus({ preventScroll: true });
  });
  const sheetHandle = {
    node,
    body,
    // Identity closes: this sheet, wherever it sits in the stack. allowBusy because
    // the caller is usually this sheet's own save finishing (afterSave, picker pick).
    // A programmatic close is the owner's decision (saved, picked, confirmed),
    // so it clears the dirty flag it created; implicit closes still refuse.
    close: (force) => {
      entry.dirty = false;
      return closeEntry(entry, { force: true, allowBusy: true });
    },
    // Show a save/validation error beside the footer buttons.
    showError: (message) => {
      if (entry.errorNode) {
        entry.errorNode.textContent = String(message || '');
        entry.errorNode.hidden = !message;
      }
      if (message) toast(String(message), { tone: 'danger', duration: 6000 });
    },
    closeSilently: () => closeEntry(entry, { silent: true }),
    isBusy: () => entry.busy === true,
    setBusy: (busy) => node.classList.toggle('sheet--busy', Boolean(busy)),
    // The router asks whether a sheet holds unsaved work before a route change
    // closes it: a draft is never thrown away without a word.
    setDirty: (value) => { entry.dirty = Boolean(value); },
    isDirty: () => entry.dirty === true,
  };
  entry.handle = sheetHandle;
  return sheetHandle;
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
      trackDirty: false,
      // Each confirm carries its own promise; deduping it against another
      // open confirm would leave this caller awaiting forever. Double-tap
      // on the same button is already stopped by the click guard.
      allowDuplicate: true,
      onClose: () => resolve(confirmed),
      actions: [
        { label: cancelLabel || t('common.cancel'), onClick: () => {} },
        {
          label: confirmLabel || t('common.confirm'),
          primary: !tone || tone === 'danger',
          tone,
          closeOnClick: false,
          onClick: () => {
            if (confirmed) return;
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
            sheet.close();
            // callers may pass onConfirm (fire and forget) or await the returned promise;
            // both paths run exactly once.
            if (typeof onConfirm === 'function') {
              Promise.resolve()
                .then(() => onConfirm())
                .catch((error) => {
                  // A confirmed write that rejects (stale rev from another
                  // tab, stock refusal) must say so, never vanish.
                  const key = error && error.code;
                  toast(key && t(key) !== key ? t(key) : t('common.saveFailed'),
                    { tone: 'danger', duration: 8000 });
                });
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
  if (!stack.length) return;
  const top = stack[stack.length - 1];
  if (!closeTopSheet(true)) {
    // Dirty/busy sheet refused the close, but Back already consumed its
    // history entry: push it back so the next Back is the same question,
    // not a route change underneath a live draft.
    history.pushState({ sheet: top.id }, '');
  }
});

window.addEventListener('keydown', (event) => {
  // main.js also handles Escape at document level (closing the top sheet and
  // preventDefault-ing): one press must close one sheet, not two.
  if (event.key === 'Escape' && stack.length && !event.defaultPrevented) {
    event.preventDefault();
    closeTopSheet();
  }
});
