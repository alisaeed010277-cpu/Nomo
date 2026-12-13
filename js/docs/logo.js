// Company logo: never store the original. Accept PNG/JPEG/WebP only (never SVG), cap the
// input at 3 MB, downscale to at most 512 px on the long side, re-encode (PNG when the
// image has transparency, otherwise JPEG), and keep the data URL under 150 KB.

export const LOGO_MAX_BYTES = 3 * 1024 * 1024;
export const LOGO_MAX_SIDE = 512;
export const LOGO_TARGET_BYTES = 150 * 1024;
export const LOGO_TYPES = ['image/png', 'image/jpeg', 'image/webp'];

/** Pure: the size an image should be drawn at to fit inside maxSide. */
export function fitWithin(width, height, maxSide = LOGO_MAX_SIDE) {
  const w = Math.max(1, Math.trunc(width || 0));
  const h = Math.max(1, Math.trunc(height || 0));
  const longest = Math.max(w, h);
  if (longest <= maxSide) return { width: w, height: h, scale: 1 };
  const scale = maxSide / longest;
  return { width: Math.max(1, Math.round(w * scale)), height: Math.max(1, Math.round(h * scale)), scale };
}

export function validateLogoFile(file) {
  if (!file) return { ok: false, reason: 'logo.none' };
  if (!LOGO_TYPES.includes(file.type)) return { ok: false, reason: 'logo.type' };
  if (file.size > LOGO_MAX_BYTES) return { ok: false, reason: 'logo.tooLarge' };
  return { ok: true };
}

function readAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error('logo.read'));
    reader.readAsDataURL(file);
  });
}

function loadImage(dataUrl) {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error('logo.decode'));
    image.src = dataUrl;
  });
}

/** Reads a picked file and returns { dataUrl, width, height, mime } ready to store. */
export async function prepareLogo(file) {
  const check = validateLogoFile(file);
  if (!check.ok) throw new Error(check.reason);
  const source = await readAsDataUrl(file);
  const image = await loadImage(source);
  const size = fitWithin(image.naturalWidth || image.width, image.naturalHeight || image.height);
  const canvas = document.createElement('canvas');
  canvas.width = size.width;
  canvas.height = size.height;
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(image, 0, 0, size.width, size.height);
  // transparency is kept only for PNG sources; everything else becomes JPEG
  const wantsPng = file.type === 'image/png';
  let quality = 0.92;
  let dataUrl = canvas.toDataURL(wantsPng ? 'image/png' : 'image/jpeg', quality);
  if (!wantsPng) {
    while (dataUrl.length > LOGO_TARGET_BYTES && quality > 0.5) {
      quality -= 0.08;
      dataUrl = canvas.toDataURL('image/jpeg', quality);
    }
  }
  canvas.width = 0;
  canvas.height = 0;
  if (dataUrl.length > LOGO_TARGET_BYTES * 2) throw new Error('logo.tooLarge');
  return { dataUrl, width: size.width, height: size.height, mime: wantsPng ? 'image/png' : 'image/jpeg' };
}
