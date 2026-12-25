// Expenses: shared (المجمّع only) and direct (inside a division), plus recurring
// templates. M3 removed the allocation policy screen: shared expenses are never split
// across divisions. js/domain/allocation.js stays on disk DORMANT (imported nowhere).

import { DIVISION_IDS, SHARED } from '../../config/divisions.js';
import { computeProfit } from '../../domain/profit.js';
import { t } from '../../i18n/ar.js';
import { money, date as fmtDate, today, digits, monthLabel, startOfMonth, endOfMonth } from '../format.js';
import {
  el, frag, clear, pageHeader, card, button, field, textInput, numberInput, textArea,
  searchSelect, emptyState, dataTable, segmented, sectionTitle, chip, checkbox, afterSave, consumeNewRoute,
  dateInput, monthInput,
} from '../components.js';
import { openSheet, confirmSheet, EDIT_DELETE_PASSWORD } from '../sheet.js';
import { toast } from '../toast.js';
import { confirmNegativeTreasury } from '../treasury-warning.js';
import { accountsForDivision } from '../../domain/treasury.js';

export async function render(ctx) {
  const { store, route, container } = ctx;
  const division = route.division;
  const dataset = await store.loadDataset();
  const settings = await store.settings();
  const state = { tab: 'list' };
  // shared expenses belong to المجمّع, not to a division
  const isConsolidated = ctx.route && ctx.route.division === 'consolidated';

  const tabsNode = el('div');
  const bodyNode = el('div', { class: 'stack' });

  const tabs = [
    { value: 'list', label: t('expenses.tabList') },
    { value: 'recurring', label: t('expenses.tabRecurring') },
  ];


  function renderTabs() {
    clear(tabsNode);
    tabsNode.appendChild(segmented({ options: tabs, value: state.tab, onChange: (value) => { state.tab = value; renderTabs(); renderBody(); } }));
  }

  function renderBody() {
    clear(bodyNode);
    if (state.tab === 'list') renderList();
    else renderRecurring();
  }

  function visibleExpenses() {
    return dataset.expenses
      // a division screen shows that division's direct expenses only; shared ones live in المجمّع
      .filter((expense) => (division === 'consolidated' ? true : expense.scope === division))
      .sort((a, b) => String(b.date || '').localeCompare(String(a.date || ''))
        || String(b.createdAt || '').localeCompare(String(a.createdAt || ''))
        || String(b.id || '').localeCompare(String(a.id || '')));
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
        { key: 'del', label: '' },
      ],
      rows: expenses,
      empty: emptyState({
        title: t('expenses.emptyTitle'),
        hint: t('expenses.emptyHint'),
        actionLabel: t('expenses.new'),
        onAction: () => openExpenseSheet(ctx, { division, settings }),
      }),
      renderCell: (expense, column) => {
        if (column.key === 'date') return fmtDate(expense.date);
        if (column.key === 'scope') return expense.scope === 'shared' ? chip(t('common.shared'), 'info') : t(`divisions.${expense.scope}`);
        if (column.key === 'amount') return money(expense.amount);
        if (column.key === 'note') return expense.note || '—';
        if (column.key === 'del') {
          return button({
            label: t('common.delete'),
            size: 'sm',
            tone: 'ghost',
            onClick: () => deleteExpenseRow(ctx, expense),
          });
        }
        return expense.category;
      },
    }));
    const total = expenses.reduce((sum, expense) => sum + Math.trunc(expense.amount || 0), 0);
    bodyNode.appendChild(el('p', { class: 'muted' }, t('expenses.totalLine', { total: money(total), count: digits(expenses.length) })));
  }

  function renderRecurring() {
    // A division sees its own templates only; shared and other divisions' templates
    // live in المجمّع, exactly like the expenses themselves.
    const templates = dataset.recurringExpenseTemplates
      .filter((template) => division === 'consolidated' || template.scope === division)
      .slice()
      .sort((a, b) => (a.dayOfMonth - b.dayOfMonth)
        || String(a.createdAt || '').localeCompare(String(b.createdAt || ''))
        || String(a.id || '').localeCompare(String(b.id || '')));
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
            { key: 'actions', label: '' },
          ],
          rows: templates,
          renderCell: (template, column) => {
            if (column.key === 'scope') return template.scope === 'shared' ? t('common.shared') : t(`divisions.${template.scope}`);
            if (column.key === 'dayOfMonth') return digits(template.dayOfMonth);
            if (column.key === 'amount') return money(template.amount);
            if (column.key === 'actions') {
              return frag(
                button({
                  label: t('common.edit'),
                  size: 'sm',
                  tone: 'ghost',
                  onClick: () => openTemplateSheet(ctx, { division, settings, template }),
                }),
                button({
                  label: t('common.delete'),
                  size: 'sm',
                  tone: 'ghost',
                  onClick: () => deleteTemplateRow(ctx, template),
                }));
            }
            return template.category;
          },
        })
        : emptyState({
          title: t('expenses.noTemplates'),
          hint: division === 'consolidated' ? t('expenses.noTemplatesHint') : t('expenses.noTemplatesInDivisionHint'),
        }),
    }));
  }

  container.appendChild(pageHeader({
    title: t('nav.expenses'),
    subtitle: t('expenses.subtitle'),
    actions: button({ label: t('expenses.new'), onClick: () => openExpenseSheet(ctx, { division, settings }) }),
  }));
  container.appendChild(tabsNode);
  container.appendChild(bodyNode);
  renderTabs();
  renderBody();

  if (route.id === 'new') { consumeNewRoute(ctx); openExpenseSheet(ctx, { division, settings }); }
}

