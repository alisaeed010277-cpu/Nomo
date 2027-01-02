// Small DOM building blocks shared by every view. No framework, no remote assets.

import { t } from '../i18n/ar.js';
import { parseScaled, toWesternDigits, mulDivRoundHalfUp, displayFromScaled, numberInputEdit } from '../domain/money.js';
import { digits as formatDigits, dateTextFromIso, parseDateText, groupDateDigits } from './format.js';
import { openSheet, closeTopSheet, closeSheetSilently } from './sheet.js';
import { toast } from './toast.js';
import { searchIncludes } from '../domain/search.js';

export function el(tag, attrs, ...children) {
  const node = document.createElement(tag);
  const options = attrs || {};
  for (const [key, value] of Object.entries(options)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class' || key === 'className') node.className = value;
    else if (key === 'dataset') Object.assign(node.dataset, value);
    else if (key === 'style' && typeof value === 'object') Object.assign(node.style, value);
    else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2).toLowerCase(), value);
    else if (key === 'html') node.innerHTML = value;
    else if (key === 'text') node.textContent = value;
    else if (key === 'value') node.value = value;
    else if (key === 'checked' || key === 'disabled' || key === 'selected') node[key] = Boolean(value);
    else node.setAttribute(key, value === true ? '' : String(value));
  }
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    node.appendChild(typeof child === 'string' || typeof child === 'number' ? document.createTextNode(String(child)) : child);
  }
  return node;
}

export function frag(...children) {
  const node = document.createDocumentFragment();
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
}

export function clear(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
}

export function card({ title, subtitle, actions, children, className, id }) {
  const header = title || actions
    ? el('div', { class: 'card__header' },
      el('div', { class: 'card__heading' },
        title ? el('h3', { class: 'card__title' }, title) : null,
        subtitle ? el('p', { class: 'card__subtitle' }, subtitle) : null),
      actions ? el('div', { class: 'card__actions' }, actions) : null)
    : null;
  return el('section', { class: `card${className ? ` ${className}` : ''}`, id }, header, el('div', { class: 'card__body' }, children));
}

export function kpiCard({ label, value, hint, tone, delta, onClick }) {
  return el('div', {
    class: `kpi${tone ? ` kpi--${tone}` : ''}${onClick ? ' kpi--clickable' : ''}`,
    role: onClick ? 'button' : null,
    tabindex: onClick ? '0' : null,
    onClick,
  },
  el('span', { class: 'kpi__label' }, label),
  el('strong', { class: 'kpi__value' }, value),
  hint ? el('span', { class: 'kpi__hint' }, hint) : null,
  delta !== undefined && delta !== null
    ? el('span', { class: `kpi__delta kpi__delta--${deltaDirection(delta)}` }, deltaText(delta))
    : null);
}

// A delta is either a plain string (kept for older callers) or { text, dir }.
function deltaText(delta) {
  return typeof delta === 'object' ? delta.text : delta;
}

function deltaDirection(delta) {
  if (typeof delta === 'object') return delta.dir;
  const numeric = Number.parseFloat(String(delta).replace(/[^0-9.+-]/g, ''));
  return Number.isFinite(numeric) && numeric < 0 ? 'down' : 'up';
}

export function chip(label, tone) {
  return el('span', { class: `chip${tone ? ` chip--${tone}` : ''}` }, label);
}

/**
 * One run at a time, on every screen: a double tap on «جديد», «تعديل»,
 * «حفظ» or a list row whose handler is async (load, password, save) must
 * not start it twice. The button disables while its handler runs and
 * restores afterwards; synchronous handlers are unaffected.
 */
export function guardClick(node, onClick) {
  if (typeof onClick !== 'function') return onClick;
  let busy = false;
  return async (event) => {
    if (busy) return;
    busy = true;
    const wasDisabled = node.disabled;
    node.disabled = true;
    try {
      await onClick(event);
    } catch (error) {
      // Confirm-then-write paths awaited inside a button handler reject
      // here; swallowing made a refused delete/action look like nothing
      // happened. Handlers that already toast must not rethrow.
      const key = error && error.code;
      const params = (error && error.details && error.details.params) || {};
      toast(key && t(key, params) !== key ? t(key, params) : t('common.saveFailed'),
        { tone: 'danger', duration: 8000 });
    } finally {
      busy = false;
      node.disabled = wasDisabled;
    }
  };
}

export function button({ label, tone, size, onClick, disabled, type, title, className }) {
  const node = el('button', {
    type: type || 'button',
    class: `button${tone ? ` button--${tone}` : ' button--primary'}${size ? ` button--${size}` : ''}${className ? ` ${className}` : ''}`,
    disabled,
    title,
  }, label);
  if (onClick) node.addEventListener('click', guardClick(node, onClick));
  return node;
}

export function iconButton(label, glyph, onClick, extraClass) {
  const node = el('button', {
    type: 'button',
    class: `icon-button${extraClass ? ` ${extraClass}` : ''}`,
    'aria-label': label,
    title: label,
  }, glyph);
  if (onClick) node.addEventListener('click', guardClick(node, onClick));
  return node;
}

export function field({ label, control, hint, error, id }) {
  const input = el('label', { class: `field${error ? ' field--error' : ''}`, for: id });
  if (label) input.appendChild(el('span', { class: 'field__label' }, label));
  input.appendChild(control);
  if (hint) input.appendChild(el('span', { class: 'field__hint' }, hint));
  if (error) input.appendChild(el('span', { class: 'field__error' }, error));
  return input;
}

