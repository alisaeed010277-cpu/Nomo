// Settings: business identity, appearance, divisions, categories, behaviour, security, data.

import { DIVISION_IDS, DIVISIONS } from '../../config/divisions.js';
import { SCHEMA_VERSION, SYNCED_STORES } from '../../db.js';
import { storageStatus, requestPersistentStorage } from '../../backup.js';
import { isBackendConfigured, apiBase } from '../../config/backend.js';
import { APP_VERSION } from '../../config/version.js';
import { t } from '../../i18n/ar.js';
import { digits, money, today } from '../format.js';
import { toWesternDigits } from '../../domain/money.js';
import {
  el, frag, clear, pageHeader, card, button, field, textInput, textArea, numberInput, segmented,
  chip, iconButton, emptyState, sectionTitle,
} from '../components.js';
import { openSheet, confirmSheet, setUnsaved, hasUnsaved, hasDirtySheet } from '../sheet.js';
import { derivePinHash, readQuickUnlock, verifyQuickUnlock, clearQuickUnlockAttempts } from '../../auth/session.js';
import { prepareLogo, LOGO_MAX_BYTES } from '../../docs/logo.js';
import { toast, showBanner } from '../toast.js';

const THEME_KEY = 'pt-theme';

export async function render(ctx) {
  const { store, container } = ctx;
  let settings = await store.settings();
  const meta = {
    quickUnlock: (await store.getMeta('quickUnlock', null)) || { enabled: false, salt: '', hash: '', iterations: 0 },
    schemaVersion: await store.getMeta('schemaVersion', SCHEMA_VERSION),
    lastBackupAt: await store.getMeta('lastBackupAt', null),
  };
  const storage = await storageStatus();
  const counts = await store.counts();
  const body = el('div', { class: 'stack' });
  // Every card save on this page reports its own failure with a visible
  // toast and keeps the typed draft (and its guard) exactly as it was: a
  // rejected saveSettings used to escape as an unhandled rejection — no
  // word to the user, the card looking saved, the change simply gone.
  const reportSaveError = () => toast(t('common.saveFailed'), { tone: 'error', duration: 6000 });
  // Every settings card/draft carries its OWN base: the values of the
  // fields it owns, as drawn. The store re-checks those fields inside the
  // write transaction, so a stale card is refused visibly instead of
  // stomping another tab's save of the same field, while a sibling card's
  // disjoint save in this tab neither refreshes nor invalidates it. (The
  // old shared rev was refreshed by a profile save's reload, which let a
  // stale categories draft overwrite the other tab silently.)
  const cloneSetting = (value) => (value && typeof value === 'object'
    ? JSON.parse(JSON.stringify(value)) : value);
  // Every private save reloads the shared settings snapshot: division
  // names and cheque mode used to save without it, so home and the
  // division header kept the old values until a full reload.
  const savePrivate = async (patch, baseValues) => {
    const saved = await store.saveSettings('private', patch, { baseValues });
    // The save already landed: a failed snapshot reload must not
    // report it as a failed save.
    try { if (ctx.app.reloadSettings) await ctx.app.reloadSettings(); } catch { /* snapshot only */ }
    return saved;
  };
  // Group cards (division names, categories, thresholds) merge per
  // sub-field/group/item instead of refusing on the whole object: two
  // tabs editing disjoint names/groups both land, and only a same-leaf
  // clash is refused — with the clashing path named in the error.
  const savePrivateMerged = async (patch, mergeFields) => {
    const saved = await store.saveSettings('private', patch, { mergeFields });
    // The save already landed: a failed snapshot reload must not
    // report it as a failed save.
    try { if (ctx.app.reloadSettings) await ctx.app.reloadSettings(); } catch { /* snapshot only */ }
    return saved;
  };
  const isStaleSave = (error) => Boolean(error && error.code === 'validation.recordChangedElsewhere');
  // Autosave scalar cards (theme, cheque mode, credit days, chicks
  // stock) have no draft to discard: on a same-field clash the exit is
  // reloading the newest value and its base, so the next choice is a
  // fresh decision instead of every retry refusing on the stale base.
  const freshPrivate = async () => {
    const fresh = await store.settings().catch(() => null);
    return fresh ? fresh.private : null;
  };

  // --- company profile: ONE card, one draft, one save -------------------
  // This used to be two cards editing the same public fields (business name,
  // phone, address, logo) with different file accept lists; saving the first
  // after changing the logo in the second wrote the stale logo back. Every
  // public field now lives here, edits one draft, and saves once.
  const draftPublic = { ...settings.public };
  let basePublic = cloneSetting(settings.public);
  const profilePreview = el('div', { class: 'profile-preview' });
  const renderProfilePreview = () => {
    clear(profilePreview);
    profilePreview.appendChild(el('div', { class: 'profile-preview__head' },
      el('div', { class: 'profile-preview__text' },
        el('strong', { class: 'profile-preview__name' }, draftPublic.businessName || t('app.name')),
        draftPublic.activity ? el('span', { class: 'profile-preview__line' }, draftPublic.activity) : null,
        draftPublic.phone ? el('span', { class: 'profile-preview__line' }, draftPublic.phone) : null,
        draftPublic.address ? el('span', { class: 'profile-preview__line' }, draftPublic.address) : null),
      draftPublic.logoDataUrl
        ? el('img', { class: 'profile-preview__logo', src: draftPublic.logoDataUrl, alt: '' })
        : el('img', { class: 'profile-preview__logo', src: './assets/logo.png', alt: '' })));
  };
  renderProfilePreview();
  // Input refs so a discard/reload (and adopting another tab's disjoint
  // save) can rewrite the boxes without redrawing the whole page over a
  // sibling card's draft.
  const profileInputs = {};
  const profileField = (key, labelKey, options = {}) => {
    const control = options.multiline
      ? textArea({
        value: draftPublic[key] || '',
        onInput: (value) => { draftPublic[key] = value; setUnsaved(true, 'settings:profile'); },
      })
      : textInput({
        value: draftPublic[key] || '',
        dir: options.ltr ? 'ltr' : null,
        placeholder: options.placeholder || null,
        onInput: (value) => {
          draftPublic[key] = value;
          setUnsaved(true, 'settings:profile');
          if (['businessName', 'activity', 'phone', 'address'].includes(key)) renderProfilePreview();
        },
      });
    profileInputs[key] = control;
    return field({ label: t(labelKey), control, hint: options.hint || null });
  };
  const logoInput = el('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp', class: 'visually-hidden', id: 'logo-file-input' });
  const logoFileName = el('span', { class: 'file-picker__name' }, t('settings.noFileChosen'));
  const logoPicker = el('label', { class: 'file-picker', for: 'logo-file-input' },
    el('span', { class: 'file-picker__button' }, t('settings.chooseLogo')),
    logoFileName);
  logoInput.addEventListener('change', async () => {
    const file = logoInput.files && logoInput.files[0];
    if (!file) return;
    logoFileName.textContent = file.name;
    // The logo is shrunk before it is stored: the settings row syncs to every device, so an
    // untouched 3 MB photo would travel forever. PNG keeps its transparency, everything else
    // becomes JPEG, and the result is capped well under the sync budget.
    try {
      const prepared = await prepareLogo(file);
      draftPublic.logoDataUrl = prepared.dataUrl;
      setUnsaved(true, 'settings:profile');
      renderProfilePreview();
    } catch (error) {
      const key = error && typeof error.message === 'string' && error.message.startsWith('logo.') ? error.message : 'logo.read';
      toast(t(key), { tone: 'danger' });
    }
  });

  const invoiceBalancesInput = el('input', {
    type: 'checkbox',
    checked: draftPublic.showInvoiceBalances !== false,
    onChange: (event) => { draftPublic.showInvoiceBalances = event.target.checked; setUnsaved(true, 'settings:profile'); },
  });
  // The way out of a same-field clash (or any trapped draft): drop this
  // card's edits and reload the newest saved values into its boxes only —
  // sibling cards' drafts and guards are untouched.
  const discardProfile = async () => {
    let fresh;
    try {
      fresh = await store.settings();
    } catch {
      reportSaveError();
      return; // draft and guard stay exactly as typed
    }
    for (const key of Object.keys(draftPublic)) delete draftPublic[key];
    Object.assign(draftPublic, fresh.public);
    basePublic = cloneSetting(fresh.public);
    settings.public = { ...fresh.public };
    for (const [key, input] of Object.entries(profileInputs)) input.value = draftPublic[key] || '';
    invoiceBalancesInput.checked = draftPublic.showInvoiceBalances !== false;
    logoFileName.textContent = t('settings.noFileChosen');
    renderProfilePreview();
    setUnsaved(false, 'settings:profile');
    toast(t('settings.discarded'), { tone: 'success' });
    ctx.app.reloadSettings();
  };

  body.appendChild(card({
    title: t('settings.companyProfile'),
    subtitle: t('settings.companyProfileHint'),
    children: frag(
      el('div', { class: 'grid-2' },
        profileField('businessName', 'settings.businessName'),
        profileField('activity', 'settings.activity')),
      el('div', { class: 'grid-2' },
        profileField('phone', 'settings.phone', { ltr: true }),
        profileField('whatsapp', 'settings.whatsapp', { ltr: true })),
      profileField('address', 'settings.address'),
      el('div', { class: 'grid-2' },
        profileField('commercialRegister', 'settings.commercialRegister', { ltr: true }),
        profileField('taxNumber', 'settings.taxNumber', { ltr: true })),
      el('div', { class: 'grid-2' },
        profileField('email', 'settings.email', { ltr: true }),
        profileField('footerNote', 'settings.footerNote')),
      profileField('invoiceTerms', 'settings.invoiceTerms', { multiline: true }),
      el('div', { class: 'grid-2' },
        profileField('signatureReceiver', 'settings.signatureReceiver'),
        profileField('signatureAccountant', 'settings.signatureAccountant')),
      field({ label: t('settings.logo'), control: frag(logoInput, logoPicker), hint: t('settings.logoHint') }),
      el('div', { class: 'row-actions' },
        button({
          label: t('settings.removeLogo'),
          tone: 'ghost',
          onClick: () => {
            draftPublic.logoDataUrl = '';
            setUnsaved(true, 'settings:profile');
            logoFileName.textContent = t('settings.noFileChosen');
            renderProfilePreview();
          },
        })),
      profilePreview,
      el('div', { class: 'grid-2' },
        profileField('homeName', 'settings.homeName', { placeholder: t('app.name') }),
        profileField('homeTagline', 'settings.homeTagline', { placeholder: t('app.tagline') })),
      el('p', { class: 'muted' }, t('settings.homeHint')),
      // The one control that owns «إظهار الرصيد السابق والحالي على الفاتورة»: it is a
      // property of the printed sheet, so it sits with the company profile and writes
      // the public row — the same row the print reads (js/docs/documents.js).
      el('label', { class: 'checkbox' },
        invoiceBalancesInput,
        el('span', { class: 'checkbox__label' }, t('settings.invoiceBalances'))),
      el('div', { class: 'row-actions' },
        button({
          label: t('common.save'),
          onClick: async () => {
            const snapshot = { ...draftPublic };
            // Only fields this card actually changed are written, each
            // checked against its drawn base: an untouched field another
            // tab changed meanwhile is never written back over it.
            const identityKeys = ['id', 'rev', 'createdAt', 'createdBy', 'updatedAt', 'updatedBy', 'deviceId', 'deletedAt'];
            const patch = {};
            const baseValues = {};
            for (const key of Object.keys({ ...basePublic, ...snapshot })) {
              if (identityKeys.includes(key)) continue;
              if (JSON.stringify(snapshot[key]) === JSON.stringify(basePublic[key])) continue;
              patch[key] = snapshot[key];
              baseValues[key] = cloneSetting(basePublic[key]);
            }
            let savedPublic = null;
            try {
              if (Object.keys(patch).length) {
                savedPublic = await store.saveSettings('public', patch, { baseValues });
                if (savedPublic && savedPublic.rev !== undefined) draftPublic.rev = savedPublic.rev;
              }
            } catch (error) {
              // A same-field clash is not a generic failure: say so and
              // name the way out, or the draft is trapped behind its
              // guard with every retry refused the same way.
              if (isStaleSave(error)) {
                toast(t('settings.conflictProfile'), { tone: 'error', duration: 9000 });
              } else {
                reportSaveError();
              }
              return; // draft and guard stay exactly as typed
            }
            // Typing that landed while the save was in flight is NOT part
            // of what was saved: its guard stays up and the page is not
            // redrawn over it, or the completion would erase it silently.
            // Identity stamps are excluded: the save itself bumps rev
            // (copied into the draft above), and counting that as typing
            // left the guard up after every successful save until a
            // second, empty save cleared it (round 36).
            const changedDuringSave = Object.keys({ ...snapshot, ...draftPublic })
              .some((key) => !identityKeys.includes(key) && draftPublic[key] !== snapshot[key]);
            if (savedPublic) {
              // Adopt another tab's disjoint save into the fields this
              // card did not touch, so the boxes and the next base are
              // the newest values instead of a stale copy that would
              // clash on the next edit of that field.
              const balancesUntouched = draftPublic.showInvoiceBalances === snapshot.showInvoiceBalances;
              for (const key of Object.keys(savedPublic)) {
                if (identityKeys.includes(key) || key in patch) continue;
                if (draftPublic[key] !== snapshot[key]) continue; // typed during save
                draftPublic[key] = savedPublic[key];
                if (profileInputs[key]) profileInputs[key].value = savedPublic[key] || '';
              }
              if (!('showInvoiceBalances' in patch) && balancesUntouched) {
                invoiceBalancesInput.checked = draftPublic.showInvoiceBalances !== false;
              }
              renderProfilePreview();
              basePublic = cloneSetting(savedPublic);
            } else {
              basePublic = cloneSetting(snapshot);
            }
            // Only this card's guard clears (3.3.27): another card's draft
            // keeps its guard, and the page is not redrawn over it — a
            // rerender would rebuild that card from saved values and drop
            // its typed draft just as silently.
            if (!changedDuringSave) setUnsaved(false, 'settings:profile');
            settings.public = { ...settings.public, ...(savedPublic || snapshot) };
            toast(t('common.saved'), { tone: 'success' });
            ctx.app.reloadSettings();
            if (!hasUnsaved()) ctx.rerender();
          },
        }),
        button({
          label: t('settings.discardProfile'),
          tone: 'ghost',
          onClick: discardProfile,
        }))),
  }));

  // --- appearance --------------------------------------------------------
  const themeNode = el('div');
  let baseTheme = settings.private.theme;
  const renderAppearance = () => {
    clear(themeNode);
    themeNode.appendChild(segmented({
      options: [
        { value: 'light', label: t('settings.themeLight') },
        { value: 'dark', label: t('settings.themeDark') },
        { value: 'auto', label: t('settings.themeAuto') },
      ],
      value: localStorage.getItem(THEME_KEY) || settings.private.theme || 'auto',
      onChange: async (value) => {
        try {
          await savePrivate({ theme: value }, { theme: baseTheme });
          baseTheme = value;
        } catch (error) {
          if (isStaleSave(error)) {
            const fresh = await freshPrivate();
            if (fresh) {
              baseTheme = fresh.theme;
              settings.private.theme = fresh.theme;
              localStorage.setItem(THEME_KEY, fresh.theme);
              ctx.app.reloadSettings();
            }
            toast(t('settings.conflictReloaded'), { tone: 'error', duration: 9000 });
          } else {
            reportSaveError();
          }
          renderAppearance(); // selection back to the saved theme
          return;
        }
        settings.private.theme = value;
        localStorage.setItem(THEME_KEY, value);
        ctx.app.reloadSettings();
        renderAppearance();
      },
    }));
  };
  renderAppearance();
  body.appendChild(card({
    title: t('settings.appearance'),
    children: frag(
      field({ label: t('settings.theme'), control: themeNode })),
  }));

  // --- divisions ---------------------------------------------------------
  // Its own draft object, like the profile card: other cards reassign the
  // local `settings` snapshot when they save, and a draft living inside
  // that snapshot would be silently swapped for the saved names before
  // this card's own save read it (3.3.27).
  const draftDivisionNames = { ...settings.private.divisionNames };
  let baseDivisionNames = cloneSetting(settings.private.divisionNames);
  const divisionInputs = {};
  const divisionRows = el('div', { class: 'stack' });
  for (const id of DIVISION_IDS) {
    const input = textInput({
      value: draftDivisionNames[id] || DIVISIONS[id].nameAr,
      onInput: (value) => { draftDivisionNames[id] = value; setUnsaved(true, 'settings:divisions'); },
    });
    divisionInputs[id] = input;
    divisionRows.appendChild(el('div', { class: 'grid-2' },
      field({ label: t(`divisions.${id}`), control: input }),
      el('div', { class: 'muted division-color-note', dataset: { division: id } }, t('settings.divisionColorNote', { prefix: DIVISIONS[id].prefix }))));
  }
  // The way out of a same-division clash: drop this card's edits and
  // reload the newest saved names into its boxes only.
  const discardDivisions = async () => {
    let fresh;
    try {
      fresh = await store.settings();
    } catch {
      reportSaveError();
      return; // draft and guard stay exactly as typed
    }
    for (const id of DIVISION_IDS) {
      draftDivisionNames[id] = fresh.private.divisionNames[id];
      divisionInputs[id].value = draftDivisionNames[id] || DIVISIONS[id].nameAr;
    }
    baseDivisionNames = cloneSetting(fresh.private.divisionNames);
    settings.private.divisionNames = { ...fresh.private.divisionNames };
    setUnsaved(false, 'settings:divisions');
    toast(t('settings.discarded'), { tone: 'success' });
  };
  body.appendChild(card({
    title: t('settings.divisions'),
    children: frag(divisionRows, el('div', { class: 'row-actions' },
      button({
        label: t('common.save'),
        onClick: async () => {
          const snapshot = { ...draftDivisionNames };
          let savedPrivate = null;
          try {
            // Per-division merge: another tab renaming a DIFFERENT
            // division merges under this draft instead of refusing it.
            savedPrivate = await savePrivateMerged(
              { divisionNames: snapshot },
              { divisionNames: { kind: 'record', base: baseDivisionNames } });
          } catch (error) {
            if (isStaleSave(error)) {
              // Same division, two names: name the clash and the exit.
              const clashId = error.details && error.details.path && error.details.path[1];
              const fresh = await store.settings().catch(() => null);
              toast(t('settings.conflictDivision', {
                division: clashId ? t(`divisions.${clashId}`) : t('settings.divisions'),
                current: (fresh && clashId && fresh.private.divisionNames[clashId]) || '',
              }), { tone: 'error', duration: 9000 });
            } else {
              reportSaveError();
            }
            return; // draft and guard stay exactly as typed
          }
          const mergedNames = savedPrivate && savedPrivate.divisionNames
            ? { ...savedPrivate.divisionNames } : { ...snapshot };
          baseDivisionNames = cloneSetting(mergedNames);
          // Adopt the merged names (the other tab's disjoint rename
          // included) into every box not typed in during the save.
          for (const id of DIVISION_IDS) {
            if (draftDivisionNames[id] !== snapshot[id]) continue;
            draftDivisionNames[id] = mergedNames[id];
            divisionInputs[id].value = mergedNames[id] || DIVISIONS[id].nameAr;
          }
          // Typing during the save is not part of what was saved: keep
          // its guard and do not redraw the page over it.
          const changedDuringSave = Object.keys({ ...mergedNames, ...draftDivisionNames })
            .some((key) => draftDivisionNames[key] !== mergedNames[key]);
          // Only this card's guard clears, and no redraw over another
          // card's unsaved draft (3.3.27, as on the profile card above).
          if (!changedDuringSave) setUnsaved(false, 'settings:divisions');
          settings.private.divisionNames = { ...mergedNames };
          toast(t('common.saved'), { tone: 'success' });
          if (!hasUnsaved()) ctx.rerender();
        },
      }),
      button({
        label: t('settings.discardDivisions'),
        tone: 'ghost',
        onClick: discardDivisions,
      }))),
  }));

  // --- categories --------------------------------------------------------
  // Its own state, like the profile/divisions drafts: sibling cards reassign
  // the local `settings` snapshot when they save (credit/cheque autosave,
  // profile, thresholds), and groups closing over the old snapshot's lists
  // then pushed into a list nobody saved — the new category vanished on the
  // redraw, and a removal silently came back (3.3.28).
  let draftCategories = {
    shared: [...settings.private.categories.shared],
    direct: Object.fromEntries(DIVISION_IDS.map((id) => [id, [...(settings.private.categories.direct[id] || [])]])),
  };
  // Typed «أضف فئة» text is a draft too: it survives a sibling group's
  // add/remove redraw and holds the page guard while it is non-empty, so
  // leaving, a sibling card's rerender, «تحديث الآن» and the demo exit all
  // refuse over it instead of dropping it without a word (3.3.28).
  const draftCategoryText = {};
  const syncCategoryGuard = () => {
    setUnsaved(Object.values(draftCategoryText).some((value) => value.trim() !== ''), 'settings:categories');
  };
  const cloneCategories = (source) => ({
    shared: [...(source.shared || [])],
    direct: Object.fromEntries(DIVISION_IDS.map((id) => [id, [...((source.direct && source.direct[id]) || [])]])),
  });
  let baseCategories = cloneCategories(draftCategories);
  // The next list is committed to the card's state only AFTER the save
  // lands: mutating first meant a failed save still showed the added chip
  // (or hid the removed one) as if it were saved, with no word at all.
  // The save merges per group/item against the drawn base: another tab
  // adding a different category (same group or another) or removing a
  // different one merges under this add/remove instead of refusing it
  // with a trapped draft; the same name added in both tabs lands once.
  const saveCategories = async (next) => {
    const categories = cloneCategories(next);
    let savedPrivate = null;
    try {
      savedPrivate = await savePrivateMerged(
        { categories },
        {
          categories: {
            kind: 'record',
            base: baseCategories,
            children: {
              shared: { kind: 'set' },
              direct: {
                kind: 'record',
                children: Object.fromEntries(DIVISION_IDS.map((id) => [id, { kind: 'set' }])),
              },
            },
          },
        });
    } catch {
      reportSaveError();
      return false;
    }
    const mergedCategories = savedPrivate && savedPrivate.categories
      ? cloneCategories(savedPrivate.categories) : categories;
    draftCategories = mergedCategories;
    baseCategories = cloneCategories(mergedCategories);
    settings.private.categories = cloneCategories(mergedCategories);
    return true;
  };
  const categoriesNode = el('div', { class: 'stack' });
  const renderCategories = () => {
    clear(categoriesNode);
    const groups = [{ key: 'shared', label: t('common.shared'), list: draftCategories.shared }]
      .concat(DIVISION_IDS.map((id) => ({
        key: id,
        label: t(`divisions.${id}`),
        list: draftCategories.direct[id],
      })));
    const withGroupList = (group, list) => {
      const next = cloneCategories(draftCategories);
      if (group.key === 'shared') next.shared = list;
      else next.direct[group.key] = list;
      return next;
    };
    for (const group of groups) {
      const chips = el('div', { class: 'chips' });
      for (const category of group.list) {
        chips.appendChild(el('span', { class: 'chip chip--removable' },
          category,
          iconButton(t('common.remove'), '×', async () => {
            // Typed text in any group survives this redraw through
            // draftCategoryText, including typing during the save itself.
            if (await saveCategories(withGroupList(group, group.list.filter((row) => row !== category)))) {
              renderCategories();
            }
          })));
      }
      const addInput = textInput({
        placeholder: t('settings.addCategory'),
        value: draftCategoryText[group.key] || '',
        onInput: (value) => { draftCategoryText[group.key] = value; syncCategoryGuard(); },
      });
      const addButton = button({
        label: t('common.add'),
        tone: 'ghost',
        size: 'sm',
        onClick: async () => {
          const typedText = addInput.value;
          const value = typedText.trim();
          if (!value) return;
          const next = withGroupList(group,
            group.list.includes(value) ? [...group.list] : [...group.list, value]);
          if (!await saveCategories(next)) return; // text and guard stay
          // Clear only the text that was actually saved: anything typed
          // into this same box while the save ran is a new draft and
          // must come back in the redraw, guard and all.
          if ((draftCategoryText[group.key] || '') === typedText) draftCategoryText[group.key] = '';
          syncCategoryGuard();
          renderCategories();
        },
      });
      categoriesNode.appendChild(el('div', { class: 'category-group' },
        el('h4', { class: 'category-group__title' }, group.label),
        chips,
        el('div', { class: 'inline-add' }, addInput, addButton)));
    }
  };
  renderCategories();
  body.appendChild(card({ title: t('settings.categories'), children: categoriesNode }));

  // --- behaviour ---------------------------------------------------------
  const negativeNode = el('div');
  let baseChicksTracks = settings.private.chicksDefaultTracksStock;
  const renderBehaviour = () => {
    clear(negativeNode);
    // Selling without stock is closed and has no switch any more: the store refuses
    // a sale beyond the available quantity, whatever an older settings row says.
    negativeNode.appendChild(el('p', { class: 'muted' }, t('settings.negativeStockClosed')));
    negativeNode.appendChild(el('label', { class: 'checkbox' },
      el('input', {
        type: 'checkbox',
        checked: settings.private.chicksDefaultTracksStock !== false,
        onChange: async (event) => {
          const checked = event.target.checked;
          try {
            await savePrivate({ chicksDefaultTracksStock: checked }, { chicksDefaultTracksStock: baseChicksTracks });
            baseChicksTracks = checked;
          } catch (error) {
            if (isStaleSave(error)) {
              const fresh = await freshPrivate();
              if (fresh) {
                baseChicksTracks = fresh.chicksDefaultTracksStock;
                settings.private.chicksDefaultTracksStock = fresh.chicksDefaultTracksStock;
                event.target.checked = fresh.chicksDefaultTracksStock !== false;
              } else {
                event.target.checked = !checked;
              }
              toast(t('settings.conflictReloaded'), { tone: 'error', duration: 9000 });
            } else {
              event.target.checked = !checked; // back to the saved state
              reportSaveError();
            }
            return;
          }
          settings.private.chicksDefaultTracksStock = checked;
          toast(t('common.saved'), { tone: 'success' });
        },
      }),
      el('span', { class: 'checkbox__label' }, t('settings.chicksStocked'))));
    const thresholds = el('div', { class: 'inline-add' });
    thresholds.appendChild(el('span', { class: 'muted' }, t('settings.expiryThresholds')));
    for (const threshold of settings.private.nearExpiryThresholds) {
      thresholds.appendChild(chip(`${digits(threshold)} ${t('common.days')}`, 'info'));
    }
    negativeNode.appendChild(thresholds);
  };
  renderBehaviour();
  body.appendChild(card({ title: t('settings.behaviour'), children: negativeNode }));

  // --- M3: credit terms, cheque timing, medicines expiry ------------------
  // The thresholds text lives outside renderM3(): the cheque-mode autosave
  // redraws this whole card, and a draft held only in the input's DOM value
  // was rebuilt from the saved thresholds — typed text gone, guard still
  // claiming unsaved work (3.3.28).
  let draftThresholdsText = null;
  // The credit-days values live outside renderM3() for the same reason:
  // typing them while the cheque-mode autosave is in flight used to be
  // rebuilt from the saved values when that save redrew the card.
  const draftCreditDays = { creditDaysCustomer: null, creditDaysSupplier: null };
  const baseCreditDays = {
    creditDaysCustomer: settings.private.creditDaysCustomer,
    creditDaysSupplier: settings.private.creditDaysSupplier,
  };
  let baseChequeMode = settings.private.chequeBalanceAt;
  let baseThresholds = cloneSetting(settings.private.nearExpiryThresholds);
  const creditDaysTimers = { creditDaysCustomer: null, creditDaysSupplier: null };
  // Debounced + bounded (F-24): typing 3 then 35 used to save 3 first.
  // The draft and its unsaved guard land immediately; the write waits for
  // a pause, and a value outside 1-365 is refused with a word, not saved.
  const scheduleCreditDays = (key, value, fallback) => {
    draftCreditDays[key] = value;
    setUnsaved(true, 'settings:creditDays');
    if (creditDaysTimers[key]) clearTimeout(creditDaysTimers[key]);
    creditDaysTimers[key] = setTimeout(() => {
      creditDaysTimers[key] = null;
      if (value !== null && value !== undefined && value !== 0
        && (!Number.isInteger(value) || value < 1 || value > 365)) {
        toast(t('settings.creditDaysInvalid'), { tone: 'error', duration: 6000 });
        return; // draft stays in its box, guarded, until corrected
      }
      saveCreditDays(key, value, fallback);
    }, 800);
  };
  const saveCreditDays = async (key, value, fallback) => {
    draftCreditDays[key] = value;
    // Until the autosave lands (and if it fails) the typed value is an
    // unsaved page draft: leaving must refuse with a word, not drop it
    // silently the way it did when only the toast said «تعذّر الحفظ».
    setUnsaved(true, 'settings:creditDays');
    try {
      await savePrivate({ [key]: value || fallback }, { [key]: baseCreditDays[key] });
      baseCreditDays[key] = value || fallback;
    } catch (error) {
      if (isStaleSave(error)) {
        const fresh = await freshPrivate();
        if (fresh) {
          baseCreditDays[key] = fresh[key];
          settings.private[key] = fresh[key];
          if (draftCreditDays[key] === value) draftCreditDays[key] = null;
          if (draftCreditDays.creditDaysCustomer === null && draftCreditDays.creditDaysSupplier === null) {
            setUnsaved(false, 'settings:creditDays');
          }
          renderM3(); // box back to the newest saved value; other drafts survive
        }
        toast(t('settings.conflictReloaded'), { tone: 'error', duration: 9000 });
        return;
      }
      reportSaveError();
      return; // the typed value stays in its box, unsaved and guarded
    }
    settings.private[key] = value || fallback;
    // Clear the draft only if nothing newer was typed during the save.
    if (draftCreditDays[key] === value) draftCreditDays[key] = null;
    if (draftCreditDays.creditDaysCustomer === null && draftCreditDays.creditDaysSupplier === null) {
      setUnsaved(false, 'settings:creditDays');
    }
    toast(t('common.saved'), { tone: 'success' });
  };
  const m3Node = el('div', { class: 'stack' });
  const renderM3 = () => {
    clear(m3Node);
    m3Node.appendChild(el('div', { class: 'grid-2' },
      field({
        label: t('credit.defaultCustomer'),
        control: numberInput({
          value: draftCreditDays.creditDaysCustomer ?? settings.private.creditDaysCustomer,
          scale: 0,
          onChange: (value) => scheduleCreditDays('creditDaysCustomer', value, 35),
        }),
      }),
      field({
        label: t('credit.defaultSupplier'),
        control: numberInput({
          value: draftCreditDays.creditDaysSupplier ?? settings.private.creditDaysSupplier,
          scale: 0,
          onChange: (value) => scheduleCreditDays('creditDaysSupplier', value, 30),
        }),
      })));
    m3Node.appendChild(el('p', { class: 'muted' }, t('settings.creditDaysHint')));
    m3Node.appendChild(field({
      label: t('settings.chequeMode'),
      control: segmented({
        options: [
          { value: 'receipt', label: t('settings.chequeReceipt') },
          { value: 'clearing', label: t('settings.chequeClearing') },
        ],
        value: settings.private.chequeBalanceAt || 'receipt',
        onChange: async (value) => {
          try {
            await savePrivate({ chequeBalanceAt: value }, { chequeBalanceAt: baseChequeMode });
            baseChequeMode = value;
          } catch (error) {
            if (isStaleSave(error)) {
              const fresh = await freshPrivate();
              if (fresh) {
                baseChequeMode = fresh.chequeBalanceAt;
                settings.private.chequeBalanceAt = fresh.chequeBalanceAt;
              }
              toast(t('settings.conflictReloaded'), { tone: 'error', duration: 9000 });
            } else {
              reportSaveError();
            }
            renderM3(); // selection back to the saved mode; drafts survive
            return;
          }
          settings.private.chequeBalanceAt = value;
          await ctx.store.refreshDerivedStores();
          toast(t('common.saved'), { tone: 'success' });
          renderM3();
        },
      }),
      hint: t('settings.chequeModeHint'),
    }));
    const thresholdsInput = textInput({
      value: draftThresholdsText ?? (settings.private.nearExpiryThresholds || []).join(', '),
      onInput: (value) => { draftThresholdsText = value; setUnsaved(true, 'settings:thresholds'); },
      onEnter: () => {},
    });
    m3Node.appendChild(field({
      label: t('settings.expiryThresholds'),
      control: thresholdsInput,
      hint: t('settings.expiryThresholdsHint'),
    }));
    const saveThresholds = button({
      label: t('common.save'),
      tone: 'ghost',
      size: 'sm',
      onClick: async () => {
        const input = thresholdsInput;
        const tokens = String(input && input.value ? input.value : '')
          .split(/[,\s\u060C]+/)
          .map((value) => toWesternDigits(value).trim())
          .filter((value) => value !== '');
        const values = tokens.map((value) => Number(value));
        // A wrong or empty entry used to be swallowed silently, leaving the old
        // thresholds in place with no word to the user. Say so and save nothing.
        if (!values.length
          || values.some((value) => !Number.isInteger(value) || value <= 0 || value > 3650)) {
          toast(t('settings.expiryThresholdsInvalid'), { tone: 'error' });
          input.focus();
          return;
        }
        const typedText = input.value;
        const savedValues = values.slice(0, 6);
        let savedPrivate = null;
        try {
          // List merge like the categories: another tab adding a
          // different threshold merges instead of refusing this save.
          savedPrivate = await savePrivateMerged(
            { nearExpiryThresholds: savedValues },
            { nearExpiryThresholds: { kind: 'set', base: baseThresholds } });
        } catch {
          reportSaveError();
          return; // typed text, guard and old chips all stay as they were
        }
        const mergedThresholds = savedPrivate && Array.isArray(savedPrivate.nearExpiryThresholds)
          ? [...savedPrivate.nearExpiryThresholds] : savedValues;
        baseThresholds = [...mergedThresholds];
        settings.private.nearExpiryThresholds = mergedThresholds;
        // Typing during the save is a new draft, not part of what was
        // saved: keep its text and guard, and leave the live input (and
        // its caret) alone instead of redrawing over it.
        const changedDuringSave = draftThresholdsText !== null && draftThresholdsText !== typedText;
        if (!changedDuringSave) {
          draftThresholdsText = null;
          setUnsaved(false, 'settings:thresholds');
          renderM3();
        }
        // The behaviour card's threshold chips read the same values:
        // redraw them now or they keep showing the old thresholds until
        // the whole page happens to rerender.
        renderBehaviour();
        toast(t('common.saved'), { tone: 'success' });
      },
    });
    const discardThresholds = button({
      label: t('settings.discardThresholds'),
      tone: 'ghost',
      size: 'sm',
      onClick: async () => {
        let fresh;
        try {
          fresh = await store.settings();
        } catch {
          reportSaveError();
          return; // typed text and guard stay exactly as they were
        }
        draftThresholdsText = null;
        baseThresholds = cloneSetting(fresh.private.nearExpiryThresholds);
        settings.private.nearExpiryThresholds = [...fresh.private.nearExpiryThresholds];
        setUnsaved(false, 'settings:thresholds');
        renderM3();
        renderBehaviour();
        toast(t('settings.discarded'), { tone: 'success' });
      },
    });
    m3Node.appendChild(el('div', { class: 'row-actions' }, saveThresholds, discardThresholds));
  };
  renderM3();
  body.appendChild(card({ title: t('settings.credit'), children: m3Node }));

  // --- security ----------------------------------------------------------
  body.appendChild(card({
    title: t('settings.security'),
    subtitle: t('settings.quickUnlockHint'),
    children: frag(
      el('p', { class: 'muted' }, meta.quickUnlock.enabled ? t('settings.quickUnlockOn') : t('settings.quickUnlockOff')),
      el('p', { class: 'muted' }, t('settings.quickUnlockMilestoneNote')),
      el('div', { class: 'row-actions' },
        button({
          label: meta.quickUnlock.enabled ? t('settings.changePin') : t('settings.setPin'),
          onClick: () => openPinSheet(ctx, store),
        }),
        meta.quickUnlock.enabled
          ? button({
            label: t('settings.clearPin'),
            tone: 'ghost',
            onClick: () => openClearPinSheet(ctx, store),
          })
          : null)),
  }));

  // --- data --------------------------------------------------------------
  const storageLine = storage.supported
    ? t('settings.storageLine', {
      persisted: storage.persisted ? t('settings.persistedYes') : t('settings.persistedNo'),
      used: storage.usage === null ? '—' : `${digits(Math.round(storage.usage / 1048576))} MB`,
    })
    : t('settings.storageUnsupported');
  const totalRecords = Object.values(counts).reduce((sum, value) => sum + value, 0);
  body.appendChild(card({
    title: t('settings.data'),
    children: frag(
      el('div', { class: 'info-grid' },
        el('div', { class: 'info-cell' }, el('span', { class: 'info-cell__label' }, t('settings.records')), el('strong', {}, digits(totalRecords))),
        el('div', { class: 'info-cell' }, el('span', { class: 'info-cell__label' }, t('settings.appVersion')), el('strong', {}, digits(APP_VERSION))),
        el('div', { class: 'info-cell' }, el('span', { class: 'info-cell__label' }, t('settings.schemaVersion')), el('strong', {}, digits(meta.schemaVersion))),
        el('div', { class: 'info-cell' }, el('span', { class: 'info-cell__label' }, t('settings.lastBackup')), el('strong', {}, meta.lastBackupAt ? digits(String(meta.lastBackupAt).slice(0, 10)) : '—')),
        el('div', { class: 'info-cell' }, el('span', { class: 'info-cell__label' }, t('settings.sync')), el('strong', {}, isBackendConfigured() ? apiBase() : t('settings.syncLocalOnly')))),
      el('p', { class: 'muted' }, storageLine),
      el('div', { class: 'row-actions' },
        button({ label: t('settings.protectStorage'), tone: 'ghost', onClick: async () => {
          const granted = await requestPersistentStorage();
          toast(granted ? t('settings.storageProtected') : t('settings.storageNotGranted'), { tone: granted ? 'success' : 'warning' });
          if (!hasUnsaved()) ctx.rerender();
        } }),
        button({ label: t('backup.openCentre'), onClick: () => ctx.navigate('backup') }))),
  }));

  // --- demo mode ---------------------------------------------------------
  body.appendChild(card({
    title: t('demo.title'),
    subtitle: t('demo.hint'),
    children: frag(
      el('p', { class: 'muted' }, t('demo.explain')),
      el('div', { class: 'row-actions' },
        button({
          label: ctx.mode === 'demo' ? t('demo.exit') : t('demo.enter'),
          tone: ctx.mode === 'demo' ? 'ghost' : 'primary',
          onClick: async () => {
            // Both directions reload the page: never over a dirty draft
            // (a settings card, a typed category, an open editor) (3.3.28).
            if (hasDirtySheet()) {
              toast(t('common.unsavedBlock'), { tone: 'warning' });
              return;
            }
            if (ctx.mode === 'demo') {
              localStorage.setItem('pt-mode', 'real');
              location.reload();
              return;
            }
            const confirmed = await confirmSheet({
              title: t('demo.enter'),
              message: t('demo.confirm'),
              confirmLabel: t('demo.enter'),
            });
            if (!confirmed) return;
            localStorage.setItem('pt-mode', 'demo');
            location.reload();
          },
        }))),
  }));

  body.appendChild(card({
    title: t('settings.about'),
    children: frag(
      el('p', {}, t('app.name')),
      el('p', { class: 'muted' }, t('settings.aboutVersion', { version: digits(APP_VERSION) })),
      el('p', { class: 'muted' }, t('settings.aboutDataVersion', { version: digits(SCHEMA_VERSION) })),
      el('p', { class: 'muted' }, t('settings.aboutOffline'))),
  }));

  container.appendChild(pageHeader({ title: t('nav.settings'), subtitle: t('settings.subtitle') }));
  container.appendChild(body);
}

