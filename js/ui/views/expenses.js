// Expenses: direct and shared, recurring templates, and the shared-expense allocation policy.

import { DIVISION_IDS, SHARED } from '../../config/divisions.js';
import { allocateSharedExpenses, ALLOCATION_METHODS, isPolicyValid, policyForCategory, resolvePolicy } from '../../domain/allocation.js';
import { netSalesByMonth, computeProfit } from '../../domain/profit.js';
import { t } from '../../i18n/ar.js';
import { money, date as fmtDate, today, digits, monthLabel, startOfMonth, endOfMonth } from '../format.js';
import {
  el, frag, clear, pageHeader, card, button, field, textInput, numberInput, textArea,
  searchSelect, emptyState, dataTable, segmented, sectionTitle, chip, checkbox, afterSave,
  dateInput, monthInput,
} from '../components.js';
import { openSheet, closeTopSheet, confirmSheet } from '../sheet.js';
import { toast } from '../toast.js';

export async function render(ctx) {
  const { store, route, container } = ctx;
  const division = route.division;
  const dataset = await store.loadDataset();
  const settings = await store.settings();
  const state = { tab: 'list' };
  // shared expenses and the allocation policy belong to المجمّع, not to a division
  const isConsolidated = ctx.route && ctx.route.division === 'consolidated';

  const tabsNode = el('div');
  const bodyNode = el('div', { class: 'stack' });

  const tabs = [
    { value: 'list', label: t('expenses.tabList') },
    { value: 'recurring', label: t('expenses.tabRecurring') },
  ];
  if (isConsolidated) tabs.push({ value: 'allocation', label: t('expenses.tabAllocation') });

  function renderTabs() {
    clear(tabsNode);
    tabsNode.appendChild(segmented({ options: tabs, value: state.tab, onChange: (value) => { state.tab = value; renderTabs(); renderBody(); } }));
  }

  function renderBody() {
    clear(bodyNode);
    if (state.tab === 'list') renderList();
    else if (state.tab === 'recurring') renderRecurring();
    else renderAllocation();
  }

  function visibleExpenses() {
    return dataset.expenses
      // a division screen shows that division's direct expenses only; shared ones live in المجمّع
      .filter((expense) => (division === 'consolidated' ? true : expense.scope === division))
      .sort((a, b) => (a.date < b.date ? 1 : -1));
  }

  function renderList() {
    const expenses = visibleExpenses();
    bodyNode.appendChild(dataTable({
      columns: [
        { key: 'date', label: t('common.date') },
        { key: 'category', label: t('reports.columns.category') },
        { key: 'scope', label: t('reports.columns.scope') },
        { key: 'amount', label: t('common.total'), align: 'end' },
        { key: 'note', label: t('common.notes') },
      ],
      rows: expenses,
      empty: emptyState({
        title: t('expenses.emptyTitle'),
        hint: t('expenses.emptyHint'),
        actionLabel: t('expenses.new'),
        onAction: () => openExpenseSheet(ctx, { division: division === 'consolidated' ? 'chicks' : division, settings }),
      }),
      renderCell: (expense, column) => {
        if (column.key === 'date') return fmtDate(expense.date);
        if (column.key === 'scope') return expense.scope === 'shared' ? chip(t('common.shared'), 'info') : t(`divisions.${expense.scope}`);
        if (column.key === 'amount') return money(expense.amount);
        if (column.key === 'note') return expense.note || '—';
        return expense.category;
      },
    }));
    const total = expenses.reduce((sum, expense) => sum + Math.trunc(expense.amount || 0), 0);
    bodyNode.appendChild(el('p', { class: 'muted' }, t('expenses.totalLine', { total: money(total), count: digits(expenses.length) })));
  }

  function renderRecurring() {
    const templates = dataset.recurringExpenseTemplates.slice().sort((a, b) => a.dayOfMonth - b.dayOfMonth);
    bodyNode.appendChild(card({
      title: t('expenses.recurringTitle'),
      subtitle: t('expenses.recurringHint'),
      actions: frag(
        button({ label: t('expenses.newTemplate'), tone: 'ghost', onClick: () => openTemplateSheet(ctx, { division, settings }) }),
        button({ label: t('expenses.postMonth'), onClick: () => openPostMonthSheet(ctx, { templates, settings }) })),
      children: templates.length
        ? dataTable({
          columns: [
            { key: 'category', label: t('reports.columns.category') },
            { key: 'scope', label: t('reports.columns.scope') },
            { key: 'dayOfMonth', label: t('expenses.dayOfMonth'), align: 'end' },
            { key: 'amount', label: t('common.total'), align: 'end' },
          ],
          rows: templates,
          renderCell: (template, column) => {
            if (column.key === 'scope') return template.scope === 'shared' ? t('common.shared') : t(`divisions.${template.scope}`);
            if (column.key === 'dayOfMonth') return digits(template.dayOfMonth);
            if (column.key === 'amount') return money(template.amount);
            return template.category;
          },
        })
        : emptyState({ title: t('expenses.noTemplates'), hint: t('expenses.noTemplatesHint') }),
    }));
  }

  function renderAllocation() {
    const policies = dataset.allocationPolicies;
    const month = today().slice(0, 7);
    const monthExpenses = dataset.expenses.filter((expense) => expense.scope === 'shared' && expense.date.slice(0, 7) === month);
    const allocation = allocateSharedExpenses({
      expenses: monthExpenses,
      policies,
      salesByDivisionByMonth: netSalesByMonth(dataset.documents, { from: startOfMonth(today()), to: endOfMonth(today()) }),
    });
    const defaultPolicy = resolvePolicy(policies, 'default', month);

    bodyNode.appendChild(card({
      title: t('allocation.defaultPolicy'),
      subtitle: defaultPolicy
        ? `${t(`allocation.methods.${defaultPolicy.method}`)} · ${t('allocation.from')} ${monthLabel(defaultPolicy.effectiveFrom)}`
        : t('allocation.noPolicy'),
      actions: button({ label: t('allocation.edit'), tone: 'ghost', onClick: () => openPolicySheet(ctx, { policies, scope: 'default', categories: settings.private.categories }) }),
      children: el('p', { class: 'muted' }, t('allocation.defaultPolicyHint')),
    }));

    const sharedCategories = settings.private.categories.shared;
    const categoryRows = sharedCategories.map((category) => {
      const policy = policyForCategory(policies, category, month);
      const own = policies.find((row) => row.scope === category);
      return {
        category,
        policy,
        own: Boolean(own),
        method: policy ? t(`allocation.methods.${policy.method}`) : t('allocation.notSet'),
      };
    });
    bodyNode.appendChild(card({
      title: t('allocation.categoryOverrides'),
      subtitle: t('allocation.categoryOverridesHint'),
      children: dataTable({
        columns: [
          { key: 'category', label: t('reports.columns.category') },
          { key: 'method', label: t('allocation.method') },
          { key: 'action', label: '' },
        ],
        rows: categoryRows,
        renderCell: (row, column) => {
          if (column.key === 'method') return row.own ? chip(row.method, 'info') : el('span', { class: 'muted' }, `${row.method} (${t('allocation.inherited')})`);
          if (column.key === 'action') {
            return button({
              label: t('allocation.edit'),
              tone: 'ghost',
              size: 'sm',
              onClick: () => openPolicySheet(ctx, { policies, scope: row.category, categories: settings.private.categories }),
            });
          }
          return row.category;
        },
      }),
    }));

    bodyNode.appendChild(card({
      title: t('allocation.preview', { month: monthLabel(month) }),
      children: frag(
        !allocation.policyConfigured
          ? el('p', { class: 'banner banner--warning' }, t('allocation.notConfiguredBanner'))
          : null,
        dataTable({
          columns: [
            { key: 'category', label: t('reports.columns.category') },
            { key: 'total', label: t('common.total'), align: 'end' },
            { key: 'chicks', label: t('divisions.chicks'), align: 'end' },
            { key: 'feed', label: t('divisions.feed'), align: 'end' },
            { key: 'meds', label: t('divisions.meds'), align: 'end' },
          ],
          rows: allocation.byCategory,
          renderCell: (row, column) => {
            if (column.key === 'category') return `${row.category}${row.allocated ? '' : ` · ${t('allocation.notAllocated')}`}`;
            if (column.key === 'total') return money(row.total);
            if (row.shares) return money(row.shares[column.key]);
            return '—';
          },
        }),
        el('div', { class: 'totals-summary' },
          el('div', { class: 'summary-row' }, el('span', {}, t('allocation.sharedTotal')), el('strong', {}, money(allocation.sharedTotal))),
          el('div', { class: 'summary-row' }, el('span', {}, t('allocation.allocatedTotal')), el('strong', {}, money(allocation.allocatedTotal))),
          el('div', { class: 'summary-row summary-row--strong' }, el('span', {}, t('allocation.unallocated')), el('strong', {}, money(allocation.unallocated))))),
    }));
  }

  container.appendChild(pageHeader({
    title: t('nav.expenses'),
    subtitle: t('expenses.subtitle'),
    actions: button({ label: t('expenses.new'), onClick: () => openExpenseSheet(ctx, { division: division === 'consolidated' ? 'chicks' : division, settings }) }),
  }));
  container.appendChild(tabsNode);
  container.appendChild(bodyNode);
  renderTabs();
  renderBody();

  if (route.id === 'new') openExpenseSheet(ctx, { division: division === 'consolidated' ? 'chicks' : division, settings });
}

