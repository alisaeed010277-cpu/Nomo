import { store } from '../../store.js';
import { ar } from '../../i18n/ar.js';
import { esc, dateAr } from '../format.js';
import { confirmSheet } from '../sheet.js';
import { toast } from '../toast.js';
import { exportBackup, shareBackup, parseAndValidateBackup, importBackup } from '../../backup.js';
import { listSnapshots, latestSnapshot } from '../../db.js';

export function renderBackup(root) {
  const draw = async () => {
    const snapshots = store.demo ? [] : await listSnapshots().catch(() => []);
    root.innerHTML = `
      <h1>${esc(ar.backupCentre)}</h1>
      <div class="banner">${esc(ar.backupWarning)}</div>
      <div class="card" style="margin-bottom:16px">
        <p>${esc(ar.lastBackup)}: <b>${store.meta.lastBackupAt ? esc(dateAr(store.meta.lastBackupAt)) : '—'}</b></p>
        <div class="toolbar">
          <button class="btn" id="b-export">${esc(ar.exportBackup)}</button>
          <button class="btn secondary" id="b-share">${esc(ar.share)}</button>
        </div>
        <div class="field"><label>${esc(ar.importBackup)} (.json / .txt)</label>
          <input id="b-file" type="file" accept=".json,.txt,application/json,text/plain"></div>
        <div id="b-import-zone"></div>
      </div>
      <div class="card">
        <h3>${esc(ar.snapshots)}</h3>
        ${snapshots.length ? snapshots.map((s) => `<div style="display:flex;gap:8px;padding:6px 0;align-items:center">
          <span style="flex:1">${esc(s.kind)} — ${esc(dateAr(s.at))}</span></div>`).join('')
          : `<p class="muted">${esc(ar.emptyHere)}</p>`}
        ${snapshots.length ? `<button class="btn secondary" id="b-restore-snap">${esc(ar.restoreSnapshot)}</button>` : ''}
      </div>`;
    root.querySelector('#b-export').addEventListener('click', async () => {
      await exportBackup(false);
      toast(ar.saved);
      draw();
    });
    root.querySelector('#b-share').addEventListener('click', async () => {
      await shareBackup().catch(() => {});
      draw();
    });
    root.querySelector('#b-file').addEventListener('change', async (e) => {
      const file = e.target.files[0];
      if (!file) return;
      const zone = root.querySelector('#b-import-zone');
      try {
        const text = await file.text();
        const { backup, counts } = await parseAndValidateBackup(text);
        zone.innerHTML = `
          <p><b>${esc(ar.importCounts)}:</b>
          ${Object.entries(counts).filter(([, n]) => n > 0).map(([s, n]) => `${esc(s)}: ${n}`).join(' • ')}</p>
          <div class="field"><label>${esc(ar.typeReplaceConfirm)}</label><input id="b-confirm"></div>
          <button class="btn danger" id="b-do-import" disabled>${esc(ar.importBackup)}</button>`;
        const input = zone.querySelector('#b-confirm');
        const btn = zone.querySelector('#b-do-import');
        input.addEventListener('input', () => { btn.disabled = input.value.trim() !== ar.replaceWord; });
        btn.addEventListener('click', async () => {
          try {
            await importBackup(backup);
            toast(ar.restoredOk);
            draw();
          } catch (err) {
            toast(ar.invalidBackup, { error: true });
          }
        });
      } catch (err) {
        zone.innerHTML = `<p class="negative"><b>${esc(ar.invalidBackup)}</b> (${esc(err.message)})</p>`;
      }
    });
    const restoreBtn = root.querySelector('#b-restore-snap');
    if (restoreBtn) restoreBtn.addEventListener('click', async () => {
      const ok = await confirmSheet({
        title: ar.restoreSnapshot, message: ar.deleteWarning,
        confirmLabel: ar.confirm, danger: true, typeToConfirm: ar.replaceWord,
      });
      if (!ok) return;
      const snap = await latestSnapshot();
      if (snap && snap.payload && snap.payload.stores) {
        await store.replaceAll(snap.payload.stores);
        toast(ar.restoredOk);
        draw();
      }
    });
  };
  draw();
}