/**
 * Digits only, western, capped at `max` characters. The date and month fields call this
 * on every keystroke; it lives here because both of them are defined in this module
 * (it was missing, so typing into any date field threw and the value never updated).
 */
function digitsOnly(text, max) {
  const western = toWesternDigits(String(text === null || text === undefined ? '' : text)).replace(/[^0-9]/g, '');
  return max ? western.slice(0, max) : western;
}

/**
 * Numeric input: blank by default, decimal keypad, thousands separators while typing,
 * select all on focus. onChange receives an integer in the given scale (piasters or qty3).
 */
export function numberInput({ value, onChange, scale = 2, placeholder, id, onEnter, autofocus, disabled }) {
  const input = el('input', {
    class: 'input input--number',
    type: 'text',
    inputmode: scale === 3 ? 'decimal' : 'decimal',
    autocomplete: 'off',
    dir: 'ltr',
    id,
    placeholder: placeholder || '',
    value: displayFromScaled(value, scale),
    disabled,
  });
  const emit = (raw) => {
    const parsed = parseScaled(raw, scale);
    if (onChange) onChange(parsed);
    return parsed;
  };
  // What the field itself last showed: its grouping commas must not be
  // re-read as a decimal point when the user backspaces into them
  // (12,345 -> backspace -> «12,34» is 1,234, never 12.34).
  let shown = input.value;
  input.addEventListener('focus', () => input.select());
  input.addEventListener('input', (event) => {
    const raw = input.value;
    // ?? not ||: caret 0 (first digit just deleted) is a real position;
    // treating it as missing jumped the caret to the end and the next
    // digit landed last (1,234 -> delete 1 -> type 5 gave 2,345).
    const caret = input.selectionStart ?? raw.length;
    const { next, caret: position } = numberInputEdit(raw, caret, scale, shown, event.inputType);
    shown = next;
    // Parse what is shown, not the raw keystrokes: the fraction is already capped at
    // `scale` digits there, so the value never rounds away from the visible text.
    emit(next);
    if (next !== raw) {
      input.value = next;
      input.setSelectionRange(position, position);
    }
  });
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && onEnter) {
      event.preventDefault();
      onEnter();
    }
  });
  if (autofocus) setTimeout(() => input.focus(), 30);
  input.setScaledValue = (next) => {
    input.value = displayFromScaled(next, scale);
    shown = input.value;
  };
  return input;
}

export function textInput({ value, placeholder, onInput, id, type, maxLength, dir, onEnter }) {
  const input = el('input', {
    class: 'input',
    type: type || 'text',
    value: value === undefined || value === null ? '' : value,
    placeholder: placeholder || '',
    id,
    maxlength: maxLength,
    dir: dir || null,
    lang: type === 'date' || type === 'month' ? 'ar-EG' : null,
    autocomplete: 'off',
  });
  if (onInput) input.addEventListener('input', () => onInput(input.value, input));
  if (onEnter) {
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        onEnter();
      }
    });
  }
  return input;
}

export function textArea({ value, placeholder, onInput, rows }) {
  const node = el('textarea', { class: 'input input--area', rows: rows || 3, placeholder: placeholder || '' });
  node.value = value || '';
  if (onInput) node.addEventListener('input', () => onInput(node.value));
  return node;
}

export function selectInput({ options, value, onChange, id }) {
  const node = el('select', { class: 'input', id });
  for (const option of options) {
    const item = el('option', { value: option.value, selected: option.value === value }, option.label);
    node.appendChild(item);
  }
  node.addEventListener('change', () => onChange(node.value));
  return node;
}

export function checkbox({ label, checked, onChange, id }) {
  const input = el('input', { type: 'checkbox', class: 'checkbox__input', id, checked });
  input.addEventListener('change', () => onChange(input.checked));
  return el('label', { class: 'checkbox', for: id }, input, el('span', { class: 'checkbox__label' }, label));
}

export function searchInput({ placeholder, onInput, value }) {
  const input = el('input', {
    class: 'input input--search',
    type: 'search',
    placeholder: placeholder || t('common.search'),
    value: value || '',
    autocomplete: 'off',
  });
  input.addEventListener('input', () => onInput(input.value));
  return input;
}

/**
 * Searchable picker: a button that opens a searchable list in a sheet.
 * items: [{ value, label, sub, meta }]
 */
