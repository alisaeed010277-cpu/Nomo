// Items, stock on hand, stock card and lots.

import { DIVISIONS, DIVISION_IDS, itemAltUnits } from '../../config/divisions.js';
import { normalizeArabic } from '../../domain/search.js';
import { can } from '../../auth/permissions.js';
import { unitsForItem } from '../../domain/qty.js';
import { costPerBaseUnit } from '../../domain/stock.js';
import { t } from '../../i18n/ar.js';
import { money, qty, date as fmtDate, digits, today } from '../format.js';
import {
  el, frag, clear, pageHeader, card, button, iconButton, field, textInput, numberInput,
  emptyState, chip, dataTable, segmented, sectionTitle, afterSave,
} from '../components.js';
import { openSheet, confirmSheet, closeTopSheet } from '../sheet.js';
import { toast } from '../toast.js';

export async function renderList(ctx) {
  const { store, route, container, navigate } = ctx;
  const division = route.division;
  const dataset = await store.loadDataset();
  const derived = await store.derived();
  const state = { search: '', page: 1, pageSize: 50 };

  const items = dataset.items.filter((item) => (division === 'consolidated' ? true : item.division === division));
  const listNode = el('div', { class: 'stack' });

  function rows() {
    const needle = normalizeArabic(state.search);
    return items
      .filter((item) => (needle ? normalizeArabic(item.name).includes(needle) : true))
      .map((item) => {
        const stock = derived.stock.itemState.get(item.id);
        return { ...item, onHand: stock ? stock.qty3 : 0, value: stock ? stock.valuePiasters : 0, provisional: stock ? stock.provisional : false };
      })
      .sort((a, b) => a.name.localeCompare(b.name, 'ar'));
  }

  function renderRows() {
    clear(listNode);
    const all = rows();
    if (all.length === 0) {
      listNode.appendChild(emptyState({
        title: t('items.emptyTitle'),
        hint: t('items.emptyHint'),
        actionLabel: t('items.new'),
        onAction: () => openEditor(ctx, { division: division === 'consolidated' ? 'chicks' : division }),
      }));
      return;
    }
    const visible = all.slice(0, state.page * state.pageSize);
    const columns = [
      { key: 'name', label: t('items.name') },
      { key: 'onHand', label: t('items.onHand'), align: 'end' },
    ];
    if (can('viewCostProfit', division === 'consolidated' ? 'chicks' : division)) {
      columns.push({ key: 'value', label: t('items.value'), align: 'end' });
    }
    listNode.appendChild(dataTable({
      columns,
      rows: visible,
      onRowClick: (item) => navigate('item', item.id),
      renderCell: (item, column) => {
        if (column.key === 'name') {
          const suffix = division === 'consolidated' ? ` (${t(`divisions.${item.division}`)})` : '';
          const low = item.tracksStock !== false && item.minStock && item.onHand <= item.minStock;
          return el('span', { class: 'cell-stack' },
            el('span', {}, `${item.name}${suffix}`),
            low ? chip(t('items.lowStock'), 'warning') : null);
        }
        if (column.key === 'onHand') {
          if (item.tracksStock === false) return el('span', { class: 'muted' }, t('items.noStock'));
          const negative = item.onHand < 0;
          return chip(qty(item.onHand, item.baseUnit), negative ? 'negative' : 'neutral');
        }
        if (column.key === 'value') return money(item.value);
        return '';
      },
    }));
    if (all.length > visible.length) {
      listNode.appendChild(button({
        label: t('common.loadMore'),
        tone: 'ghost',
        onClick: () => {
          state.page += 1;
          renderRows();
        },
      }));
    }
  }

  container.appendChild(pageHeader({
    title: t('nav.items'),
    subtitle: division === 'consolidated' ? t('common.allDivisions') : t(`divisions.${division}`),
    actions: button({ label: t('items.new'), onClick: () => openEditor(ctx, { division: division === 'consolidated' ? 'chicks' : division }) }),
  }));
  container.appendChild(el('div', { class: 'filters' },
    textInput({
      placeholder: t('items.searchPlaceholder'),
      onInput: (value) => {
        state.search = value;
        state.page = 1;
        renderRows();
      },
    })));
  container.appendChild(listNode);
  renderRows();

  if (route.id === 'new') openEditor(ctx, { division: division === 'consolidated' ? 'chicks' : division });
}

