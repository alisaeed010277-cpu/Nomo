// Backup centre: manual export, share, import, snapshots and storage protection.

import { SYNCED_STORES, SCHEMA_VERSION, createDbAccess, openDatabase } from '../../db.js';
import {
  buildBackupFile, validateBackupFile, importBackup, openBackupDatabase, checksumOf,
  listSnapshots, backupFileName, downloadText, storageStatus, totalRecords, hasBookData,
} from '../../backup.js';
import { t } from '../../i18n/ar.js';
import { digits, dateTime, today, money } from '../format.js';
import { el, frag, clear, pageHeader, card, button, field, textInput, emptyState, dataTable, chip, sectionTitle, checkbox } from '../components.js';
import { renderBulkCard, currentBulkPlan } from './bulk-allocation.js';
import { openSheet, confirmSheet } from '../sheet.js';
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

  if (!hasBookData(counts)) {
    container.appendChild(card({
      title: t('backup.emptyBookTitle'),
      children: el('p', { class: 'muted' }, t('backup.emptyBookHint')),
    }));
  }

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
          // Reset so picking the SAME file again (after a cancel or an
          // error) fires change again instead of doing nothing.
          input.value = '';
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
  container.appendChild(renderBulkCard(ctx, allocationPlan, { emptyBook: !hasBookData(counts) }));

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
  // One readonly transaction across every store: the backup is one moment.
  return store.db.readSnapshot(SYNCED_STORES);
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

/** A merge is never silent: say what landed, what was skipped, what was protected. */
function reportImportResult(result, fallbackKey) {
  const openingHeld = (result.protectedOpeningBalances || []).length;
  const otherProtected = Math.max(0, (result.protectedTotal || 0) - openingHeld);
  const openingNote = openingHeld
    ? t('backup.openingDuplicateHeld', { count: digits(openingHeld) }) : '';
  if (result.rollbackSnapshot) {
    const parts = [t('backup.rollbackDone', {
      applied: digits((result.appliedTotal || 0) - (result.tombstonedTotal || 0)),
      deleted: digits(result.tombstonedTotal || 0),
    })];
    if (result.revivedTotal) {
      parts.push(t('backup.rollbackRevived', { revived: digits(result.revivedTotal) }));
    }
    if (otherProtected) {
      parts.push(t('backup.rollbackProtected', { protected: digits(otherProtected) }));
    }
    if (openingNote) parts.push(openingNote);
    toast(parts.join(' '), { tone: result.protectedTotal ? 'warning' : 'success', duration: 8000 });
    return;
  }
  if (!result.mergeOnly) {
    toast(openingNote ? `${t(fallbackKey)} ${openingNote}` : t(fallbackKey),
      { tone: openingHeld ? 'warning' : 'success', duration: openingHeld ? 8000 : undefined });
    return;
  }
  const parts = [t('backup.mergeDone', {
    applied: digits(result.appliedTotal || 0),
    skipped: digits(result.skippedTotal || 0),
  })];
  if (otherProtected) {
    parts.push(t('backup.mergeProtected', { protected: digits(otherProtected) }));
  }
  if (openingNote) parts.push(openingNote);
  if (result.revivedTotal) {
    parts.push(t('backup.mergeRevived', { revived: digits(result.revivedTotal) }));
  }
  toast(parts.join(' '), { tone: result.skippedTotal ? 'warning' : 'success', duration: 8000 });
}