export function searchSelect({ items: initialItems, value, placeholder, onSelect, title, allowClear, searchPlaceholder, emptyTitle, emptyHint }) {
  const labelNode = el('span', { class: 'picker__value' });
  const button = el('button', { type: 'button', class: 'input picker' }, labelNode, el('span', { class: 'picker__caret' }, '▾'));
  let items = initialItems || [];
  let selected = value || null;
  const refresh = () => {
    const found = items.find((item) => item.value === selected);
    labelNode.textContent = found ? found.label : placeholder || t('common.choose');
    labelNode.classList.toggle('picker__value--placeholder', !found);
  };
  refresh();
  button.addEventListener('click', () => {
    const listNode = el('div', { class: 'picker-list' });
    const search = searchInput({
      placeholder: searchPlaceholder || t('common.search'),
      onInput: (text) => renderList(text),
    });
    const renderList = (text) => {
      clear(listNode);
      // Arabic-aware: احمد finds أحمد and فاطمه finds فاطمة in every
      // picker (parties, items, accounts, source invoices alike).
      const filtered = String(text || '').trim()
        ? items.filter((item) => searchIncludes(`${item.label} ${item.sub || ''} ${item.meta || ''}`, text))
        : items;
      if (allowClear) {
        listNode.appendChild(listRow({
          title: t('common.none'),
          onClick: () => {
            const changed = selected !== null;
            selected = null;
            refresh();
            // Before onSelect: it may rebuild the field and detach this
            // button, and a change dispatched on a detached node never
            // reaches the editor sheet's dirty guard.
            if (changed) button.dispatchEvent(new Event('change', { bubbles: true }));
            onSelect(null);
            sheet.close();
          },
        }));
      }
      if (filtered.length === 0) {
        listNode.appendChild(items.length === 0
          ? emptyState({ title: emptyTitle || t('common.pickerEmptyTitle'), hint: emptyHint || t('common.pickerEmptyHint') })
          : emptyState({ title: emptyTitle || t('common.noResults'), hint: emptyHint || t('common.noResultsHint') }));
      }
      for (const item of filtered) {
        listNode.appendChild(listRow({
          title: item.label,
          subtitle: item.sub,
          trailing: item.meta,
          onClick: () => {
            const changed = selected !== item.value;
            selected = item.value;
            refresh();
            // The editor draft changed even though no input fired inside it:
            // bubble a change so the sheet's dirty guard sees the draft.
            // Before onSelect, which may rebuild the field and detach this
            // button — a change on a detached node bubbles nowhere.
            if (changed) button.dispatchEvent(new Event('change', { bubbles: true }));
            onSelect(item.value, item);
            sheet.close();
          },
        }));
      }
    };
    renderList('');
    const sheet = openSheet({ title: title || t('common.choose'), content: frag(search, listNode), size: 'full', child: true });
    setTimeout(() => search.focus(), 60);
  });
  return { node: button, setItems: (next) => { items = next || []; if (!items.some((item) => item.value === selected)) selected = null; refresh(); }, setValue: (next) => { selected = next; refresh(); }, getValue: () => selected };
}

export function listRow({ title, subtitle, trailing, onClick, tone, badge }) {
  const node = el('button', {
    type: 'button',
    class: `list-row${tone ? ` list-row--${tone}` : ''}`,
    disabled: !onClick,
  },
  el('span', { class: 'list-row__main' },
    el('span', { class: 'list-row__title' }, title),
    subtitle ? el('span', { class: 'list-row__subtitle' }, subtitle) : null),
  badge ? el('span', { class: 'list-row__badge' }, badge) : null,
  trailing ? el('span', { class: 'list-row__trailing' }, trailing) : null);
  if (onClick) node.addEventListener('click', guardClick(node, onClick));
  return node;
}

export function dataTable({ columns, rows, renderCell, onRowClick, empty, compact, footer, grid, tableClass }) {
  if (!rows || rows.length === 0) return empty || emptyState({ title: t('common.noData'), hint: t('common.noDataHint') });
  if (grid) return splitTable({ columns, rows, renderCell, footer });
  const table = el('table', { class: `table${compact ? ' table--compact' : ''}${tableClass ? ` ${tableClass}` : ''}` });
  const head = el('thead');
  const headRow = el('tr');
  for (const column of columns) {
    headRow.appendChild(el('th', { class: `${column.align ? `align-${column.align} ` : ''}col-${column.key}`, scope: 'col' }, column.label));
  }
  head.appendChild(headRow);
  table.appendChild(head);
  const body = el('tbody');
  for (const row of rows) {
    const tr = el('tr', { onClick: onRowClick ? () => onRowClick(row) : null, class: onRowClick ? 'table__row--clickable' : null });
    for (const column of columns) {
      const content = renderCell ? renderCell(row, column) : row[column.key];
      tr.appendChild(el('td', { class: `${column.align ? `align-${column.align} ` : ''}col-${column.key}`, 'data-label': column.label }, content === null || content === undefined ? '' : content));
    }
    body.appendChild(tr);
  }
  table.appendChild(body);
  // A real totals row belongs to the table, not to a summary box beside it: it has to
  // line up under its own column and it has to survive printing and the Excel export.
  if (footer && footer.length) {
    const foot = el('tfoot');
    const tr = el('tr', { class: 'table__total' });
    for (const column of columns) {
      const value = footer.find((cell) => cell.key === column.key);
      tr.appendChild(el('td', { class: column.align ? `align-${column.align}` : null, 'data-label': column.label },
        value ? value.content : ''));
    }
    foot.appendChild(tr);
    table.appendChild(foot);
  }
  return el('div', { class: 'table-wrap' }, table);
}

/**
 * A report that stays a real table on a phone. The party column is its own fixed cell and
 * the values live in a lane beside it that scrolls sideways on its own, so a number can
 * never pass under the party column and be read short. The header row sits inside the lane
 * and scrolls with its own column, and the totals row is the last row of both parts.
 */
