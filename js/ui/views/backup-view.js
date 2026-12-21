// Backup centre: manual export, share, import, snapshots and storage protection.

import { SYNCED_STORES, SCHEMA_VERSION, createDbAccess, openDatabase } from '../../db.js';
import {
  buildBackupFile, validateBackupFile, importBackup, openBackupDatabase, checksumOf,
  listSnapshots, backupFileName, downloadText, storageStatus, totalRecords,
} from '../../backup.js';
import { t } from '../../i18n/ar.js';
import { digits, dateTime, today, money } from '../format.js';
import { el, frag, clear, pageHeader, card, button, field, textInput, emptyState, dataTable, chip, sectionTitle } from '../components.js';
import { renderBulkCard, currentBulkPlan } from './bulk-allocation.js';
import { openSheet, confirmSheet, closeTopSheet } from '../sheet.js';
import { toast } from '../toast.js';

export async function render(ctx) {
  const { store, container } = ctx;
  const storage = await storageStatus();
  const settings = await store.settings();
  const counts = await store.counts();
  const backupDb = await openBackupDatabase().catch(() => null);
  const snapshots = backupDb ? await listSnapshots(backupDb) : [];
  const lastBackupAt = await store.getMeta('lastBackupAt', null);

  container.appendChild(pageHeader({
    title: t('backup.title'),
    subtitle: t('backup.subtitle'),
  }));

  container.appendChild(card({
    title: t('backup.honestTitle'),
    children: frag(
      el('p', {}, t('backup.honest1')),
      el('p', { class: 'muted' }, t('backup.honest2'))),
  }));

  container.appendChild(el('div', { class: 'kpi-grid' },
    el('div', { class: 'kpi' },
      el('span', { class: 'kpi__label' }, t('backup.records')),
      el('strong', { class: 'kpi__value' }, digits(totalRecords(counts)))),
    el('div', { class: 'kpi' },
      el('span', { class: 'kpi__label' }, t('settings.lastBackup')),
      el('strong', { class: 'kpi__value' }, lastBackupAt ? digits(String(lastBackupAt).slice(0, 10)) : '—')),
    el('div', { class: 'kpi' },
      el('span', { class: 'kpi__label' }, t('backup.storage')),
      el('strong', { class: 'kpi__value' }, storage.persisted ? t('settings.persistedYes') : t('settings.persistedNo')),
      el('span', { class: 'kpi__hint' }, t('backup.storageHint')))));

  container.appendChild(card({
    title: t('backup.export'),
    children: frag(
      el('p', { class: 'muted' }, t('backup.exportHint')),
      el('div', { class: 'row-actions' },
        button({ label: t('backup.exportNow'), onClick: () => exportNow(ctx) }),
        button({
          label: t('common.share'),
          tone: 'ghost',
          onClick: () => shareBackup(ctx),
        }))),
  }));

  container.appendChild(card({
    title: t('backup.import'),
    children: frag(
      el('p', { class: 'muted' }, t('backup.importHint')),
      (() => {
        const input = el('input', { type: 'file', accept: '.json,.txt,application/json,text/plain', class: 'visually-hidden', id: 'backup-file-input' });
        const fileName = el('span', { class: 'file-picker__name' }, t('settings.noFileChosen'));
        input.addEventListener('change', () => {
          const file = input.files && input.files[0];
          if (!file) return;
          fileName.textContent = file.name;
          handleImportFile(ctx, file);
        });
        return frag(
          input,
          el('label', { class: 'file-picker', for: 'backup-file-input' },
            el('span', { class: 'file-picker__button' }, t('backup.chooseFile')),
            fileName),
        );
      })()),
  }));

  const allocationPlan = await currentBulkPlan(ctx);
  container.appendChild(renderBulkCard(ctx, allocationPlan));

  container.appendChild(card({
    title: t('backup.snapshots'),
    subtitle: t('backup.snapshotsHint'),
    children: snapshots.length
      ? dataTable({
        columns: [
          { key: 'at', label: t('reports.columns.at') },
          { key: 'kind', label: t('backup.kind') },
          { key: 'counts', label: t('backup.records') },
          { key: 'action', label: '' },
        ],
        rows: snapshots,
        renderCell: (snapshot, column) => {
          if (column.key === 'at') return dateTime(snapshot.at);
          if (column.key === 'kind') return chip(t(`backup.kinds.${snapshot.kind}`), 'info');
          if (column.key === 'counts') return digits(totalRecords(snapshot.counts || {}));
          return button({
            label: t('backup.restore'),
            tone: 'ghost',
            size: 'sm',
            onClick: () => restoreSnapshot(ctx, backupDb, snapshot),
          });
        },
      })
      : emptyState({ title: t('backup.noSnapshots'), hint: t('backup.noSnapshotsHint') }),
  }));
}

async function collectData(store) {
  const data = {};
  for (const storeName of SYNCED_STORES) data[storeName] = await store.db.getAll(storeName);
  return data;
}

async function exportNow(ctx) {
  const { store } = ctx;
  const data = await collectData(store);
  const file = buildBackupFile({ data, createdAt: new Date().toISOString(), schemaVersion: SCHEMA_VERSION });
  const filename = backupFileName(today(), 'manual');
  try {
    downloadText(filename, JSON.stringify(file));
    await store.setMeta('lastBackupAt', new Date().toISOString());
    toast(t('backup.saved', { file: filename }), { tone: 'success' });
  } catch (error) {
    toast(t('backup.downloadBlocked'), { tone: 'warning' });
  }
  ctx.rerender();
}