async function deleteExpenseRow(ctx, expense) {
  const amountText = money(expense.amount);
  const confirmed = await confirmSheet({
    title: t('expenses.deleteTitle'),
    message: t('expenses.deleteMessage', { amount: amountText }),
    confirmLabel: t('common.delete'),
    requirePassword: true,
    tone: 'danger',
  });
  if (!confirmed) return;
  await ctx.store.deleteExpense(expense.id, EDIT_DELETE_PASSWORD, { expectedRev: expense.rev });
  toast(t('expenses.deleted'), { tone: 'success' });
  ctx.rerender();
}

async function deleteTemplateRow(ctx, template) {
  const confirmed = await confirmSheet({
    title: t('expenses.deleteTemplateTitle'),
    message: t('expenses.deleteTemplateMessage', { category: template.category }),
    confirmLabel: t('common.delete'),
    requirePassword: true,
    tone: 'danger',
  });
  if (!confirmed) return;
  try {
    await ctx.store.remove('recurringExpenseTemplates', template.id, { confirmText: EDIT_DELETE_PASSWORD, expectedRev: template.rev });
    toast(t('expenses.templateDeleted'), { tone: 'success' });
    ctx.rerender();
  } catch (error) {
    const message = error && error.code ? t(error.code) : String(error && error.message ? error.message : error);
    toast(message, { tone: 'error' });
  }
}

export async function openExpenseSheet(ctx, { division, settings }) {
  const { store } = ctx;
  const dataset = await store.loadDataset();
  const draft = {
    // in المجمّع the form offers shared or a division; it must never start on a division
    scope: division === 'consolidated' ? 'shared' : division,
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
  const accountNode = el('div');
  const renderAccount = () => {
    clear(accountNode);
    // The scope's own accounts plus the shared ones, disabled excluded —
    // never another division's treasury.
    const options = accountsForDivision(dataset.accounts, draft.scope);
    if (draft.accountId && !options.some((account) => account.id === draft.accountId)) {
      draft.accountId = null;
    }
    accountNode.appendChild(searchSelect({
      items: options.map((account) => ({ value: account.id, label: account.name, sub: t(`accounts.${account.kind}`) })),
      value: draft.accountId,
      placeholder: t('documents.chooseAccount'),
      onSelect: (value) => { draft.accountId = value; },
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
        renderAccount();
      },
    }) }));
  }
  body.appendChild(field({ label: t('reports.columns.category'), control: categoryNode }));
  body.appendChild(el('div', { class: 'grid-2' },
    field({ label: t('common.amount'), control: numberInput({ value: draft.amount, scale: 2, onChange: (value) => { draft.amount = value || 0; } }) }),
    field({ label: t('common.date'), control: dateInput({ value: draft.date, onChange: (value) => { draft.date = value || ''; } }) })));
  body.appendChild(field({ label: t('accounts.name'), control: accountNode }));
  body.appendChild(field({ label: t('common.notes'), control: textArea({ value: draft.note, onInput: (value) => { draft.note = value; } }) }));
  renderCategory();
  renderAccount();

  const sheet = openSheet({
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
            if (!(await confirmNegativeTreasury(store, [{ accountId: draft.accountId, amount: draft.amount }]))) return;
            await store.create('expenses', draft);
            toast(t('expenses.created'), { tone: 'success' });
            afterSave(ctx, 'expenses', sheet);
          } catch (error) {
            const message = error && error.code ? t(error.code) : String(error && error.message ? error.message : error);
            sheet.showError(message);
          }
        },
      },
    ],
  });
}