function splitTable({ columns, rows, renderCell, footer }) {
  const [pinned, ...values] = columns;
  const cell = (row, column, tag, extra = {}) => el(tag, {
    class: [column && column.align ? `align-${column.align}` : '', extra.class || ''].join(' ').trim() || null,
    ...(tag === 'td' ? { 'data-label': column ? column.label : '' } : { scope: 'col' }),
  }, extra.content !== undefined ? extra.content : (renderCell ? renderCell(row, column) : row[column.key]));

  const buildTable = (columnsForTable, { footerCell } = {}) => {
    const table = el('table', { class: 'table table--split' });
    const head = el('thead');
    const headRow = el('tr');
    for (const column of columnsForTable) headRow.appendChild(el('th', { class: column.align ? `align-${column.align}` : null, scope: 'col' }, column.label));
    head.appendChild(headRow);
    table.appendChild(head);
    const body = el('tbody');
    for (const row of rows) {
      const tr = el('tr');
      for (const column of columnsForTable) {
        const content = renderCell ? renderCell(row, column) : row[column.key];
        tr.appendChild(el('td', { class: column.align ? `align-${column.align}` : null, 'data-label': column.label },
          content === null || content === undefined ? '' : content));
      }
      body.appendChild(tr);
    }
    table.appendChild(body);
    if (footer && footer.length) {
      const foot = el('tfoot');
      const tr = el('tr', { class: 'table__total' });
      for (const column of columnsForTable) {
        const found = footerCell ? footerCell(column) : footer.find((entry) => entry.key === column.key);
        tr.appendChild(el('td', { class: column.align ? `align-${column.align}` : null, 'data-label': column.label },
          found ? found.content : ''));
      }
      foot.appendChild(tr);
      table.appendChild(foot);
    }
    return table;
  };

  const fixedTable = buildTable([pinned]);
  const laneTable = buildTable(values);
  // Two whole value columns fill the lane exactly, so a column is never left half cut at
  // either end of the scroll: the lane shows exactly two at a time.
  laneTable.style.setProperty('--grid-cols', String(values.length));
  const pinnedBox = el('div', { class: 'grid-split__pinned' }, fixedTable);
  const lane = el('div', { class: 'grid-split__lane' }, laneTable);
  const root = el('div', { class: 'grid-split' }, pinnedBox, lane);

  // The two halves are separate tables, so their rows are measured against each other and
  // both sides take the taller height. That keeps a row lined up even when a long party
  // name wraps to a second line.
  const syncHeights = () => {
    const pairs = [
      [fixedTable.querySelector('thead tr'), laneTable.querySelector('thead tr')],
      ...Array.from({ length: rows.length }, (_, index) => [
        fixedTable.querySelectorAll('tbody tr')[index],
        laneTable.querySelectorAll('tbody tr')[index],
      ]),
      [fixedTable.querySelector('tfoot tr'), laneTable.querySelector('tfoot tr')],
    ];
    for (const [left, right] of pairs) {
      if (!left || !right) continue;
      left.style.height = '';
      right.style.height = '';
      const height = Math.max(left.getBoundingClientRect().height, right.getBoundingClientRect().height);
      if (height > 0) {
        left.style.height = `${Math.ceil(height)}px`;
        right.style.height = `${Math.ceil(height)}px`;
      }
    }
  };
  requestAnimationFrame(syncHeights);
  // Keep the observer and disconnect it once the table leaves the page:
  // an unreferenced observer on a detached lane leaked on every re-render
  // and kept measuring dead rows (F-18). wasConnected guards the first
  // frames, before the caller has inserted the table.
  let wasConnected = false;
  let observer = null;
  const disconnectObserver = () => {
    if (observer) observer.disconnect();
    observer = null;
  };
  if (typeof ResizeObserver === 'function') {
    observer = new ResizeObserver(() => {
      if (root.isConnected) {
        wasConnected = true;
        syncHeights();
      } else if (wasConnected) {
        disconnectObserver();
      }
    });
    observer.observe(lane);
  }
  root.disconnectResizeObserver = disconnectObserver;
  return root;
}

export function emptyState({ title, hint, actionLabel, onAction, icon }) {
  return el('div', { class: 'empty-state' },
    el('span', { class: 'empty-state__icon', 'aria-hidden': 'true' }, icon || '•'),
    el('p', { class: 'empty-state__title' }, title),
    hint ? el('p', { class: 'empty-state__hint' }, hint) : null,
    actionLabel ? button({ label: actionLabel, onClick: onAction, size: 'sm' }) : null);
}

export function skeletonList(count = 4) {
  const wrapper = el('div', { class: 'skeleton-list' });
  for (let index = 0; index < count; index += 1) {
    wrapper.appendChild(el('div', { class: 'skeleton skeleton--row' }));
  }
  return wrapper;
}

export function sectionTitle(text, actionNode) {
  return el('div', { class: 'section-title' },
    el('h2', { class: 'section-title__text' }, text),
    actionNode || null);
}

export function segmented({ options, value, onChange }) {
  const wrapper = el('div', { class: 'segmented', role: 'tablist' });
  let current = value;
  // The strip owns its own selection state. A caller that re-renders only part of the
  // screen (the shared list screens rebuild the header and the rows on a type change)
  // would otherwise leave the highlight on the type you just left, so the screen showed
  // purchase returns under a selected «مرتجع مبيعات». Painting here keeps every caller
  // honest, and a caller that rebuilds the whole strip just replaces these nodes.
  const buttons = [];
  const paint = (current) => {
    for (const entry of buttons) {
      const active = entry.option.value === current;
      entry.node.setAttribute('aria-selected', active ? 'true' : 'false');
      entry.node.className = `segmented__item${active ? ' segmented__item--active' : ''}`;
    }
  };
  for (const option of options) {
    const node = el('button', {
      type: 'button',
      role: 'tab',
      disabled: option.disabled || undefined,
      'aria-selected': option.value === value ? 'true' : 'false',
      class: `segmented__item${option.value === value ? ' segmented__item--active' : ''}`,
      onClick: () => {
        if (option.disabled) return;
        const changed = option.value !== current;
        current = option.value;
        paint(option.value);
        // A segmented tap edits the draft without any input/change event,
        // so an editor changed ONLY here closed silently on × (3.3.27:
        // voucher direction/method, treasury kind, invoice paid-method,
        // expense scope). Bubble a change like the picker does — before
        // onChange, which often rebuilds this strip and detaches it.
        if (changed) wrapper.dispatchEvent(new Event('change', { bubbles: true }));
        onChange(option.value);
      },
    }, option.label);
    buttons.push({ node, option });
    wrapper.appendChild(node);
  }
  return wrapper;
}