function openClearPinSheet(ctx, store) {
  const body = el('div', { class: 'stack' });
  let current = '';
  body.appendChild(field({
    label: t('settings.currentPin'),
    control: textInput({ type: 'password', onInput: (value) => { current = value; } }),
  }));
  const sheet = openSheet({
    title: t('settings.clearPin'),
    content: body,
    actions: [
      { label: t('common.cancel'), onClick: () => {} },
      {
        label: t('settings.clearPin'),
        primary: true,
        tone: 'danger',
        closeOnClick: false,
        onClick: async () => {
          // Clearing needs the current PIN (F-23): anyone holding the
          // unlocked phone must not silently remove its lock.
          if (!(await verifyQuickUnlock(store.db, current))) {
            sheet.showError(t('settings.currentPinWrong'));
            return;
          }
          try {
            await store.setMeta('quickUnlock', { enabled: false, salt: '', hash: '', iterations: 0 });
            await clearQuickUnlockAttempts(store.db);
          } catch {
            toast(t('common.saveFailed'), { tone: 'error', duration: 6000 });
            sheet.showError(t('common.saveFailed'));
            return;
          }
          toast(t('settings.pinCleared'), { tone: 'success' });
          sheet.close();
          if (!hasUnsaved()) ctx.rerender();
        },
      },
    ],
  });
}

