// Company logo: never store the original. Accept PNG/JPEG/WebP only (never SVG), cap the
// input at 3 MB, downscale to at most 512 px on the long side, re-encode (PNG when the
// image has transparency, otherwise JPEG), and keep the stored data URL under the sync
// server's text-field ceiling so a first link can never fail on the logo: the server
// accepts at most 40,000 characters for logoDataUrl, so we store at most 38,000.

export const LOGO_MAX_BYTES = 3 * 1024 * 1024;
export const LOGO_MAX_SIDE = 512;
export const LOGO_SYNC_MAX_CHARS = 38000;
export const LOGO_TARGET_BYTES = LOGO_SYNC_MAX_CHARS;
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

/** Pure: does this stored logo fit under the sync ceiling as-is? */
export function logoFitsSync(dataUrl) {
  return typeof dataUrl === 'string' && dataUrl.length <= LOGO_SYNC_MAX_CHARS;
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

/**
 * Encodes a loaded image under the sync ceiling, shrinking the long side (and
 * JPEG quality) until it fits. PNG sources keep transparency while a PNG can
 * fit; only as a last resort do they flatten onto white as JPEG. A detailed
 * photo-like logo therefore always lands storable instead of being refused.
 */
function encodeLogo(image, wantsPng) {
  const sourceWidth = image.naturalWidth || image.width;
  const sourceHeight = image.naturalHeight || image.height;
  const sides = [512, 448, 384, 320, 256, 224, 192, 160, 128, 96, 80, 64];
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  const draw = (maxSide, flatten) => {
    const size = fitWithin(sourceWidth, sourceHeight, maxSide);
    canvas.width = size.width;
    canvas.height = size.height;
    if (flatten) {
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, size.width, size.height);
    }
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(image, 0, 0, size.width, size.height);
    return size;
  };
  try {
    if (wantsPng) {
      for (const side of sides) {
        const size = draw(side, false);
        const dataUrl = canvas.toDataURL('image/png');
        if (logoFitsSync(dataUrl)) return { dataUrl, width: size.width, height: size.height, mime: 'image/png' };
      }
    }
    for (const side of sides) {
      const size = draw(side, wantsPng);
      for (const quality of [0.92, 0.85, 0.78, 0.7, 0.62, 0.54, 0.46, 0.38]) {
        const dataUrl = canvas.toDataURL('image/jpeg', quality);
        if (logoFitsSync(dataUrl)) return { dataUrl, width: size.width, height: size.height, mime: 'image/jpeg' };
      }
    }
    throw new Error('logo.tooLarge');
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

/** Reads a picked file and returns { dataUrl, width, height, mime } ready to store. */
export async function prepareLogo(file) {
  const check = validateLogoFile(file);
  if (!check.ok) throw new Error(check.reason);
  const source = await readAsDataUrl(file);
  const image = await loadImage(source);
  return encodeLogo(image, file.type === 'image/png');
}

/**
 * A logo stored by an older build may exceed the sync ceiling. Re-encode it in
 * place before the first push so linking never fails on it and the logo itself
 * is never silently dropped. Already-fitting logos return untouched.
 */
export async function shrinkLogoDataUrl(dataUrl) {
  if (!dataUrl || logoFitsSync(dataUrl)) return dataUrl || '';
  const image = await loadImage(dataUrl);
  return encodeLogo(image, String(dataUrl).startsWith('data:image/png')).dataUrl;
}