export function tabs({ items, active, onChange }) {
  const wrapper = el('div', { class: 'tabs', role: 'tablist' });
  // Same reason as segmented(): the strip repaints itself so the active tab can never be
  // left behind by a caller that only rebuilds the panel below it.
  const buttons = [];
  const paint = (current) => {
    for (const entry of buttons) {
      const isActive = entry.item.value === current;
      entry.node.setAttribute('aria-selected', isActive ? 'true' : 'false');
      entry.node.className = `tabs__item${isActive ? ' tabs__item--active' : ''}`;
    }
  };
  for (const item of items) {
    const node = el('button', {
      type: 'button',
      role: 'tab',
      'aria-selected': item.value === active ? 'true' : 'false',
      class: `tabs__item${item.value === active ? ' tabs__item--active' : ''}`,
      onClick: () => {
        paint(item.value);
        onChange(item.value);
      },
    }, item.label, item.count === undefined ? null : el('span', { class: 'tabs__count' }, String(item.count)));
    buttons.push({ node, item });
    wrapper.appendChild(node);
  }
  return wrapper;
}

export function accordion({ items, openId, onToggle }) {
  const wrapper = el('div', { class: 'accordion' });
  for (const item of items) {
    const isOpen = item.id === openId;
    const header = el('button', {
      type: 'button',
      class: `accordion__header${isOpen ? ' accordion__header--open' : ''}`,
      'aria-expanded': isOpen ? 'true' : 'false',
      onClick: () => onToggle(isOpen ? null : item.id),
    }, el('span', { class: 'accordion__title' }, item.title), el('span', { class: 'accordion__caret' }, isOpen ? '−' : '+'));
    wrapper.appendChild(el('section', { class: 'accordion__item' }, header, isOpen ? el('div', { class: 'accordion__body' }, item.content) : null));
  }
  return wrapper;
}

export function progressBar(value, max) {
  const ratio = max ? Math.min(1, Math.max(0, value / max)) : 0;
  return el('div', { class: 'progress', role: 'progressbar', 'aria-valuenow': String(Math.round(ratio * 100)), 'aria-valuemin': '0', 'aria-valuemax': '100' },
    el('div', { class: 'progress__bar', style: { width: `${ratio * 100}%` } }));
}

export function inlineError(message) {
  return el('p', { class: 'inline-error', role: 'alert' }, message);
}

/**
 * A #/<division>/<view>/new route is an instruction to open an editor over
 * the list, not a place to stay. Consume it the moment the list renders:
 * the /new history entry becomes the list entry, and the editor sheet then
 * pushes its own entry over it. Cancelling pops back to the list (the
 * address never sits on /new with no editor), and after a save one Back
 * leaves the list instead of landing on /new and reopening a blank editor
 * (3.3.27). Call before opening the editor; a no-op on any other route.
 */
export function consumeNewRoute(ctx) {
  if (!ctx.route || ctx.route.id !== 'new') return false;
  const listHash = `#/${ctx.route.division}/${ctx.route.view}`;
  if (location.hash !== `${listHash}/new`) return false;
  history.replaceState(null, '', listHash);
  return true;
}

/**
 * After a successful save from a #/<division>/<view>/new route, leave that route.
 * Pass the saving sheet's handle: the close must land on THAT sheet, not on
 * whichever sheet happens to be on top when the async save finishes.
 */
export function afterSave(ctx, view, sheet) {
  if (ctx.route && ctx.route.id === 'new') {
    const target = `#/${ctx.route.division}/${view}`;
    if (location.hash === target) {
      // consumeNewRoute already turned /new into this list entry under the
      // sheet: closing the sheet pops its own entry and lands on the list,
      // so Back from here goes wherever the user was before /new.
      if (sheet && typeof sheet.close === 'function') sheet.close();
      else closeTopSheet();
    } else {
      // The saved record belongs to another list (a supplier created from
      // the customers route): /new was consumed into that route's list
      // entry under the sheet, so replace the sheet's own entry with the
      // target list and close without a pop. Back then returns to the
      // route's list — never to /new, which no longer exists.
      history.replaceState(null, '', target);
      closeSheetSilently(sheet);
    }
    ctx.rerender();
    return;
  }
  if (sheet && typeof sheet.close === 'function') sheet.close();
  else closeTopSheet();
  ctx.rerender();
}

/**
 * Square calendar button that opens the browser's native picker. The native
 * input sits invisibly over the button so a tap anywhere on the square opens
 * the calendar (showPicker is not available everywhere, a direct tap is).
 */