async function openPinSheet(ctx, store) {
  const existing = await readQuickUnlock(store.db);
  const body = el('div', { class: 'stack' });
  let current = '';
  let pin = '';
  let confirm = '';
  body.appendChild(el('p', { class: 'muted' }, t('settings.pinRules')));
  if (existing.enabled) {
    body.appendChild(field({
      label: t('settings.currentPin'),
      control: textInput({ type: 'password', onInput: (value) => { current = value; } }),
    }));
  }
  body.appendChild(field({
    label: t('settings.pin'),
    control: textInput({ type: 'password', onInput: (value) => { pin = value; } }),
  }));
  body.appendChild(field({
    label: t('settings.pinConfirm'),
    control: textInput({ type: 'password', onInput: (value) => { confirm = value; } }),
  }));
  const sheet = openSheet({
    title: t(existing.enabled ? 'settings.changePin' : 'settings.setPin'),
    content: body,
    actions: [
      { label: t('common.cancel'), onClick: () => {} },
      {
        label: t('common.save'),
        primary: true,
        closeOnClick: false,
        onClick: async () => {
          if (existing.enabled && !(await verifyQuickUnlock(store.db, current))) {
            sheet.showError(t('settings.currentPinWrong'));
            return;
          }
          if (pin.length < 4) {
            sheet.showError(t('settings.pinTooShort'));
            return;
          }
          if (pin !== confirm) {
            sheet.showError(t('settings.pinMismatch'));
            return;
          }
          const saltBytes = crypto.getRandomValues(new Uint8Array(16));
          const salt = [...saltBytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
          const iterations = 100000;
          try {
            const hash = await derivePinHash(pin, salt, iterations);
            await store.setMeta('quickUnlock', { enabled: true, salt, hash, iterations });
            await clearQuickUnlockAttempts(store.db);
          } catch {
            // Visible toast and the sheet stays open with the typed PIN.
            toast(t('common.saveFailed'), { tone: 'error', duration: 6000 });
            sheet.showError(t('common.saveFailed'));
            return;
          }
          toast(t('settings.pinSaved'), { tone: 'success' });
          sheet.close();
          if (!hasUnsaved()) ctx.rerender();
        },
      },
    ],
  });
}