export async function openExpenseSheet(ctx, { division, settings }) {
  const { store } = ctx;
  const dataset = await store.loadDataset();
  const draft = {
    scope: division,
    category: '',
    amount: null,
    date: today(),
    accountId: null,
    note: '',
    recurringTemplateId: null,
  };
  const body = el('div', { class: 'stack' });
  const categoryNode = el('div');
  const renderCategory = () => {
    clear(categoryNode);
    const list = draft.scope === 'shared' ? settings.private.categories.shared : settings.private.categories.direct[draft.scope] || [];
    draft.category = list[0] || '';
    categoryNode.appendChild(searchSelect({
      items: list.map((category) => ({ value: category, label: category })),
      value: draft.category,
      placeholder: t('expenses.chooseCategory'),
      onSelect: (value) => { draft.category = value; },
    }).node);
  };
  // the scope is fixed inside a division: shared costs are entered in المجمّع only
  if (division === 'consolidated') {
    body.appendChild(field({ label: t('expenses.scope'), control: segmented({
      options: [{ value: 'shared', label: t('common.shared') }, ...DIVISION_IDS.map((id) => ({ value: id, label: t(`divisions.${id}`) }))],
      value: draft.scope,
      onChange: (value) => {
        draft.scope = value;
        renderCategory();
      },
    }) }));
  }
  body.appendChild(field({ label: t('reports.columns.category'), control: categoryNode }));
  body.appendChild(el('div', { class: 'grid-2' },
    field({ label: t('common.amount'), control: numberInput({ value: draft.amount, scale: 2, onChange: (value) => { draft.amount = value || 0; } }) }),
    field({ label: t('common.date'), control: dateInput({ value: draft.date, onChange: (value) => { draft.date = value || ''; } }) })));
  body.appendChild(field({
    label: t('accounts.name'),
    control: searchSelect({
      items: dataset.accounts.map((account) => ({ value: account.id, label: account.name, sub: account.kind === 'cash' ? t('accounts.cash') : t('accounts.bank') })),
      value: null,
      placeholder: t('documents.chooseAccount'),
      onSelect: (value) => { draft.accountId = value; },
    }).node,
  }));
  body.appendChild(field({ label: t('common.notes'), control: textArea({ value: draft.note, onInput: (value) => { draft.note = value; } }) }));
  renderCategory();

  openSheet({
    title: t('expenses.new'),
    content: body,
    actions: [
      { label: t('common.cancel'), onClick: () => {} },
      {
        label: t('common.save'),
        primary: true,
        closeOnClick: false,
        onClick: async () => {
          try {
            await store.create('expenses', draft);
            toast(t('expenses.created'), { tone: 'success' });
            afterSave(ctx, 'expenses');
          } catch (error) {
            const message = error && error.code ? t(error.code) : String(error && error.message ? error.message : error);
            body.insertBefore(el('p', { class: 'inline-error' }, message), body.firstChild);
          }
        },
      },
    ],
  });
}

