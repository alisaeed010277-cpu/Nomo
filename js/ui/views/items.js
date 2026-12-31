// Items, stock on hand, stock card and lots.

import { DIVISIONS, DIVISION_IDS, itemAltUnits, itemUnitOptions, itemDisplayName, itemIdentityKey, divisionCountsStockValue } from '../../config/divisions.js';
import { normalizeArabic } from '../../domain/search.js';
import { can } from '../../auth/permissions.js';
import { unitsForItem } from '../../domain/qty.js';
import { costPerBaseUnit, expiryRows } from '../../domain/stock.js';
import { t, hasKey } from '../../i18n/ar.js';
import { money, qty, date as fmtDate, digits, today } from '../format.js';
import {
  el, frag, clear, pageHeader, card, button, iconButton, field, textInput, numberInput,
  emptyState, chip, dataTable, segmented, sectionTitle, afterSave, consumeNewRoute, selectInput,
} from '../components.js';
import { openSheet, confirmSheet, requirePasswordSheet, EDIT_DELETE_PASSWORD } from '../sheet.js';
import { toast } from '../toast.js';
import { exportExcel } from '../../docs/exports.js';
import { reportFileName } from '../../docs/files.js';

export async function renderList(ctx) {
  const { store, route, container, navigate } = ctx;
  const division = route.division;
  const dataset = await store.loadDataset();
  const derived = await store.derived();
  const settings = await store.settings();
  const state = { search: '', page: 1, pageSize: 50 };

  const items = dataset.items.filter((item) => (division === 'consolidated' ? true : item.division === division));
  const listNode = el('div', { class: 'stack' });

  function rows() {
    const needle = normalizeArabic(state.search);
    return items
      .filter((item) => (needle ? normalizeArabic(itemDisplayName(item)).includes(needle) : true))
      .map((item) => {
        const stock = derived.stock.itemState.get(item.id);
        return { ...item, onHand: stock ? stock.qty3 : 0, value: stock ? stock.valuePiasters : 0, provisional: stock ? stock.provisional : false };
      })
      .sort((a, b) => itemDisplayName(a).localeCompare(itemDisplayName(b), 'ar'));
  }

  function renderRows() {
    clear(listNode);
    const all = rows();
    if (all.length === 0) {
      // A search that matched nothing is not an empty book: «لا توجد أصناف /
      // أضف أول صنف» over existing items misleads, exactly as on the party
      // lists (3.3.28). The empty-book state is only for no search at all.
      if (state.search.trim() !== '') {
        listNode.appendChild(emptyState({
          title: t('common.noResults'),
          hint: t('common.noResultsHint'),
        }));
        return;
      }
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
            el('span', {}, `${itemDisplayName(item)}${suffix}`),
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
    actions: frag(
      button({
        label: t('reports.excel'),
        tone: 'ghost',
        onClick: () => {
          const all = rows();
          const withCost = can('viewCostProfit', division === 'consolidated' ? 'chicks' : division);
          const columns = [
            { label: t('items.name'), width: 32 },
            { label: t('items.division'), width: 14 },
            { label: t('items.baseUnit'), width: 12 },
            { label: t('items.onHand'), width: 14, type: 'qty' },
          ];
          if (withCost) {
            columns.push({ label: t('items.value'), width: 18, type: 'money' });
          }
          exportExcel({
            settings,
            fileName: reportFileName('items', today(), today(), 'xlsx'),
            title: t('nav.items'),
            period: division === 'consolidated' ? t('common.allDivisions') : t(`divisions.${division}`),
            columns,
            rows: all.map((item) => {
              const line = [itemDisplayName(item), t(`divisions.${item.division}`), item.baseUnit || '', item.onHand || 0];
              if (withCost) line.push(item.value || 0);
              return line;
            }),
            // Consolidated total follows the dashboard/valuation rule
            // (CB-25): chicks rows still print their own value, but the
            // «قيمة المخزون» total leaves the hidden division out and
            // says so, instead of a third figure.
            totals: withCost
              ? [
                division === 'consolidated' && all.some((item) => !divisionCountsStockValue(item.division))
                  ? t('common.totalWithoutChicks') : t('common.total'),
                '', '', null,
                all.filter((item) => division !== 'consolidated' || divisionCountsStockValue(item.division))
                  .reduce((sum, item) => sum + (item.value || 0), 0),
              ]
              : [t('common.total'), '', '', null],
          });
        },
      }),
      button({ label: t('items.new'), onClick: () => openEditor(ctx, { division: division === 'consolidated' ? 'chicks' : division }) })),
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

  if (route.id === 'new') { consumeNewRoute(ctx); openEditor(ctx, { division: division === 'consolidated' ? 'chicks' : division }); }
}

export async function openEditor(ctx, { division, item }) {
  const { store } = ctx;
  const dataset = await store.loadDataset();
  const settings = await store.settings();
  const defaultTracks = (id) => (id === 'chicks'
    ? settings.private.chicksDefaultTracksStock !== false
    : DIVISIONS[id].defaultTracksStock);
  const isEdit = Boolean(item);
  const draft = {
    ...(item ? { rev: item.rev } : {}),
    division: item ? item.division : division,
    name: item ? item.name : '',
    baseUnit: item ? item.baseUnit : (DIVISIONS[item ? item.division : division] || DIVISIONS.chicks).baseUnitAr,
    altUnits: item ? item.altUnits || [] : [],
    defaultSalePrice: item ? item.defaultSalePrice : null,
    defaultCost: item ? item.defaultCost : null,
    minStock: item ? item.minStock : null,
    tracksStock: item ? item.tracksStock !== false : defaultTracks(division),
    active: item ? item.active !== false : true,
    attrs: { ...(item ? item.attrs || {} : {}) },
  };
  // The record as opened: a stored alt-unit factor with no attr behind it
  // (legacy/synced) is real conversion data. Regenerating altUnits from the
  // attrs alone used to drop it on a name-only edit.
  const originalAltUnits = item && Array.isArray(item.altUnits) ? item.altUnits : [];
  const originalAttrs = { ...(item ? item.attrs || {} : {}) };
  const body = el('div', { class: 'stack' });
  const attrsNode = el('div', { class: 'stack' });

  const attrControls = {};
  const autoDerived = {};
  const renderAttrs = () => {
    clear(attrsNode);
    const config = DIVISIONS[draft.division];
    if (!config) return;
    for (const attr of config.attrs) {
      let control;
      if (attr.type === 'number') {
        // «عدد الشكاير في الطن», «وزن الشيكارة» and pack size accept whole and
        // fractional values alike (20, 20.5, 48.625): the field works in thousandths
        // and the stored attr is the plain number, exactly as old records hold it.
        const stored = Number(draft.attrs[attr.key]);
        control = numberInput({
          value: Number.isFinite(stored) && stored > 0 ? Math.round(stored * 1000) : null,
          scale: 3,
          onChange: (value) => {
            draft.attrs[attr.key] = value ? value / 1000 : 0;
            // Keep the pair consistent without fighting the user: whichever of
            // bags-per-ton / sack weight he has not typed himself is derived from
            // the other (bags = 1000 / weight) and keeps following it while he
            // types — deriving only into an empty field would lock in the first
            // keystroke (weight «4» on the way to «48.78» would fix bags at 250).
            // A value he typed himself is never overwritten; if both are typed
            // and disagree, bags-per-ton governs ton conversion.
            if (autoDerived[attr.key] !== undefined
              && draft.attrs[attr.key] !== autoDerived[attr.key]) {
              delete autoDerived[attr.key];
            }
            const pair = { bagsPerTon: 'packWeightKg', packWeightKg: 'bagsPerTon' };
            const other = pair[attr.key];
            if (other && draft.attrs[attr.key] > 0
              && (!(Number(draft.attrs[other]) > 0) || autoDerived[other] !== undefined)) {
              const derived = Math.round((1000 / draft.attrs[attr.key]) * 1000) / 1000;
              draft.attrs[other] = derived;
              autoDerived[other] = derived;
              if (attrControls[other]) attrControls[other].setScaledValue(Math.round(derived * 1000));
            }
            renderUnits();
            renderPreview();
          },
        });
        attrControls[attr.key] = control;
      } else if (attr.type === 'select') {
        control = selectInput({
          options: [{ value: '', label: t('common.none') }, ...(attr.options || []).map((option) => ({ value: option, label: option }))],
          value: draft.attrs[attr.key] || '',
          onChange: (value) => {
            draft.attrs[attr.key] = value;
            renderPreview();
          },
        });
      } else {
        control = textInput({
          value: draft.attrs[attr.key] || '',
          onInput: (value) => {
            draft.attrs[attr.key] = value;
            renderPreview();
          },
        });
      }
      attrsNode.appendChild(field({ label: attr.labelAr, control }));
    }
  };

  const unitsNode = el('div', { class: 'stack' });
  const renderUnits = () => {
    clear(unitsNode);
    // Stored altUnits keep only usable factors; the display lists every
    // configured unit (feed: طن and كيلو always) and names the missing datum.
    // A legacy stored factor survives unless the attr behind it was recorded
    // when the editor opened and the user has now cleared it on purpose, or
    // a completed attr now generates that unit's factor itself.
    const generated = itemAltUnits(draft.division, draft.attrs);
    const sourceAttr = Object.fromEntries(
      ((DIVISIONS[draft.division] || {}).altUnits || [])
        .filter((unit) => unit.factorFrom)
        .map((unit) => [unit.name, unit.factorFrom]),
    );
    const preserved = originalAltUnits.filter((unit) => unit && Number(unit.factor) > 0
      && !generated.some((row) => row.name === unit.name)
      && !(Number(originalAttrs[sourceAttr[unit.name]]) > 0
        && !(Number(draft.attrs[sourceAttr[unit.name]]) > 0)));
    draft.altUnits = [...generated, ...preserved];
    const units = itemUnitOptions(draft.division, draft.attrs);
    if (units.length === 0) {
      unitsNode.appendChild(el('p', { class: 'muted' }, t('items.noAltUnits')));
      return;
    }
    for (const unit of units) {
      const kept = unit.missing ? preserved.find((row) => row.name === unit.name) : null;
      unitsNode.appendChild(el('p', { class: unit.missing && !kept ? 'inline-error' : 'muted' },
        unit.missing && !kept
          ? t(unit.missing === 'bagsPerTon' ? 'documents.bagsPerTonMissing' : 'documents.packWeightMissing')
          : `${unit.name} = ${digits(kept ? kept.factor : unit.factor)} × ${draft.baseUnit}`));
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
        const changed = draft.division !== id;
        draft.division = id;
        // Hand-built segmented strip: same silent-draft hole as segmented()
        // itself, so bubble a change for the sheet's dirty guard (3.3.27).
        if (changed) divisionPicker.dispatchEvent(new Event('change', { bubbles: true }));
        draft.baseUnit = DIVISIONS[id].baseUnitAr;
        draft.tracksStock = defaultTracks(id);
        draft.attrs = {};
        renderPreview();
        divisionPicker.querySelectorAll('button').forEach((node, index) => {
          node.classList.toggle('segmented__item--active', DIVISION_IDS[index] === id);
        });
        renderAttrs();
        renderUnits();
      },
    }, t(`divisions.${id}`)));
  }

  body.appendChild(field({ label: t('items.division'), control: divisionPicker }));
  const previewNode = el('p', { class: 'muted' });
  const renderPreview = () => {
    previewNode.textContent = itemDisplayName({ ...draft, division: draft.division });
  };
  body.appendChild(field({ label: t('items.name'), control: textInput({ value: draft.name, onInput: (value) => { draft.name = value; renderPreview(); } }) }));
  body.appendChild(previewNode);
  body.appendChild(field({
    label: t('items.baseUnit'),
    control: el('p', { class: 'mono' }, draft.baseUnit),
    hint: t('items.baseUnitHint'),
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
  renderPreview();

  const sheet = openSheet({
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
            const identity = itemIdentityKey(draft);
            const duplicate = dataset.items.find((row) => row.id !== (item ? item.id : null) && itemIdentityKey(row) === identity);
            if (duplicate) {
              toast(t('items.duplicate'), { tone: 'error' });
              return;
            }
            if (isEdit && !(await requirePasswordSheet())) return;
            if (isEdit) {
              await store.update('items', item.id, { ...draft, nameNormalized: normalizeArabic(draft.name) });
              toast(t('items.updated'), { tone: 'success' });
            } else {
              await store.create('items', { ...draft, nameNormalized: normalizeArabic(draft.name) });
              toast(t('items.created'), { tone: 'success' });
            }
            afterSave(ctx, 'items', sheet);
          } catch (error) {
            const message = error && error.code ? t(error.code) : String(error && error.message ? error.message : error);
            sheet.showError(message);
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
  const buckets = expiryRows(derived.stock.expiry, item.id).filter((row) => row.qty3 !== 0);
  const canSeeCost = can('viewCostProfit', item.division);

  container.appendChild(pageHeader({
    title: itemDisplayName(item),
    subtitle: `${t(`divisions.${item.division}`)} · ${item.baseUnit}`,
    actions: frag(
      button({ label: t('common.edit'), tone: 'ghost', onClick: () => openEditor(ctx, { division: item.division, item }) }),
      button({
        label: t('common.delete'),
        tone: 'danger',
        onClick: async () => {
          // A record with movements can never be deleted: say so before asking
          // for any confirmation, so nobody types anything then gets refused.
          if (movements.length) {
            await confirmSheet({
              title: t('items.deleteTitle'),
              message: t('validation.deleteHasMovements', { linked: '' }),
              confirmLabel: t('common.confirm'),
              tone: 'danger',
            });
            return;
          }
          const confirmed = await confirmSheet({
            title: t('items.deleteTitle'),
            message: t('items.deleteMessage', { name: itemDisplayName(item) }),
            confirmLabel: t('common.delete'),
            requirePassword: true,
            tone: 'danger',
          });
          if (!confirmed) return;
          try {
            await store.remove('items', item.id, { confirmText: EDIT_DELETE_PASSWORD, expectedRev: item.rev });
          } catch (error) {
            toast(t(error && error.code && hasKey(error.code) ? error.code : 'common.error'), { tone: 'danger' });
            return;
          }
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

  if (item.division === 'meds') {
    container.appendChild(card({
      title: t('items.expiryBuckets'),
      subtitle: t('items.expiryHint'),
      children: buckets.length
        ? dataTable({
          columns: [
            { key: 'expiry', label: t('items.expiryBucket') },
            { key: 'qty3', label: t('items.onHand'), align: 'end' },
          ],
          rows: buckets,
          renderCell: (row, column) => {
            if (column.key === 'expiry') {
              if (row.unallocated) return el('span', { class: 'text-negative' }, t('items.unallocated'));
              if (row.undated) return el('span', { class: 'muted' }, t('items.undated'));
              const days = Math.floor((new Date(`${row.expiry}T00:00:00Z`) - new Date(`${today()}T00:00:00Z`)) / 86400000);
              return el('span', { class: days <= 30 ? 'text-negative' : '' }, `${fmtDate(row.expiry)} (${digits(days)} ${t('common.days')})`);
            }
            if (column.key === 'qty3') return qty(row.qty3, item.baseUnit);
            return '';
          },
        })
        : emptyState({ title: t('items.noExpiryBuckets') }),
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
