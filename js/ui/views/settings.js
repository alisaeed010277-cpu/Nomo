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
import { openSheet, confirmSheet, closeTopSheet } from '../sheet.js';
import { derivePinHash } from '../../auth/session.js';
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

  // --- business identity -------------------------------------------------
  const nameInput = textInput({ value: settings.public.businessName, onInput: (value) => { settings.public.businessName = value; } });
  const phoneInput = textInput({ value: settings.public.phone, dir: 'ltr', onInput: (value) => { settings.public.phone = value; } });
  const addressInput = textInput({ value: settings.public.address, onInput: (value) => { settings.public.address = value; } });
  const logoPreview = el('div', { class: 'logo-preview' });
  const renderLogo = () => {
    clear(logoPreview);
    if (settings.public.logoDataUrl) {
      logoPreview.appendChild(el('img', { src: settings.public.logoDataUrl, alt: t('settings.logo'), class: 'logo-preview__img' }));
    } else {
      logoPreview.appendChild(el('span', { class: 'muted' }, t('settings.noLogo')));
    }
  };
  renderLogo();
  const logoInput = el('input', { type: 'file', accept: 'image/*', class: 'visually-hidden', id: 'logo-file-input' });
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
      settings.public.logoDataUrl = prepared.dataUrl;
      renderLogo();
    } catch (error) {
      const key = error && typeof error.message === 'string' && error.message.startsWith('logo.') ? error.message : 'logo.read';
      toast(t(key), { tone: 'danger' });
    }
  });

  body.appendChild(card({
    title: t('settings.business'),
    children: frag(
      el('div', { class: 'grid-2' },
        field({ label: t('settings.businessName'), control: nameInput }),
        field({ label: t('settings.phone'), control: phoneInput })),
      field({ label: t('settings.address'), control: addressInput }),
      field({ label: t('settings.logo'), control: frag(logoInput, logoPicker), hint: t('settings.logoHint') }),
      logoPreview,
      el('div', { class: 'row-actions' },
        button({
          label: t('settings.removeLogo'),
          tone: 'ghost',
          onClick: () => {
            settings.public.logoDataUrl = '';
            logoFileName.textContent = t('settings.noFileChosen');
            renderLogo();
          },
        })),
      el('div', { class: 'grid-2' },
        field({
          label: t('settings.homeName'),
          control: textInput({ value: settings.public.homeName || '', placeholder: t('app.name'), onInput: (value) => { settings.public.homeName = value; } }),
        }),
        field({
          label: t('settings.homeTagline'),
          control: textInput({ value: settings.public.homeTagline || '', placeholder: t('app.tagline'), onInput: (value) => { settings.public.homeTagline = value; } }),
        })),
      el('p', { class: 'muted' }, t('settings.homeHint')),
      el('div', { class: 'row-actions' },
        button({
          label: t('common.save'),
          onClick: async () => {
            await store.saveSettings('public', settings.public);
            toast(t('common.saved'), { tone: 'success' });
            ctx.app.reloadSettings();
            ctx.rerender();
          },
        }))),
  }));

  // --- appearance --------------------------------------------------------
  const themeNode = el('div');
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
        localStorage.setItem(THEME_KEY, value);
        await store.saveSettings('private', { theme: value });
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
  const divisionRows = el('div', { class: 'stack' });
  for (const id of DIVISION_IDS) {
    const input = textInput({
      value: settings.private.divisionNames[id] || DIVISIONS[id].nameAr,
      onInput: (value) => { settings.private.divisionNames[id] = value; },
    });
    divisionRows.appendChild(el('div', { class: 'grid-2' },
      field({ label: t(`divisions.${id}`), control: input }),
      el('div', { class: 'muted division-color-note', dataset: { division: id } }, t('settings.divisionColorNote', { prefix: DIVISIONS[id].prefix }))));
  }
  body.appendChild(card({
    title: t('settings.divisions'),
    children: frag(divisionRows, el('div', { class: 'row-actions' }, button({
      label: t('common.save'),
      onClick: async () => {
        await store.saveSettings('private', { divisionNames: settings.private.divisionNames });
        toast(t('common.saved'), { tone: 'success' });
        ctx.rerender();
      },
    }))),
  }));

  // --- categories --------------------------------------------------------
  const categoriesNode = el('div', { class: 'stack' });
  const renderCategories = () => {
    clear(categoriesNode);
    const groups = [{ key: 'shared', label: t('common.shared'), list: settings.private.categories.shared, setter: (list) => { settings.private.categories.shared = list; } }]
      .concat(DIVISION_IDS.map((id) => ({
        key: id,
        label: t(`divisions.${id}`),
        list: settings.private.categories.direct[id],
        setter: (list) => { settings.private.categories.direct[id] = list; },
      })));
    for (const group of groups) {
      const chips = el('div', { class: 'chips' });
      for (const category of group.list) {
        chips.appendChild(el('span', { class: 'chip chip--removable' },
          category,
          iconButton(t('common.remove'), '×', async () => {
            group.setter(group.list.filter((row) => row !== category));
            await store.saveSettings('private', { categories: settings.private.categories });
            renderCategories();
          })));
      }
      const addInput = textInput({ placeholder: t('settings.addCategory') });
      const addButton = button({
        label: t('common.add'),
        tone: 'ghost',
        size: 'sm',
        onClick: async () => {
          const value = addInput.value.trim();
          if (!value) return;
          if (!group.list.includes(value)) group.list.push(value);
          await store.saveSettings('private', { categories: settings.private.categories });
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
          await store.saveSettings('private', { chicksDefaultTracksStock: event.target.checked });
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

  // --- M4 4.1: the company profile printed on every document --------------
  const profileNode = el('div', { class: 'stack' });
  const profilePreview = el('div', { class: 'profile-preview' });
  const renderProfilePreview = () => {
    clear(profilePreview);
    const publicSettings = settings.public;
    profilePreview.appendChild(el('div', { class: 'profile-preview__head' },
      el('div', { class: 'profile-preview__text' },
        el('strong', { class: 'profile-preview__name' }, publicSettings.businessName || t('app.name')),
        publicSettings.activity ? el('span', { class: 'profile-preview__line' }, publicSettings.activity) : null,
        publicSettings.phone ? el('span', { class: 'profile-preview__line' }, publicSettings.phone) : null,
        publicSettings.address ? el('span', { class: 'profile-preview__line' }, publicSettings.address) : null),
      publicSettings.logoDataUrl
        ? el('img', { class: 'profile-preview__logo', src: publicSettings.logoDataUrl, alt: '' })
        : el('img', { class: 'profile-preview__logo', src: './assets/logo.png', alt: '' })));
  };
  const renderProfile = () => {
    clear(profileNode);
    const fieldFor = (key, labelKey, options = {}) => field({
      label: t(labelKey),
      control: options.multiline
        ? textArea({
          value: settings.public[key] || '',
          onInput: (value) => { draftPublic[key] = value; },
        })
        : textInput({
          value: settings.public[key] || '',
          dir: options.ltr ? 'ltr' : null,
          onInput: (value) => {
            draftPublic[key] = value;
            if (key === 'businessName' || key === 'activity') {
              settings.public[key] = value;
              renderProfilePreview();
            }
          },
        }),
    });
    profileNode.appendChild(el('div', { class: 'grid-2' },
      fieldFor('businessName', 'settings.businessName'),
      fieldFor('activity', 'settings.activity')));
    profileNode.appendChild(el('div', { class: 'grid-2' },
      fieldFor('phone', 'settings.phone', { ltr: true }),
      fieldFor('whatsapp', 'settings.whatsapp', { ltr: true })));
    profileNode.appendChild(fieldFor('address', 'settings.address'));
    profileNode.appendChild(el('div', { class: 'grid-2' },
      fieldFor('commercialRegister', 'settings.commercialRegister', { ltr: true }),
      fieldFor('taxNumber', 'settings.taxNumber', { ltr: true })));
    profileNode.appendChild(el('div', { class: 'grid-2' },
      fieldFor('email', 'settings.email', { ltr: true }),
      fieldFor('footerNote', 'settings.footerNote')));
    profileNode.appendChild(fieldFor('invoiceTerms', 'settings.invoiceTerms', { multiline: true }));
    profileNode.appendChild(el('div', { class: 'grid-2' },
      fieldFor('signatureReceiver', 'settings.signatureReceiver'),
      fieldFor('signatureAccountant', 'settings.signatureAccountant')));
    // The one control that owns «إظهار الرصيد السابق والحالي على الفاتورة»: it is a property of
    // the printed sheet, so it sits with the company profile and writes the public row — the
    // same row the print reads (js/docs/documents.js). A second copy under «مدة الآجل» wrote the
    // private row, which nothing read, so the toggle did nothing.
    profileNode.appendChild(el('label', { class: 'checkbox' },
      el('input', {
        type: 'checkbox',
        checked: settings.public.showInvoiceBalances !== false,
        onChange: async (event) => {
          await store.saveSettings('public', { showInvoiceBalances: event.target.checked });
          settings = await store.settings();
          toast(t('common.saved'), { tone: 'success' });
        },
      }),
      el('span', { class: 'checkbox__label' }, t('settings.invoiceBalances'))));
    const logoInput = el('input', {
      type: 'file',
      accept: 'image/png,image/jpeg,image/webp',
      class: 'visually-hidden',
      onChange: async (event) => {
        const file = event.target.files && event.target.files[0];
        if (!file) return;
        try {
          const logo = await prepareLogo(file);
          await store.saveSettings('public', { logoDataUrl: logo.dataUrl });
          settings = await store.settings();
          renderProfilePreview();
          toast(t('logo.saved'), { tone: 'success' });
        } catch (error) {
          toast(t(error && error.message ? error.message : 'logo.read'), { tone: 'error' });
        }
      },
    });
    profileNode.appendChild(field({
      label: t('settings.logo'),
      control: frag(
        logoInput,
        button({
          label: t('settings.logo'),
          tone: 'ghost',
          onClick: () => logoInput.click(),
        })),
      hint: t('settings.logoHint'),
    }));
    profileNode.appendChild(profilePreview);
    profileNode.appendChild(button({
      label: t('common.save'),
      onClick: async () => {
        await store.saveSettings('public', { ...draftPublic });
        settings = await store.settings();
        renderProfilePreview();
        toast(t('common.saved'), { tone: 'success' });
      },
    }));
  };
  const draftPublic = {};
  renderProfilePreview();
  renderProfile();
  body.appendChild(card({ title: t('settings.companyProfile'), subtitle: t('settings.companyProfileHint'), children: profileNode }));

  // --- M3: credit terms, cheque timing, medicines expiry ------------------
  const m3Node = el('div', { class: 'stack' });
  const renderM3 = () => {
    clear(m3Node);
    m3Node.appendChild(el('div', { class: 'grid-2' },
      field({
        label: t('credit.defaultCustomer'),
        control: numberInput({
          value: settings.private.creditDaysCustomer,
          scale: 0,
          onChange: async (value) => {
            await store.saveSettings('private', { creditDaysCustomer: value || 35 });
            settings = await store.settings();
            toast(t('common.saved'), { tone: 'success' });
          },
        }),
      }),
      field({
        label: t('credit.defaultSupplier'),
        control: numberInput({
          value: settings.private.creditDaysSupplier,
          scale: 0,
          onChange: async (value) => {
            await store.saveSettings('private', { creditDaysSupplier: value || 30 });
            settings = await store.settings();
            toast(t('common.saved'), { tone: 'success' });
          },
        }),
      })));
    m3Node.appendChild(field({
      label: t('settings.chequeMode'),
      control: segmented({
        options: [
          { value: 'receipt', label: t('settings.chequeReceipt') },
          { value: 'clearing', label: t('settings.chequeClearing') },
        ],
        value: settings.private.chequeBalanceAt || 'receipt',
        onChange: async (value) => {
          await store.saveSettings('private', { chequeBalanceAt: value });
          settings = await store.settings();
          await ctx.store.refreshDerivedStores();
          toast(t('common.saved'), { tone: 'success' });
          renderM3();
        },
      }),
      hint: t('settings.chequeModeHint'),
    }));
    m3Node.appendChild(el('label', { class: 'checkbox' },
      el('input', {
        type: 'checkbox',
        checked: settings.private.medsExpiryRequired !== false,
        onChange: async (event) => {
          await store.saveSettings('private', { medsExpiryRequired: event.target.checked });
          settings = await store.settings();
          toast(t('common.saved'), { tone: 'success' });
        },
      }),
      el('span', { class: 'checkbox__label' }, t('settings.medsExpiry'))));
    const thresholdsInput = textInput({
      value: (settings.private.nearExpiryThresholds || []).join(', '),
      onInput: () => {},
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
        const values = String(input && input.value ? input.value : '')
          .split(/[,\s\u060C]+/)
          .map((value) => Number(toWesternDigits(value).trim()))
          .filter((value) => Number.isInteger(value) && value > 0 && value <= 3650);
        if (!values.length) return;
        await store.saveSettings('private', { nearExpiryThresholds: values.slice(0, 6) });
        settings = await store.settings();
        toast(t('common.saved'), { tone: 'success' });
        renderM3();
      },
    });
    m3Node.appendChild(el('div', { class: 'row-actions' }, saveThresholds));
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
            onClick: async () => {
              await store.setMeta('quickUnlock', { enabled: false, salt: '', hash: '', iterations: 0 });
              toast(t('settings.pinCleared'), { tone: 'success' });
              ctx.rerender();
            },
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
          ctx.rerender();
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

function openPinSheet(ctx, store) {
  const body = el('div', { class: 'stack' });
  let pin = '';
  let confirm = '';
  body.appendChild(el('p', { class: 'muted' }, t('settings.pinRules')));
  body.appendChild(field({
    label: t('settings.pin'),
    control: textInput({ type: 'password', onInput: (value) => { pin = value; } }),
  }));
  body.appendChild(field({
    label: t('settings.pinConfirm'),
    control: textInput({ type: 'password', onInput: (value) => { confirm = value; } }),
  }));
  openSheet({
    title: t('settings.setPin'),
    content: body,
    actions: [
      { label: t('common.cancel'), onClick: () => {} },
      {
        label: t('common.save'),
        primary: true,
        closeOnClick: false,
        onClick: async () => {
          if (pin.length < 4) {
            body.insertBefore(el('p', { class: 'inline-error' }, t('settings.pinTooShort')), body.firstChild);
            return;
          }
          if (pin !== confirm) {
            body.insertBefore(el('p', { class: 'inline-error' }, t('settings.pinMismatch')), body.firstChild);
            return;
          }
          const saltBytes = crypto.getRandomValues(new Uint8Array(16));
          const salt = [...saltBytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
          const iterations = 100000;
          const hash = await derivePinHash(pin, salt, iterations);
          await store.setMeta('quickUnlock', { enabled: true, salt, hash, iterations });
          toast(t('settings.pinSaved'), { tone: 'success' });
          closeTopSheet();
          ctx.rerender();
        },
      },
    ],
  });
}
