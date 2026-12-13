import { store, todayStr, DEMO_FLAG_KEY } from '../../store.js';
import { ar } from '../../i18n/ar.js';
import { esc, dateAr } from '../format.js';
import { divisionName } from '../components.js';
import { openSheet, confirmSheet } from '../sheet.js';
import { toast } from '../toast.js';
import { hashPin } from '../../auth/session.js';
import { openAllocationSheet } from './expenses.js';
import { seedDemoData } from '../../backup.js';
import { DIVISION_IDS } from '../../config/divisions.js';

export function getTheme() {
  try { return localStorage.getItem('pt-theme') || 'auto'; } catch { return 'auto'; }
}
export function applyTheme() {
  const theme = getTheme();
  const dark = theme === 'dark' || (theme === 'auto' && matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
}

export function renderSettings(root, division) {
  const draw = async () => {
    const s = store.settings;
    const persisted = await store.storagePersisted();
    const digitStyle = (() => { try { return localStorage.getItem('pt-digits') || 'western'; } catch { return 'western'; } })();
    root.innerHTML = `
      <h1>${esc(ar.settings)}</h1>
      <div class="card" style="margin-bottom:16px">
        <div class="form-grid">
          <div class="field"><label>${esc(ar.businessName)}</label>
            <input id="s-name" value="${esc(s.businessName || '')}"></div>
          <div class="field"><label>${esc(ar.logo)}</label>
            <input id="s-logo" type="file" accept="image/*"></div>
          <div class="field"><label>${esc(ar.theme)}</label>
            <select id="s-theme">
              <option value="auto" ${getTheme() === 'auto' ? 'selected' : ''}>${esc(ar.themeAuto)}</option>
              <option value="light" ${getTheme() === 'light' ? 'selected' : ''}>${esc(ar.themeLight)}</option>
              <option value="dark" ${getTheme() === 'dark' ? 'selected' : ''}>${esc(ar.themeDark)}</option>
            </select></div>
          <div class="field"><label>${esc(ar.digitStyle)}</label>
            <select id="s-digits">
              <option value="western" ${digitStyle === 'western' ? 'selected' : ''}>${esc(ar.digitsWestern)}</option>
              <option value="arabic" ${digitStyle === 'arabic' ? 'selected' : ''}>${esc(ar.digitsArabic)}</option>
            </select></div>
          ${DIVISION_IDS.map((d) => `<div class="field"><label>${esc(divisionName(d))}</label>
            <input id="s-div-${d}" value="${esc((s.divisionNames || {})[d] || '')}" placeholder="${esc(divisionName(d))}"></div>`).join('')}
        </div>
        <div class="field"><label><input type="checkbox" id="s-negstock" ${s.allowNegativeStock ? 'checked' : ''}> ${esc(ar.negativeStockSetting)}</label></div>
        <button class="btn" id="s-save">${esc(ar.save)}</button>
      </div>

      <div class="card" style="margin-bottom:16px">
        <h3>${esc(ar.allocation)}</h3>
        <button class="btn secondary" id="s-allocation">${esc(ar.setAllocation)}</button>
        <h3 style="margin-top:18px">${esc(ar.categoriesShared)}</h3>
        <div id="shared-cats">${(s.sharedCategories || []).map((c) => `<span class="chip">${esc(c)}</span>`).join(' ')}</div>
        <div style="display:flex;gap:8px;margin-top:10px"><input id="new-shared-cat" placeholder="${esc(ar.addCategory)}" style="flex:1;padding:10px;border:1px solid var(--border);border-radius:10px;background:var(--surface)">
          <button class="btn secondary" id="add-shared-cat">${esc(ar.add)}</button></div>
        <h3 style="margin-top:18px">${esc(ar.categoriesDirect)}</h3>
        <div>${(s.directCategories || []).map((c) => `<span class="chip">${esc(c)}</span>`).join(' ')}</div>
        <div style="display:flex;gap:8px;margin-top:10px"><input id="new-direct-cat" placeholder="${esc(ar.addCategory)}" style="flex:1;padding:10px;border:1px solid var(--border);border-radius:10px;background:var(--surface)">
          <button class="btn secondary" id="add-direct-cat">${esc(ar.add)}</button></div>
      </div>

      <div class="card" style="margin-bottom:16px">
        <h3>${esc(ar.closedMonths)}</h3>
        <div>${(s.closedMonths || []).map((m) => `<span class="chip">${esc(m)}
          <button class="btn ghost" data-reopen="${esc(m)}">${esc(ar.reopenMonth)}</button></span>`).join(' ') || `<span class="muted">${esc(ar.emptyHere)}</span>`}</div>
        <div style="display:flex;gap:8px;margin-top:10px;align-items:center">
          <input type="month" id="close-month" value="${esc(todayStr().slice(0, 7))}" style="padding:10px;border:1px solid var(--border);border-radius:10px;background:var(--surface)">
          <button class="btn secondary" id="do-close">${esc(ar.closeMonth)}</button></div>
      </div>

      <div class="card" style="margin-bottom:16px">
        <h3>${esc(ar.quickUnlockPin)}</h3>
        ${store.meta.quickUnlock
          ? `<button class="btn secondary" id="pin-remove">${esc(ar.removePin)}</button>`
          : `<button class="btn secondary" id="pin-set">${esc(ar.setPin)}</button>`}
        <h3 style="margin-top:18px">${esc(ar.storageProtection)}</h3>
        <p class="muted">${esc(persisted ? ar.storagePersisted : ar.storageNotPersisted)}</p>
        <p class="muted small">${esc(ar.schemaVersion)}: ${store.meta.schemaVersion} • ${esc(ar.syncInfo)}: ${esc(ar.syncLater)}</p>
        <a class="btn secondary" href="#/all/backup">${esc(ar.backupCentre)}</a>
      </div>

      <div class="card">
        <h3>${esc(ar.demoMode)}</h3>
        ${store.demo
          ? `<button class="btn" id="exit-demo">${esc(ar.exitDemo)}</button>`
          : `<button class="btn secondary" id="enter-demo">${esc(ar.createDemo)}</button>`}
      </div>`;
    const $ = (id) => root.querySelector(id);
    $('#s-theme').addEventListener('change', (e) => {
      try { localStorage.setItem('pt-theme', e.target.value); } catch { /* ignore */ }
      applyTheme();
    });
    $('#s-digits').addEventListener('change', (e) => {
      try { localStorage.setItem('pt-digits', e.target.value); } catch { /* ignore */ }
      location.reload();
    });
    $('#s-save').addEventListener('click', async () => {
      const divisionNames = {};
      for (const d of DIVISION_IDS) {
        const v = $(`#s-div-${d}`).value.trim();
        if (v) divisionNames[d] = v;
      }
      let logo = s.logo;
      const file = $('#s-logo').files[0];
      if (file) {
        logo = await new Promise((res) => {
          const reader = new FileReader();
          reader.onload = () => res(reader.result);
          reader.readAsDataURL(file);
        });
      }
      await store.save('settings', {
        ...s, businessName: $('#s-name').value.trim(), logo,
        allowNegativeStock: $('#s-negstock').checked, divisionNames,
      }, { summary: ar.settings });
      toast(ar.saved);
      draw();
    });
    $('#s-allocation').addEventListener('click', () => openAllocationSheet(draw));
    const addCat = async (inputId, key) => {
      const v = $(inputId).value.trim();
      if (!v) return;
      const cats = [...(store.settings[key] || [])];
      if (!cats.includes(v)) cats.push(v);
      await store.save('settings', { ...store.settings, [key]: cats }, { summary: ar.settings });
      draw();
    };
    $('#add-shared-cat').addEventListener('click', () => addCat('#new-shared-cat', 'sharedCategories'));
    $('#add-direct-cat').addEventListener('click', () => addCat('#new-direct-cat', 'directCategories'));
    $('#do-close').addEventListener('click', async () => {
      const month = $('#close-month').value;
      if (!month) return;
      const closed = [...(store.settings.closedMonths || [])];
      if (!closed.includes(month)) closed.push(month);
      await store.save('settings', { ...store.settings, closedMonths: closed }, { summary: ar.closeMonth });
      toast(ar.saved); draw();
    });
    root.querySelectorAll('[data-reopen]').forEach((b) => b.addEventListener('click', async () => {
      const closed = (store.settings.closedMonths || []).filter((m) => m !== b.dataset.reopen);
      await store.save('settings', { ...store.settings, closedMonths: closed }, { summary: ar.reopenMonth });
      draw();
    }));
    const pinSet = $('#pin-set');
    if (pinSet) pinSet.addEventListener('click', () => {
      openSheet({
        title: ar.setPin,
        bodyHtml: `<div class="field"><label>${esc(ar.quickUnlockPin)}</label>
          <input id="pin-value" class="pin-input" inputmode="numeric" type="password" autocomplete="new-password"></div>
          <div class="sheet-actions"><button class="btn" id="pin-save">${esc(ar.save)}</button>
          <button class="btn secondary" id="pin-cancel">${esc(ar.cancel)}</button></div>`,
        onMount(sh) {
          sh.body.querySelector('#pin-cancel').addEventListener('click', () => sh.close());
          sh.body.querySelector('#pin-save').addEventListener('click', async () => {
            const pin = sh.body.querySelector('#pin-value').value.trim();
            if (pin.length < 4) return;
            const stored = await hashPin(pin);
            await store.saveMeta({ quickUnlock: stored });
            toast(ar.saved); sh.close(); draw();
          });
        },
      });
    });
    const pinRemove = $('#pin-remove');
    if (pinRemove) pinRemove.addEventListener('click', async () => {
      await store.saveMeta({ quickUnlock: null });
      toast(ar.saved); draw();
    });
    const enterDemo = $('#enter-demo');
    if (enterDemo) enterDemo.addEventListener('click', async () => {
      try { localStorage.setItem(DEMO_FLAG_KEY, '1'); } catch { /* ignore */ }
      location.hash = '#/all/home';
      location.reload();
    });
    const exitDemo = $('#exit-demo');
    if (exitDemo) exitDemo.addEventListener('click', async () => {
      try { localStorage.removeItem(DEMO_FLAG_KEY); } catch { /* ignore */ }
      location.hash = '#/all/home';
      location.reload();
    });
    // If demo DB is empty, seed it
    if (store.demo && store.live('documents').length === 0) {
      await seedDemoData();
      draw();
    }
  };
  draw();
}
export { dateAr, confirmSheet };