function calendarPickerButton({ type, value, label, disabled, onPick }) {
  const native = el('input', {
    class: 'date-field__native',
    type,
    value: value || '',
    disabled,
    tabindex: '-1',
    'aria-hidden': 'true',
  });
  // Some browsers fire only 'input' for a picker selection, others 'change';
  // listen to both so the picked value always lands in the visible field.
  native.addEventListener('change', () => onPick(native.value || ''));
  native.addEventListener('input', () => { if (native.value) onPick(native.value); });
  const button = el('button', {
    type: 'button',
    class: 'date-field__picker',
    'aria-label': label,
    title: label,
    disabled,
    onClick: (event) => {
      // A tap on the invisible native input already opens the picker by
      // itself; calling showPicker() on top of it can fight that open.
      // Only open programmatically when the button itself was activated
      // (keyboard), not when the click came through the native overlay.
      if (event.target === native) return;
      if (typeof native.showPicker === 'function') {
        try { native.showPicker(); } catch { /* the tap itself opens it */ }
      }
    },
  }, el('span', {
    class: 'date-field__icon',
    'aria-hidden': 'true',
    html: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/></svg>',
  }), native);
  return { button, native };
}

/**
 * Month text as the owner types it: '06/2027', '6/2027' and the short
 * '06/27' (clear intent, 20xx) all mean 2027-06. Ambiguous scraps
 * ('06/7', '06/202') and impossible months return null so the field can
 * refuse them visibly instead of saving an empty expiry in silence.
 */
export function parseMonthText(text) {
  const clean = toWesternDigits(String(text || '')).trim();
  const match = /^(\d{1,2})\/(\d{2}|\d{4})$/.exec(clean) || /^(\d{2})(\d{4})$/.exec(clean);
  if (!match) return null;
  const month = Number(match[1]);
  const year = match[2].length === 2 ? 2000 + Number(match[2]) : Number(match[2]);
  if (month < 1 || month > 12 || year < 1900 || year > 2200) return null;
  return `${year}-${String(month).padStart(2, '0')}`;
}

/**
 * Typed date text: '28/12/2026', '1/2/2027' and '01/02/27' are real dates;
 * '31/02/2027' is not a day that exists and returns null.
 */
export function parseTypedDateText(text) {
  const clean = toWesternDigits(String(text || '')).trim();
  const match = /^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/.exec(clean);
  if (!match) return parseDateText(clean);
  const day = match[1].padStart(2, '0');
  const month = match[2].padStart(2, '0');
  const year = match[3].length === 2 ? String(2000 + Number(match[3])) : match[3];
  return parseDateText(`${day}/${month}/${year}`);
}

function markDateInvalid(input, message) {
  if (message) {
    input.classList.add('input--error');
    input.dataset.dateInvalid = message;
    if (input.setAttribute) input.setAttribute('aria-invalid', 'true');
    if (input.setCustomValidity) input.setCustomValidity(message);
  } else {
    input.classList.remove('input--error');
    delete input.dataset.dateInvalid;
    if (input.removeAttribute) input.removeAttribute('aria-invalid');
    if (input.setCustomValidity) input.setCustomValidity('');
  }
}

/**
 * A non-empty date/month the field cannot read must never reach a save:
 * the draft behind it holds null, so saving would store an empty expiry /
 * due date under a green «تم الحفظ». The guard runs in the capture phase
 * on sheet primary buttons, first letting every date field normalize a
 * short form it can read ('06/27' -> '06/2027'), then refusing the click
 * with the reason beside the button when one is still unreadable.
 */
let dateSaveGuardInstalled = false;
function installDateSaveGuard() {
  if (dateSaveGuardInstalled || typeof document === 'undefined') return;
  dateSaveGuardInstalled = true;
  document.addEventListener('click', (event) => {
    const button = event.target && event.target.closest
      ? event.target.closest('.sheet__footer .button--primary') : null;
    if (!button) return;
    const sheet = button.closest('.sheet');
    if (!sheet) return;
    // Only fields actually on screen can block: a hidden section's date
    // (another payment method, another division) is not being saved.
    const fields = [...sheet.querySelectorAll('input[data-date-field]')]
      .filter((field) => !field.disabled && field.getClientRects().length > 0);
    for (const field of fields) {
      if (field.__validateDateField) field.__validateDateField();
    }
    const invalid = fields.find((field) => field.dataset.dateInvalid);
    if (!invalid) return;
    event.preventDefault();
    event.stopPropagation();
    const message = invalid.dataset.dateInvalid;
    const errorNode = sheet.querySelector('.sheet__save-error');
    if (errorNode) {
      errorNode.textContent = message;
      errorNode.hidden = false;
    }
    toast(message, { tone: 'danger', duration: 6000 });
    if (invalid.scrollIntoView) invalid.scrollIntoView({ block: 'center' });
    if (invalid.focus) invalid.focus();
  }, true);
}

/**
 * Controlled date field: shown and typed as dd/mm/yyyy (accepts Arabic-Indic
 * digits, validates the calendar date, hands back an ISO date or null), with a
 * square calendar button beside it that picks the date from the native
 * calendar. Stored values stay ISO exactly as before.
 */