function openTemplateSheet(ctx, { division, settings }) {
  const { store } = ctx;
  const draft = { scope: division === 'consolidated' ? 'shared' : division, category: '', amount: 0, dayOfMonth: 1, accountId: null, active: true };
  const body = el('div', { class: 'stack' });
  body.appendChild(field({ label: t('expenses.scope'), control: segmented({
    options: [{ value: 'shared', label: t('common.shared') }, ...DIVISION_IDS.map((id) => ({ value: id, label: t(`divisions.${id}`) }))],
    value: draft.scope,
    onChange: (value) => { draft.scope = value; },
  }) }));
  const categories = draft.scope === 'shared' ? settings.private.categories.shared : settings.private.categories.direct[draft.scope] || [];
  draft.category = categories[0] || '';
  body.appendChild(field({
    label: t('reports.columns.category'),
    control: searchSelect({
      items: categories.map((category) => ({ value: category, label: category })),
      value: draft.category,
      onSelect: (value) => { draft.category = value; },
    }).node,
  }));
  body.appendChild(el('div', { class: 'grid-2' },
    field({ label: t('common.amount'), control: numberInput({ value: draft.amount, scale: 2, onChange: (value) => { draft.amount = value || 0; } }) }),
    field({ label: t('expenses.dayOfMonth'), control: numberInput({ value: draft.dayOfMonth, scale: 0, onChange: (value) => { draft.dayOfMonth = value || 1; } }) })));
  openSheet({
    title: t('expenses.newTemplate'),
    content: body,
    actions: [
      { label: t('common.cancel'), onClick: () => {} },
      {
        label: t('common.save'),
        primary: true,
        closeOnClick: false,
        onClick: async () => {
          try {
            await store.create('recurringExpenseTemplates', draft);
            toast(t('expenses.templateSaved'), { tone: 'success' });
            closeTopSheet();
            ctx.rerender();
          } catch (error) {
            const message = error && error.code ? t(error.code) : String(error && error.message ? error.message : error);
            body.insertBefore(el('p', { class: 'inline-error' }, message), body.firstChild);
          }
        },
      },
    ],
  });
}