async function shareBackup(ctx) {
  const { store } = ctx;
  const data = await collectData(store);
  const file = buildBackupFile({ data, createdAt: new Date().toISOString(), schemaVersion: SCHEMA_VERSION });
  const filename = backupFileName(today(), 'manual').replace(/\.json$/, '.txt');
  const text = JSON.stringify(file);
  if (navigator.canShare && navigator.share) {
    try {
      const blob = new File([text], filename, { type: 'text/plain' });
      if (navigator.canShare({ files: [blob] })) {
        await navigator.share({ files: [blob], title: filename });
        await store.setMeta('lastBackupAt', new Date().toISOString());
        return;
      }
    } catch {
      /* fall through to text share */
    }
    try {
      await navigator.share({ title: filename, text });
      await store.setMeta('lastBackupAt', new Date().toISOString());
      return;
    } catch {
      /* user cancelled */
    }
  }
  try {
    await navigator.clipboard.writeText(text);
    toast(t('backup.copiedToClipboard'), { tone: 'success' });
  } catch {
    toast(t('backup.shareFailed'), { tone: 'warning' });
  }
}

async function handleImportFile(ctx, file) {
  const { store } = ctx;
  const text = await file.text();
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    toast(t('backup.invalidJson'), { tone: 'danger' });
    return;
  }
  const validation = validateBackupFile(parsed);
  if (!validation.ok) {
    toast(t(validation.errors[0] || 'backup.invalidFile'), { tone: 'danger' });
    return;
  }
  const body = el('div', { class: 'stack' });
  body.appendChild(el('p', {}, t('backup.fileDate', { date: digits(String(parsed.createdAt || '').slice(0, 10)) })));
  const countsTable = el('table', { class: 'table table--compact' });
  countsTable.appendChild(el('thead', {}, el('tr', {}, el('th', {}, t('backup.store')), el('th', { class: 'align-end' }, t('backup.records')))));
  const tbody = el('tbody');
  for (const [storeName, value] of Object.entries(validation.counts)) {
    if (!value) continue;
    tbody.appendChild(el('tr', {}, el('td', {}, t(`backup.stores.${storeName}`)), el('td', { class: 'align-end' }, digits(value))));
  }
  countsTable.appendChild(tbody);
  body.appendChild(countsTable);
  if (ctx.session && ctx.session.workspaceId) {
    body.appendChild(el('p', { class: 'muted' }, t('backup.mergeNote')));
  }
  let typed = '';
  body.appendChild(field({
    label: t('backup.typeToConfirm'),
    control: textInput({ onInput: (value) => { typed = value; } }),
    hint: t('backup.typeWord'),
  }));

  openSheet({
    title: t('backup.import'),
    content: body,
    actions: [
      { label: t('common.cancel'), onClick: () => {} },
      {
        label: t('backup.replaceAll'),
        tone: 'danger',
        closeOnClick: false,
        onClick: async () => {
          if (typed.trim() !== t('backup.typeWord')) {
            body.insertBefore(el('p', { class: 'inline-error' }, t('backup.typeMismatch')), body.firstChild);
            return;
          }
          try {
            const backupDb = await openBackupDatabase().catch(() => null);
            const result = await importBackup({
              dbAccess: store.db,
              store,
              backupDatabase: backupDb,
              parsed,
              userId: ctx.session.userId,
              deviceId: store.deviceId,
              mergeOnly: Boolean(ctx.session && ctx.session.workspaceId),
            });
            if (!result.ok) {
              toast(t(result.errors[0] || 'backup.importFailed'), { tone: 'danger' });
              return;
            }
            toast(t('backup.imported'), { tone: 'success' });
            closeTopSheet();
            ctx.rerender();
          } catch (error) {
            // Never show the browser's raw English (e.g. an IndexedDB closing
            // connection): the import is atomic, so say plainly that nothing
            // changed and what to do next.
            const message = error && error.message === 'backup.emptyWriteBlocked'
              ? t('backup.emptyWriteBlocked') : t('backup.importFailed');
            body.insertBefore(el('p', { class: 'inline-error' }, message), body.firstChild);
          }
        },
      },
    ],
  });
}

async function restoreSnapshot(ctx, backupDb, snapshot) {
  const { store } = ctx;
  const confirmed = await confirmSheet({
    title: t('backup.restore'),
    message: t('backup.restoreMessage', { date: dateTime(snapshot.at) }),
    confirmLabel: t('backup.restore'),
    tone: 'danger',
  });
  if (!confirmed) return;
  const { getSnapshot } = await import('../../backup.js');
  const stored = backupDb ? await getSnapshot(backupDb, snapshot.id).catch(() => null) : null;
  if (!stored || !stored.data) {
    toast(t('backup.importFailed'), { tone: 'danger' });
    return;
  }
  snapshot = stored;
  const full = await importBackup({
    dbAccess: store.db,
    store,
    backupDatabase: backupDb,
    parsed: { format: 'pt-app-backup', formatVersion: 1, schemaVersion: snapshot.schemaVersion, data: snapshot.data, checksum: checksumOf(snapshot.data) },
    userId: ctx.session.userId,
    deviceId: store.deviceId,
    mergeOnly: Boolean(ctx.session && ctx.session.workspaceId),
  }).catch(() => ({ ok: false, errors: ['backup.importFailed'] }));
  if (full.ok) {
    toast(t('backup.restored'), { tone: 'success' });
    ctx.rerender();
  } else {
    toast(t(full.errors[0] || 'backup.importFailed'), { tone: 'danger' });
  }
}
