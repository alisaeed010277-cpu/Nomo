// Canvas side of the document renderer: fonts, page images, PDF bytes, printing, sharing.

import { PAGE, paintPages } from './renderer.js';
import { buildPdf } from './pdf.js';
import { toWesternDigits } from '../domain/money.js';

export const JPEG_QUALITY = 0.85;

/** Waits for the embedded Cairo font; a missing font fails loudly, never silently. */
export async function ensureDocumentFonts() {
  if (typeof document === 'undefined' || !document.fonts) return;
  const loads = [
    document.fonts.load('400 33px Cairo', 'نمو'),
    document.fonts.load('700 33px Cairo', 'نمو'),
  ];
  await Promise.all(loads);
  const regular = document.fonts.check('400 33px Cairo');
  const bold = document.fonts.check('700 33px Cairo');
  if (!regular || !bold) throw new Error('font-missing');
}

const imageCache = new Map();

function loadImageSource(source) {
  if (imageCache.has(source)) return imageCache.get(source);
  const promise = new Promise((resolve, reject) => {
    const image = new Image();
    image.crossOrigin = 'anonymous';
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error('image-load'));
    image.src = source;
  });
  imageCache.set(source, promise);
  // A transient failure must not poison the session: evict the rejected
  // promise so the next document retries the load.
  promise.catch(() => {
    if (imageCache.get(source) === promise) imageCache.delete(source);
  });
  return promise;
}

/** Replaces every string image source in the plan with a decoded HTMLImageElement. */
async function resolveImages(plan) {
  const sources = new Set();
  for (const sheet of plan.pages) {
    for (const op of sheet.ops) {
      if (op.type === 'image' && typeof op.source === 'string') sources.add(op.source);
    }
  }
  const resolved = new Map();
  for (const source of sources) {
    try {
      resolved.set(source, await loadImageSource(source));
    } catch {
      resolved.set(source, null);
    }
  }
  return {
    ...plan,
    pages: plan.pages.map((sheet) => ({
      ...sheet,
      ops: sheet.ops.map((op) => (op.type === 'image' && typeof op.source === 'string'
        ? { ...op, source: resolved.get(op.source) }
        : op)),
    })),
  };
}

function canvasFor(page) {
  const canvas = document.createElement('canvas');
  canvas.width = page.width;
  canvas.height = page.height;
  return canvas;
}

/** Paints every planned page and returns [{ jpeg: Uint8Array, dataUrl, width, height }]. */
export async function planToPageImages(rawPlan, { page = PAGE, quality = JPEG_QUALITY } = {}) {
  await ensureDocumentFonts();
  const plan = await resolveImages(rawPlan);
  const out = [];
  for (const sheet of plan.pages) {
    const canvas = canvasFor(page);
    const ctx = canvas.getContext('2d');
    paintPages(ctx, { pages: [sheet], division: plan.division, accent: plan.accent }, { page });
    const dataUrl = canvas.toDataURL('image/jpeg', quality);
    const binary = atob(dataUrl.split(',')[1]);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    out.push({ jpeg: bytes, dataUrl, width: page.width, height: page.height });
    canvas.width = 0;
    canvas.height = 0;
  }
  return out;
}

/** Page images -> PDF bytes. */
export function pagesToPdfBytes(images, options = {}) {
  return buildPdf(images.map((image) => ({ jpeg: image.jpeg, width: image.width, height: image.height })), options);
}

export function downloadBytes(bytes, fileName, mime = 'application/pdf') {
  const blob = new Blob([bytes], { type: mime });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 3000);
}

export function downloadDataUrl(dataUrl, fileName) {
  const link = document.createElement('a');
  link.href = dataUrl;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  link.remove();
}

/**
 * Shares the PDF through the system sheet. Returns 'shared' | 'downloaded' | 'cancelled'.
 * A browser that refuses the file type falls back to a plain download.
 */
export async function sharePdf(bytes, fileName, { title, text } = {}) {
  const blob = new Blob([bytes], { type: 'application/pdf' });
  const file = typeof File === 'function' ? new File([blob], fileName, { type: 'application/pdf' }) : null;
  if (file && navigator.canShare && navigator.canShare({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title: title || fileName, text: text || '' });
      return 'shared';
    } catch (error) {
      if (error && error.name === 'AbortError') return 'cancelled';
    }
  }
  downloadBytes(bytes, fileName);
  return 'downloaded';
}

/** Opens the A4 print view built from the page images and calls print(). */
export function printPageImages(images, { title } = {}) {
  let host = document.getElementById('print-area');
  if (!host) {
    host = document.createElement('div');
    host.id = 'print-area';
    document.body.appendChild(host);
  }
  host.replaceChildren();
  const wrapper = document.createElement('div');
  wrapper.className = 'print-document';
  for (const image of images) {
    const img = document.createElement('img');
    img.className = 'print-document__page';
    img.src = image.dataUrl;
    img.alt = title || '';
    wrapper.appendChild(img);
  }
  host.appendChild(wrapper);
  document.body.classList.add('printing');
  // iOS Safari may never fire afterprint, freezing the app on the print
  // sheet: also listen to the print media query flipping back, and arm a
  // fallback timer. done() is idempotent and disarms everything.
  const printQuery = typeof window.matchMedia === 'function' ? window.matchMedia('print') : null;
  let fallback = null;
  const done = () => {
    document.body.classList.remove('printing');
    window.removeEventListener('afterprint', done);
    if (printQuery) {
      if (printQuery.removeEventListener) printQuery.removeEventListener('change', onPrintChange);
      else if (printQuery.removeListener) printQuery.removeListener(onPrintChange);
    }
    if (fallback !== null) clearTimeout(fallback);
  };
  const onPrintChange = (event) => { if (!event.matches) done(); };
  window.addEventListener('afterprint', done);
  if (printQuery) {
    if (printQuery.addEventListener) printQuery.addEventListener('change', onPrintChange);
    else if (printQuery.addListener) printQuery.addListener(onPrintChange);
  }
  fallback = setTimeout(done, 30000);
  setTimeout(() => window.print(), 120);
}

/** Egyptian numbers to international form for wa.me: 01012345678 -> 201012345678. */
export function waNumber(raw) {
  // Arabic-Indic (٠١٠٠…) and Persian (۰۱۰۰…) digits first: \d matches
  // neither, so a number typed that way used to vanish entirely.
  let digits = toWesternDigits(String(raw || '')).replace(/[^\d+]/g, '').replace(/^\+/, '');
  if (!digits) return '';
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (digits.startsWith('20')) return digits;
  if (digits.startsWith('0')) return `20${digits.slice(1)}`;
  if (digits.length === 10) return `20${digits}`;
  return digits;
}

export function openWhatsApp(phone, message) {
  const number = waNumber(phone);
  const text = encodeURIComponent(message || '');
  const url = number ? `https://wa.me/${number}?text=${text}` : `https://wa.me/?text=${text}`;
  window.open(url, '_blank', 'noopener');
  return url;
}