/** Month posting: lists the templates due this month, lets the user untick or edit, then creates expenses. */
async function openPostMonthSheet(ctx, { templates, settings }) {
  const { store } = ctx;
  const month = today().slice(0, 7);
  const dataset = await store.loadDataset();
  const alreadyPosted = new Set(
    dataset.expenses
      .filter((expense) => expense.recurringTemplateId && expense.date.slice(0, 7) === month)
      .map((expense) => expense.recurringTemplateId),
  );
  const due = templates.filter((template) => template.active !== false && !alreadyPosted.has(template.id));
  const body = el('div', { class: 'stack' });
  if (due.length === 0) {
    body.appendChild(el('p', { class: 'muted' }, t('expenses.nothingDue')));
  }
  const selections = due.map((template) => ({ template, include: true, amount: template.amount }));
  for (const selection of selections) {
    const row = el('div', { class: 'alloc-row' },
      el('span', { class: 'alloc-row__label' }, `${selection.template.category} · ${selection.template.scope === 'shared' ? t('common.shared') : t(`divisions.${selection.template.scope}`)}`),
      numberInput({
        value: selection.amount,
        scale: 2,
        onChange: (value) => { selection.amount = value || 0; },
      }),
      el('label', { class: 'checkbox' },
        el('input', {
          type: 'checkbox',
          checked: true,
          onChange: (event) => { selection.include = event.target.checked; },
        }),
        el('span', { class: 'checkbox__label' }, t('expenses.include'))));
    body.appendChild(row);
  }
  openSheet({
    title: t('expenses.postMonth'),
    subtitle: monthLabel(month),
    content: body,
    actions: [
      { label: t('common.cancel'), onClick: () => {} },
      {
        label: t('expenses.postNow'),
        primary: true,
        closeOnClick: false,
        onClick: async () => {
          const chosen = selections.filter((selection) => selection.include && selection.amount > 0);
          for (const selection of chosen) {
            await store.create('expenses', {
              scope: selection.template.scope,
              category: selection.template.category,
              amount: selection.amount,
              date: `${month}-${String(Math.min(28, selection.template.dayOfMonth || 1)).padStart(2, '0')}`,
              accountId: selection.template.accountId,
              note: t('expenses.fromTemplate'),
              recurringTemplateId: selection.template.id,
            });
          }
          toast(t('expenses.posted', { count: digits(chosen.length) }), { tone: 'success' });
          closeTopSheet();
          ctx.rerender();
        },
      },
    ],
  });
}