export async function openEditor(ctx, { division, item }) {
  const { store } = ctx;
  const isEdit = Boolean(item);
  const draft = {
    division: item ? item.division : division,
    name: item ? item.name : '',
    baseUnit: item ? item.baseUnit : (DIVISIONS[item ? item.division : division] || DIVISIONS.chicks).baseUnitAr,
    altUnits: item ? item.altUnits || [] : [],
    defaultSalePrice: item ? item.defaultSalePrice : null,
    defaultCost: item ? item.defaultCost : null,
    minStock: item ? item.minStock : null,
    tracksStock: item ? item.tracksStock !== false : true,
    active: item ? item.active !== false : true,
    attrs: { ...(item ? item.attrs || {} : {}) },
  };
  const body = el('div', { class: 'stack' });
  const attrsNode = el('div', { class: 'stack' });

  const renderAttrs = () => {
    clear(attrsNode);
    const config = DIVISIONS[draft.division];
    if (!config) return;
    for (const attr of config.attrs) {
      attrsNode.appendChild(field({
        label: attr.labelAr,
        control: attr.type === 'number'
          ? numberInput({
            value: draft.attrs[attr.key] || 0,
            scale: 3,
            onChange: (value) => {
              draft.attrs[attr.key] = value;
              renderUnits();
            },
          })
          : textInput({ value: draft.attrs[attr.key] || '', onInput: (value) => { draft.attrs[attr.key] = value; } }),
      }));
    }
  };

  const unitsNode = el('div', { class: 'stack' });
  const renderUnits = () => {
    clear(unitsNode);
    const units = itemAltUnits(draft.division, draft.attrs);
    draft.altUnits = units;
    if (units.length === 0) {
      unitsNode.appendChild(el('p', { class: 'muted' }, t('items.noAltUnits')));
      return;
    }
    for (const unit of units) {
      unitsNode.appendChild(el('p', { class: 'muted' }, `${unit.name} = ${digits(unit.factor)} × ${draft.baseUnit}`));
    }
  };

  const divisionPicker = el('div', { class: 'segmented' });
  for (const id of DIVISION_IDS) {
    divisionPicker.appendChild(el('button', {
      type: 'button',
      class: `segmented__item${draft.division === id ? ' segmented__item--active' : ''}`,
      disabled: isEdit,
      onClick: () => {
        if (isEdit) return;
        draft.division = id;
        draft.baseUnit = DIVISIONS[id].baseUnitAr;
        draft.tracksStock = DIVISIONS[id].defaultTracksStock;
        divisionPicker.querySelectorAll('button').forEach((node, index) => {
          node.classList.toggle('segmented__item--active', DIVISION_IDS[index] === id);
        });
        renderAttrs();
        renderUnits();
      },
    }, t(`divisions.${id}`)));
  }

  body.appendChild(field({ label: t('items.division'), control: divisionPicker }));
  body.appendChild(field({ label: t('items.name'), control: textInput({ value: draft.name, onInput: (value) => { draft.name = value; } }) }));
  body.appendChild(field({
    label: t('items.baseUnit'),
    control: textInput({ value: draft.baseUnit, onInput: (value) => { draft.baseUnit = value; } }),
  }));
  body.appendChild(sectionTitle(t('items.attributes')));
  body.appendChild(attrsNode);
  body.appendChild(sectionTitle(t('items.units')));
  body.appendChild(unitsNode);
  body.appendChild(el('div', { class: 'grid-2' },
    field({
      label: t('items.salePrice'),
      control: numberInput({ value: draft.defaultSalePrice, scale: 2, onChange: (value) => { draft.defaultSalePrice = value || 0; } }),
    }),
    field({
      label: t('items.cost'),
      control: numberInput({ value: draft.defaultCost, scale: 2, onChange: (value) => { draft.defaultCost = value || 0; } }),
      hint: t('items.costHint'),
    })));
  body.appendChild(el('div', { class: 'grid-2' },
    field({
      label: t('items.minStock'),
      control: numberInput({ value: draft.minStock, scale: 3, onChange: (value) => { draft.minStock = value || 0; } }),
    }),
    field({
      label: t('items.tracksStock'),
      control: el('label', { class: 'checkbox' },
        el('input', {
          type: 'checkbox',
          checked: draft.tracksStock,
          onChange: (event) => { draft.tracksStock = event.target.checked; },
        }),
        el('span', { class: 'checkbox__label' }, t('items.tracksStockHint'))),
    })));

  renderAttrs();
  renderUnits();

  openSheet({
    title: isEdit ? t('items.editTitle') : t('items.new'),
    content: body,
    size: 'full',
    actions: [
      { label: t('common.cancel'), onClick: () => {} },
      {
        label: t('common.save'),
        primary: true,
        closeOnClick: false,
        onClick: async () => {
          try {
            if (isEdit) {
              await store.update('items', item.id, draft);
              toast(t('items.updated'), { tone: 'success' });
            } else {
              await store.create('items', { ...draft, nameNormalized: normalizeArabic(draft.name) });
              toast(t('items.created'), { tone: 'success' });
            }
            afterSave(ctx, 'items');
          } catch (error) {
            const message = error && error.code ? t(error.code) : String(error && error.message ? error.message : error);
            body.insertBefore(el('p', { class: 'inline-error' }, message), body.firstChild);
          }
        },
      },
    ],
  });
}

