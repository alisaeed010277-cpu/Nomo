// Bottom sheets with history integration: Back closes the top sheet first.
import { ar } from '../i18n/ar.js';
import { esc } from './format.js';

const stack = [];
let suppressPop = false;

window.addEventListener('popstate', () => {
  if (suppressPop) { suppressPop = false; return; }
  const top = stack[stack.length - 1];
  if (top) top.close(true);
});

export function openSheet({ title, bodyHtml, onMount }) {
  const backdrop = document.createElement('div');
  backdrop.className = 'sheet-backdrop';
  backdrop.innerHTML = `
    <div class="sheet" role="dialog" aria-modal="true" aria-label="${esc(title)}">
      <div class="sheet-handle"></div>
      <div class="sheet-head"><h2>${esc(title)}</h2>
        <button class="btn ghost" data-close aria-label="${esc(ar.close)}">✕</button></div>
      <div class="sheet-body">${bodyHtml}</div>
    </div>`;
  document.body.appendChild(backdrop);
  document.body.style.overflow = 'hidden';
  history.pushState({ sheet: true }, '');
  const sheet = {
    el: backdrop,
    body: backdrop.querySelector('.sheet-body'),
    close(fromPop = false) {
      const i = stack.indexOf(sheet);
      if (i >= 0) stack.splice(i, 1);
      backdrop.remove();
      if (!stack.length) document.body.style.overflow = '';
      if (!fromPop) { suppressPop = true; history.back(); }
      if (sheet.onClose) sheet.onClose();
    },
    onClose: null,
  };
  stack.push(sheet);
  backdrop.addEventListener('click', (e) => { if (e.target === backdrop) sheet.close(); });
  backdrop.querySelector('[data-close]').addEventListener('click', () => sheet.close());
  if (onMount) onMount(sheet);
  const first = backdrop.querySelector('input,select,textarea,button:not([data-close])');
  if (first && window.innerWidth >= 768) first.focus();
  return sheet;
}

export function confirmSheet({ title, message, confirmLabel, danger, typeToConfirm }) {
  return new Promise((resolve) => {
    const sheet = openSheet({
      title,
      bodyHtml: `
        <p>${esc(message)}</p>
        ${typeToConfirm ? `<div class="field"><label>${esc(ar.typeToConfirm)}: <b>${esc(typeToConfirm)}</b></label>
          <input id="confirm-type" autocomplete="off"></div>` : ''}
        <div class="sheet-actions">
          <button class="btn ${danger ? 'danger' : ''}" id="confirm-yes">${esc(confirmLabel || ar.confirm)}</button>
          <button class="btn secondary" id="confirm-no">${esc(ar.cancel)}</button>
        </div>`,
      onMount(s) {
        const yes = s.body.querySelector('#confirm-yes');
        const input = s.body.querySelector('#confirm-type');
        if (input) {
          yes.disabled = true;
          input.addEventListener('input', () => { yes.disabled = input.value.trim() !== typeToConfirm; });
        }
        yes.addEventListener('click', () => { s.close(); resolve(true); });
        s.body.querySelector('#confirm-no').addEventListener('click', () => { s.close(); resolve(false); });
      },
    });
    sheet.onClose = () => resolve(false);
  });
}