function openPolicySheet(ctx, { policies, scope, categories }) {
  const { store } = ctx;
  const month = today().slice(0, 7);
  const existing = policies.find((policy) => policy.scope === scope && String(policy.effectiveFrom).slice(0, 7) === month);
  const draft = {
    scope,
    method: existing ? existing.method : 'fixedPercent',
    basisPoints: existing ? { ...existing.basisPoints } : { chicks: 3334, feed: 3333, meds: 3333 },
    effectiveFrom: month,
  };
  const body = el('div', { class: 'stack' });
  const basisNode = el('div', { class: 'stack' });
  const renderBasis = () => {
    clear(basisNode);
    if (draft.method !== 'fixedPercent') return;
    for (const division of DIVISION_IDS) {
      basisNode.appendChild(field({
        label: `${t(`divisions.${division}`)} %`,
        control: numberInput({
          value: draft.basisPoints[division],
          scale: 0,
          onChange: (value) => { draft.basisPoints[division] = value || 0; },
        }),
      }));
    }
    const sum = DIVISION_IDS.reduce((acc, division) => acc + Math.trunc(draft.basisPoints[division] || 0), 0);
    basisNode.appendChild(el('p', { class: sum === 10000 ? 'muted' : 'inline-error' }, t('allocation.basisSum', { sum: digits(sum / 100) })));
  };
  body.appendChild(el('p', { class: 'muted' }, scope === 'default' ? t('allocation.defaultPolicyHint') : t('allocation.categoryHint')));
  body.appendChild(field({
    label: t('allocation.method'),
    control: segmented({
      options: ALLOCATION_METHODS.map((method) => ({ value: method, label: t(`allocation.methods.${method}`) })),
      value: draft.method,
      onChange: (value) => { draft.method = value; renderBasis(); },
    }),
  }));
  body.appendChild(basisNode);
  body.appendChild(field({
    label: t('allocation.effectiveFrom'),
    control: monthInput({ value: draft.effectiveFrom, onChange: (value) => { draft.effectiveFrom = value || ''; } }),
    hint: t('allocation.effectiveFromHint'),
  }));
  renderBasis();

  openSheet({
    title: t('allocation.edit'),
    content: body,
    actions: [
      { label: t('common.cancel'), onClick: () => {} },
      {
        label: t('common.save'),
        primary: true,
        closeOnClick: false,
        onClick: async () => {
          const payload = {
            scope: draft.scope,
            method: draft.method,
            basisPoints: draft.method === 'fixedPercent' ? draft.basisPoints : null,
            effectiveFrom: `${draft.effectiveFrom}-01`,
          };
          try {
            if (existing) await store.update('allocationPolicies', existing.id, payload);
            else await store.create('allocationPolicies', payload);
            toast(t('allocation.saved'), { tone: 'success' });
            closeTopSheet();
            ctx.rerender();
          } catch (error) {
            const message = error && error.code ? t(error.code) : String(error && error.message ? error.message : error);
            body.insertBefore(el('p', { class: 'inline-error' }, message), body.firstChild);
          }
        },
      },
    ],
  });
}