export async function renderDetail(ctx) {
  const { store, route, container, navigate } = ctx;
  const item = await store.get('items', route.id);
  if (!item) {
    container.appendChild(emptyState({ title: t('common.notFound'), hint: t('items.notFoundHint') }));
    return;
  }
  const dataset = await store.loadDataset();
  const derived = await store.derived();
  const stock = derived.stock.itemState.get(item.id) || { qty3: 0, valuePiasters: 0, costMilli: 0, provisional: false };
  const movements = derived.stock.movements
    .filter((movement) => movement.itemId === item.id)
    .sort((a, b) => (a.date === b.date ? (a.createdAt < b.createdAt ? 1 : -1) : a.date < b.date ? 1 : -1));
  const lots = (derived.stock.lots.get(item.id) || []).filter((lot) => lot.qty3 > 0);
  const canSeeCost = can('viewCostProfit', item.division);

  container.appendChild(pageHeader({
    title: item.name,
    subtitle: `${t(`divisions.${item.division}`)} · ${item.baseUnit}`,
    actions: frag(
      button({ label: t('common.edit'), tone: 'ghost', onClick: () => openEditor(ctx, { division: item.division, item }) }),
      button({
        label: t('common.delete'),
        tone: 'danger',
        onClick: async () => {
          const confirmed = await confirmSheet({
            title: t('items.deleteTitle'),
            message: t('items.deleteMessage', { name: item.name }),
            confirmLabel: t('common.delete'),
            requireText: true,
            expected: item.name,
            expectedLabel: t('parties.typeNameToConfirm'),
            tone: 'danger',
          });
          if (!confirmed) return;
          await store.remove('items', item.id);
          toast(t('items.deleted'), { tone: 'success' });
          navigate('items');
        },
      })),
  }));

  container.appendChild(el('div', { class: 'kpi-grid' },
    el('div', { class: 'kpi' },
      el('span', { class: 'kpi__label' }, t('items.onHand')),
      el('strong', { class: `kpi__value${stock.qty3 < 0 ? ' text-negative' : ''}` }, qty(stock.qty3, item.baseUnit))),
    canSeeCost
      ? el('div', { class: 'kpi' },
        el('span', { class: 'kpi__label' }, t('items.avgCost')),
        el('strong', { class: 'kpi__value' }, money(costPerBaseUnit(stock))),
        el('span', { class: 'kpi__hint' }, t('items.perBaseUnit', { unit: item.baseUnit })))
      : null,
    canSeeCost
      ? el('div', { class: 'kpi' },
        el('span', { class: 'kpi__label' }, t('items.value')),
        el('strong', { class: 'kpi__value' }, money(stock.valuePiasters)),
        stock.provisional ? el('span', { class: 'kpi__hint' }, t('items.provisionalCost')) : null)
      : null));

  if (item.division === 'meds' && lots.length) {
    container.appendChild(card({
      title: t('items.lots'),
      children: dataTable({
        columns: [
          { key: 'lotNo', label: t('documents.lotNo') },
          { key: 'expiry', label: t('documents.expiry') },
          { key: 'qty3', label: t('items.onHand'), align: 'end' },
        ],
        rows: lots,
        renderCell: (lot, column) => {
          if (column.key === 'expiry') {
            const days = Math.floor((new Date(`${lot.expiry}T00:00:00Z`) - new Date(`${today()}T00:00:00Z`)) / 86400000);
            return el('span', { class: days <= 30 ? 'text-negative' : '' }, `${fmtDate(lot.expiry)} (${digits(days)} ${t('common.days')})`);
          }
          if (column.key === 'qty3') return qty(lot.qty3, item.baseUnit);
          return lot.lotNo || '—';
        },
      }),
    }));
  }

  container.appendChild(card({
    title: t('items.stockCard'),
    children: dataTable({
      columns: [
        { key: 'date', label: t('common.date') },
        { key: 'refNumber', label: t('documents.number') },
        { key: 'type', label: t('documents.type') },
        { key: 'qty3', label: t('documents.qty'), align: 'end' },
        { key: 'qtyAfter3', label: t('items.balanceAfter'), align: 'end' },
      ],
      rows: movements,
      onRowClick: (movement) => navigate('documents', movement.refId),
      renderCell: (movement, column) => {
        if (column.key === 'date') return fmtDate(movement.date);
        if (column.key === 'type') return t(`documents.types.${movement.refType}`);
        if (column.key === 'qty3') return el('span', { class: movement.qty3 < 0 ? 'text-negative' : 'text-positive' }, qty(movement.qty3, item.baseUnit));
        if (column.key === 'qtyAfter3') return qty(movement.qtyAfter3, item.baseUnit);
        return el('span', { class: 'mono' }, movement.refNumber);
      },
    }),
  }));
}