async function handleImportFile(ctx, file) {
  const { store } = ctx;
  let text;
  try {
    text = await file.text();
  } catch {
    toast(t('backup.importFailed'), { tone: 'danger' });
    return;
  }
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
  const linkedWorkspaceId = ctx.session && ctx.session.workspaceId;
  const foreignWorkspace = Boolean(linkedWorkspaceId && validation.serverExport
    && validation.workspaceId !== linkedWorkspaceId);
  let foreignConfirmed = false;
  if (linkedWorkspaceId) {
    body.appendChild(el('p', { class: 'muted' }, t('backup.mergeNote')));
  }
  if (foreignWorkspace) {
    body.appendChild(el('p', { class: 'inline-error' }, t('backup.foreignWorkspace')));
    body.appendChild(checkbox({
      label: t('backup.foreignWorkspaceConfirm'),
      checked: false,
      onChange: (value) => { foreignConfirmed = Boolean(value); },
    }));
  } else if (!linkedWorkspaceId && validation.serverExport && validation.workspaceId) {
    body.appendChild(el('p', { class: 'muted' }, t('backup.foreignWorkspace')));
  }
  // On a linked device the import MERGES — the button and the typed word
  // say so, instead of threatening a replace that never happens.
  const mergeOnly = Boolean(linkedWorkspaceId);
  const confirmWord = t(mergeOnly ? 'backup.mergeWord' : 'backup.typeWord');
  let typed = '';
  body.appendChild(field({
    label: t('backup.typeToConfirm'),
    control: textInput({ onInput: (value) => { typed = value; } }),
    hint: confirmWord,
  }));

  const sheet = openSheet({
    title: t('backup.import'),
    content: body,
    actions: [
      { label: t('common.cancel'), onClick: () => {} },
      {
        label: t(mergeOnly ? 'backup.mergeAll' : 'backup.replaceAll'),
        tone: mergeOnly ? 'primary' : 'danger',
        closeOnClick: false,
        onClick: async () => {
          if (typed.trim() !== confirmWord) {
            sheet.showError(t('backup.typeMismatch'));
            return;
          }
          if (foreignWorkspace && !foreignConfirmed) {
            sheet.showError(t('backup.foreignWorkspaceRefused'));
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
              requireSnapshot: Boolean(ctx.session && ctx.session.workspaceId),
              expectedWorkspaceId: linkedWorkspaceId || null,
              allowForeignWorkspace: foreignWorkspace && foreignConfirmed,
            });
            if (!result.ok) {
              toast(t(result.errors[0] || 'backup.importFailed'), { tone: 'danger' });
              return;
            }
            reportImportResult(result, 'backup.imported');
            sheet.close();
            if (ctx.app && ctx.app.reloadSettings) await ctx.app.reloadSettings();
            if (ctx.app && ctx.app.engine) ctx.app.engine.noteChange();
            ctx.rerender();
          } catch (error) {
            // Never show the browser's raw English (e.g. an IndexedDB closing
            // connection): the import is atomic, so say plainly that nothing
            // changed and what to do next.
            const message = error && error.message === 'backup.emptyWriteBlocked'
              ? t('backup.emptyWriteBlocked') : t('backup.importFailed');
            sheet.showError(message);
          }
        },
      },
    ],
  });
}

async function restoreSnapshot(ctx, backupDb, snapshot) {
  const { store } = ctx;
  const mergeOnly = Boolean(ctx.session && ctx.session.workspaceId);
  // The pre-import snapshot on a linked device is the rollback path: a
  // plain merge restore of it would NOT undo the merge (merged rows are
  // newer and merge never deletes), so it restores through the dedicated
  // rollback and says so before anything is written. Every other snapshot
  // on a linked device merges, and its message says it does not roll back.
  const rollbackSnapshot = mergeOnly && snapshot.kind === 'pre-import';
  const confirmed = await confirmSheet({
    title: t('backup.restore'),
    message: t(rollbackSnapshot
      ? 'backup.restoreRollbackMessage'
      : mergeOnly ? 'backup.restoreMergeMessage' : 'backup.restoreMessage', { date: dateTime(snapshot.at) }),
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
    mergeOnly,
    requireSnapshot: mergeOnly,
    rollbackSnapshot,
  }).catch(() => ({ ok: false, errors: ['backup.importFailed'] }));
  if (full.ok) {
    reportImportResult(full, 'backup.restored');
    if (ctx.app && ctx.app.reloadSettings) await ctx.app.reloadSettings();
    if (ctx.app && ctx.app.engine) ctx.app.engine.noteChange();
    ctx.rerender();
  } else {
    toast(t(full.errors[0] || 'backup.importFailed'), { tone: 'danger' });
  }
}