export function dateInput({ value, onChange, id, placeholder, onEnter, disabled, allowClear }) {
  installDateSaveGuard();
  const input = el('input', {
    class: 'input input--date',
    type: 'text',
    inputmode: 'numeric',
    autocomplete: 'off',
    dir: 'ltr',
    id,
    placeholder: placeholder || t('common.datePlaceholder'),
    value: value ? dateTextFromIso(value) : '',
    disabled,
  });
  input.dataset.dateField = 'date';
  let lastIso = value || '';
  let pendingClear = false;
  const invalidMessage = () => `${t('validation.dateInvalid')}: ${t('common.datePlaceholder')} (28/12/2026)`;
  const emit = (text, extra = {}) => {
    const iso = parseTypedDateText(text);
    const clean = digitsOnly(text, 8);
    // Compare in one shape: iso is null while typing a partial date and
    // lastIso is '', so `iso !== lastIso` fired onChange(null) on EVERY
    // keystroke (F-18). A partial date now reports null once, when the
    // previous complete value is actually lost — flagged partial, so a
    // caller that re-renders around the field can leave the typing alone
    // instead of rebuilding (and unfocusing) the field on the first
    // Backspace. An emptied field reports cleared on blur (see below).
    const nextIso = iso || '';
    if (nextIso !== lastIso) {
      lastIso = nextIso;
      fire();
    } else if (extra.force) {
      // The clear applied on blur/picker must reach the caller even when
      // the partial typing already reported null once.
      fire();
    }
    function fire() {
      if (onChange) {
        onChange(iso, {
          partial: !iso && clean.length > 0,
          cleared: !iso && clean.length === 0,
          ...extra,
          force: undefined,
        });
      }
    }
    picker.native.value = lastIso;
    return iso;
  };
  const validate = () => {
    if (disabled) return true;
    if (input.value.trim() === '') {
      if (allowClear) {
        markDateInvalid(input, null);
        if (pendingClear || lastIso) emit('', { cleared: true, blur: true, force: true });
        pendingClear = false;
        return true;
      }
      markDateInvalid(input, `${t('validation.dateRequired')}: ${t('common.datePlaceholder')} (28/12/2026)`);
      return false;
    }
    const iso = parseTypedDateText(input.value);
    if (!iso) {
      markDateInvalid(input, invalidMessage());
      return false;
    }
    markDateInvalid(input, null);
    pendingClear = false;
    input.value = dateTextFromIso(iso);
    emit(input.value, { blur: true });
    return true;
  };
  input.__validateDateField = validate;
  const picker = calendarPickerButton({
    type: 'date',
    value: lastIso,
    label: t('common.pickDate'),
    disabled,
    onPick: (iso) => {
      input.value = iso ? dateTextFromIso(iso) : '';
      markDateInvalid(input, null);
      pendingClear = false;
      emit(input.value, { picker: true, cleared: !iso, force: !iso });
    },
  });
  input.addEventListener('focus', () => input.select());
  input.addEventListener('input', () => {
    const raw = toWesternDigits(input.value);
    if (raw.includes('/')) {
      // The owner typed the slashes herself ('1/2/2027'): keep her grouping,
      // only strip junk and cap each part, or digitsOnly would regroup
      // '1/2/2027' into the impossible '12/20/27' and drop the date.
      const parts = raw.replace(/[^0-9/]/g, '').split('/').slice(0, 3)
        .map((part, index) => part.slice(0, index === 2 ? 4 : 2));
      input.value = formatDigits(parts.join('/'));
    } else {
      input.value = formatDigits(groupDateDigits(digitsOnly(input.value, 8)));
    }
    if (input.value.trim() === '') {
      // Mid-edit clear (select-all + Backspace): do not report it yet, or a
      // caller that re-renders on change rebuilds the field, closes the
      // keyboard and brings the old date back. Blur (or the save guard)
      // applies the clear; a deliberate clear of an optional field stands.
      pendingClear = true;
      markDateInvalid(input, null);
      return;
    }
    pendingClear = false;
    const complete = /^\d{1,2}\/\d{1,2}\/(\d{2}|\d{4})$/.test(toWesternDigits(input.value));
    markDateInvalid(input, complete && !parseTypedDateText(input.value) ? invalidMessage() : null);
    emit(input.value);
  });
  input.addEventListener('blur', () => { validate(); });
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && onEnter) {
      event.preventDefault();
      if (validate()) onEnter();
    }
  });
  const wrapper = el('span', { class: 'date-field' }, input, picker.button);
  wrapper.setIsoValue = (next) => {
    lastIso = next || '';
    pendingClear = false;
    markDateInvalid(input, null);
    input.value = next ? dateTextFromIso(next) : '';
    picker.native.value = lastIso;
  };
  return wrapper;
}

