// The one preview sheet every document uses: page images, then download / share /
// print / WhatsApp. What is previewed is exactly what is sent.

import { t } from '../i18n/ar.js';
import { el, button } from '../ui/components.js';
import { openSheet } from '../ui/sheet.js';
import { toast } from '../ui/toast.js';
import { planToPageImages, pagesToPdfBytes, downloadBytes, sharePdf, printPageImages, openWhatsApp } from './canvas.js';

const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

/**
 * Renders a plan, opens the preview and wires the actions.
 * options: { plan, fileName, title, pdfOptions, partyPhone, shareText }
 */
export async function openDocumentPreview(options) {
  const { plan, fileName, title, pdfOptions = {}, partyPhone, shareText, xlsx, xlsxName } = options;
  const sheet = openSheet({
    title: title || t('documents.preview'),
    content: el('p', { class: 'muted' }, t('common.loading')),
    size: 'full',
  });
  let images;
  try {
    images = await planToPageImages(plan);
  } catch (error) {
    sheet.body.replaceChildren(el('p', { class: 'inline-error' }, t(error && error.message === 'font-missing' ? 'documents.fontMissing' : 'documents.renderFailed')));
    return null;
  }
  const bytes = pagesToPdfBytes(images, { title: title || fileName, createdAt: new Date().toISOString(), ...pdfOptions });

  const pages = el('div', { class: 'doc-preview' });
  for (const image of images) {
    pages.appendChild(el('img', { class: 'doc-preview__page', src: image.dataUrl, alt: title || '' }));
  }
  const actions = el('div', { class: 'row-actions doc-preview__actions' },
    button({
      label: t('documents.downloadPdf'),
      onClick: () => {
        downloadBytes(bytes, fileName);
        toast(t('documents.downloaded'), { tone: 'success' });
      },
    }),
    button({
      label: t('common.share'),
      tone: 'ghost',
      onClick: async () => {
        const result = await sharePdf(bytes, fileName, { title: title || fileName, text: shareText || '' });
        if (result === 'downloaded') toast(t('documents.shareFallback'), { tone: 'warning' });
      },
    }),
    xlsx
      ? button({
        label: t('documents.downloadExcel'),
        tone: 'ghost',
        onClick: () => {
          downloadBytes(xlsx(), xlsxName || String(fileName || 'report.pdf').replace(/\.pdf$/i, '.xlsx'), XLSX_MIME);
          toast(t('documents.downloaded'), { tone: 'success' });
        },
      })
      : null,
    button({
      label: t('common.print'),
      tone: 'ghost',
      onClick: () => printPageImages(images, { title: title || fileName }),
    }),
    partyPhone
      ? button({
        label: t('documents.whatsapp'),
        tone: 'ghost',
        onClick: () => {
          downloadBytes(bytes, fileName);
          openWhatsApp(partyPhone, shareText || title || '');
          toast(t('documents.whatsappHint'), { tone: 'info', duration: 5000 });
        },
      })
      : null);

  sheet.body.replaceChildren(pages, actions);
  return { images, bytes };
}