async function openTemplateSheet(ctx, { division, settings, template }) {
  const { store } = ctx;
  const draft = template
    ? {
      rev: template.rev,
      scope: template.scope, category: template.category, amount: template.amount,
      dayOfMonth: template.dayOfMonth, accountId: template.accountId || null,
      active: template.active !== false,
    }
    : { scope: division === 'consolidated' ? 'shared' : division, category: '', amount: 0, dayOfMonth: 1, accountId: null, active: true };
  const dataset = await store.loadDataset();
  const body = el('div', { class: 'stack' });
  const categoryNode = el('div');
  function renderTemplateCategory() {
    clear(categoryNode);
    const categories = draft.scope === 'shared' ? settings.private.categories.shared : settings.private.categories.direct[draft.scope] || [];
    if (!categories.includes(draft.category)) draft.category = categories[0] || '';
    categoryNode.appendChild(field({
      label: t('reports.columns.category'),
      control: searchSelect({
        items: categories.map((category) => ({ value: category, label: category })),
        value: draft.category,
        onSelect: (value) => { draft.category = value; },
      }).node,
    }));
  }
  // The account the edited template already points at stays listed even if
  // it was disabled or belongs to another division, so an edit of other
  // fields never silently loses it; every other disabled/other-division
  // account is excluded.
  const linkedAccountId = template ? template.accountId || null : null;
  const accountNode = el('div');
  function renderTemplateAccount() {
    clear(accountNode);
    const options = accountsForDivision(dataset.accounts, draft.scope, { linkedAccountId });
    if (draft.accountId && draft.accountId !== linkedAccountId
      && !options.some((account) => account.id === draft.accountId)) {
      draft.accountId = null;
    }
    accountNode.appendChild(searchSelect({
      items: options.map((account) => ({
        value: account.id,
        label: account.name,
        sub: [
          t(`accounts.${account.kind}`),
          account.active === false ? t('accounts.disabled') : null,
          account.division && account.division !== 'shared' && account.division !== draft.scope
            ? t(`divisions.${account.division}`) : null,
        ].filter(Boolean).join(' · '),
      })),
      value: draft.accountId,
      placeholder: t('documents.chooseAccount'),
      onSelect: (value) => { draft.accountId = value; },
    }).node);
  }
  body.appendChild(field({ label: t('expenses.scope'), control: segmented({
    options: [{ value: 'shared', label: t('common.shared') }, ...DIVISION_IDS.map((id) => ({ value: id, label: t(`divisions.${id}`) }))],
    value: draft.scope,
    onChange: (value) => { draft.scope = value; renderTemplateCategory(); renderTemplateAccount(); },
  }) }));
  body.appendChild(categoryNode);
  renderTemplateCategory();
  body.appendChild(el('div', { class: 'grid-2' },
    field({ label: t('common.amount'), control: numberInput({ value: draft.amount, scale: 2, onChange: (value) => { draft.amount = value || 0; } }) }),
    field({ label: t('expenses.dayOfMonth'), control: numberInput({ value: draft.dayOfMonth, scale: 0, onChange: (value) => { draft.dayOfMonth = Math.min(28, Math.max(1, value || 1)); } }) })));
  body.appendChild(field({ label: t('accounts.name'), control: accountNode }));
  renderTemplateAccount();
  const sheet = openSheet({
    title: t(template ? 'expenses.editTemplate' : 'expenses.newTemplate'),
    content: body,
    actions: [
      { label: t('common.cancel'), onClick: () => {} },
      {
        label: t('common.save'),
        primary: true,
        closeOnClick: false,
        onClick: async () => {
          try {
            if (template) await store.update('recurringExpenseTemplates', template.id, draft);
            else await store.create('recurringExpenseTemplates', draft);
            toast(t('expenses.templateSaved'), { tone: 'success' });
            sheet.close();
            ctx.rerender();
          } catch (error) {
            const message = error && error.code ? t(error.code) : String(error && error.message ? error.message : error);
            sheet.showError(message);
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
  const sheet = openSheet({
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
          try {
          const chosen = selections.filter((selection) => selection.include && selection.amount > 0);
          if (!(await confirmNegativeTreasury(store, chosen.map((selection) => ({
            accountId: selection.template.accountId, amount: selection.amount,
          }))))) return;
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
          sheet.close();
          ctx.rerender();
          } catch (error) {
            const message = error && error.code ? t(error.code) : String(error && error.message ? error.message : error);
            sheet.showError(message);
          }
        },
      },
    ],
  });
}