/** Month field shown as mm/yyyy and stored as 'YYYY-MM', with a calendar button. */
export function monthInput({ value, onChange, id, placeholder }) {
  installDateSaveGuard();
  const iso = String(value || '');
  const initial = /^\d{4}-\d{2}$/.test(iso) ? `${iso.slice(5, 7)}/${iso.slice(0, 4)}` : '';
  const input = el('input', {
    class: 'input input--date',
    type: 'text',
    inputmode: 'numeric',
    autocomplete: 'off',
    dir: 'ltr',
    id,
    placeholder: placeholder || t('common.monthPlaceholder'),
    value: initial ? formatDigits(initial) : '',
  });
  input.dataset.dateField = 'month';
  let lastMonth = /^\d{4}-\d{2}$/.test(iso) ? iso : '';
  const invalidMessage = `${t('documents.expiryMonth')}: ${t('validation.dateInvalid')} — ${t('common.monthPlaceholder')} (06/2027)`;
  const emitMonth = (next) => {
    const nextValue = next || '';
    if (nextValue === lastMonth) return;
    lastMonth = nextValue;
    onChange(next);
  };
  const validate = () => {
    if (input.value.trim() === '') {
      markDateInvalid(input, null);
      emitMonth(null);
      return true;
    }
    const month = parseMonthText(input.value);
    if (!month) {
      markDateInvalid(input, invalidMessage);
      return false;
    }
    markDateInvalid(input, null);
    // '06/27' / '6/2027' normalize to the full form on screen too, so what
    // she sees is exactly what was stored.
    input.value = formatDigits(`${month.slice(5, 7)}/${month.slice(0, 4)}`);
    picker.native.value = month;
    emitMonth(month);
    return true;
  };
  input.__validateDateField = validate;
  const picker = calendarPickerButton({
    type: 'month',
    value: /^\d{4}-\d{2}$/.test(iso) ? iso : '',
    label: t('common.pickMonth'),
    onPick: (picked) => {
      markDateInvalid(input, null);
      if (/^\d{4}-\d{2}$/.test(picked)) {
        input.value = formatDigits(`${picked.slice(5, 7)}/${picked.slice(0, 4)}`);
        emitMonth(picked);
      } else {
        input.value = '';
        emitMonth(null);
      }
    },
  });
  input.addEventListener('input', () => {
    const raw = toWesternDigits(input.value);
    if (raw.includes('/')) {
      const parts = raw.replace(/[^0-9/]/g, '').split('/').slice(0, 2)
        .map((part, index) => part.slice(0, index === 1 ? 4 : 2));
      input.value = formatDigits(parts.join('/'));
    } else {
      const clean = digitsOnly(input.value, 6);
      input.value = formatDigits(clean.length <= 2 ? clean : `${clean.slice(0, 2)}/${clean.slice(2)}`);
    }
    if (input.value.trim() === '') {
      markDateInvalid(input, null);
      picker.native.value = '';
      emitMonth(null);
      return;
    }
    const month = parseMonthText(input.value);
    const yearPart = (toWesternDigits(input.value).split('/')[1] || '');
    if (month && yearPart.length === 4) {
      // A full month/year is unambiguous: report it as she types. A short
      // '06/27' waits for blur/save normalization, because she may still be
      // on her way to '06/2027' and 2020 must never land in the draft.
      markDateInvalid(input, null);
      picker.native.value = month;
      emitMonth(month);
    } else if (!month && yearPart.length >= 2 && /^\d{1,2}\/\d{2}(\d{2})?$/.test(toWesternDigits(input.value))) {
      markDateInvalid(input, invalidMessage);
    } else {
      markDateInvalid(input, null);
    }
  });
  input.addEventListener('blur', () => { validate(); });
  return el('span', { class: 'date-field' }, input, picker.button);
}

export function pageHeader({ title, subtitle, actions }) {
  return el('div', { class: 'page-header' },
    el('div', { class: 'page-header__text' },
      el('h1', { class: 'page-header__title' }, title),
      subtitle ? el('p', { class: 'page-header__subtitle' }, subtitle) : null),
    actions ? el('div', { class: 'page-header__actions' }, actions) : null);
}

/** Sends a printable block to the browser print dialog. print.css owns the layout. */
export function printBlock(content, title) {
  let host = document.getElementById('print-area');
  if (!host) {
    host = document.createElement('div');
    host.id = 'print-area';
    document.body.appendChild(host);
  }
  clear(host);
  if (title) {
    const heading = document.createElement('h1');
    heading.className = 'print-only-title';
    heading.textContent = title;
    host.appendChild(heading);
  }
  host.appendChild(content);
  document.body.classList.add('printing');
  // iOS Safari may never fire afterprint, freezing the app on the print
  // sheet: also listen to the print media query flipping back, and arm a
  // fallback timer. done() is idempotent and disarms everything.
  const printQuery = typeof window.matchMedia === 'function' ? window.matchMedia('print') : null;
  let fallback = null;
  const done = () => {
    document.body.classList.remove('printing');
    window.removeEventListener('afterprint', done);
    if (printQuery) {
      if (printQuery.removeEventListener) printQuery.removeEventListener('change', onPrintChange);
      else if (printQuery.removeListener) printQuery.removeListener(onPrintChange);
    }
    if (fallback !== null) clearTimeout(fallback);
  };
  const onPrintChange = (event) => { if (!event.matches) done(); };
  window.addEventListener('afterprint', done);
  if (printQuery) {
    if (printQuery.addEventListener) printQuery.addEventListener('change', onPrintChange);
    else if (printQuery.addListener) printQuery.addListener(onPrintChange);
  }
  fallback = setTimeout(done, 30000);
  setTimeout(() => window.print(), 60);
}

export function periodRange(kind, from, to) {
  const now = new Date();
  const iso = (value) => {
    const local = new Date(value.getTime() - value.getTimezoneOffset() * 60000);
    return local.toISOString().slice(0, 10);
  };
  if (kind === 'today') {
    const value = iso(now);
    return { from: value, to: value };
  }
  if (kind === 'week') {
    const start = new Date(now.getTime() - 6 * 86400000);
    return { from: iso(start), to: iso(now) };
  }
  if (kind === 'month') {
    const start = new Date(now.getFullYear(), now.getMonth(), 1);
    const end = new Date(now.getFullYear(), now.getMonth() + 1, 0);
    return { from: iso(start), to: iso(end) };
  }
  return { from: from || iso(now), to: to || iso(now) };
}

export function formatDelta(current, previous) {
  if (!previous) return null;
  const change = mulDivRoundHalfUp(current - previous, 10000, Math.abs(previous));
  return change;
}
