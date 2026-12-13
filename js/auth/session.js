// Local quick-unlock PIN (M1). Server login arrives in M2 (extension point).
// PIN stored as salted PBKDF2 hash in meta; never in plain text.
const enc = new TextEncoder();
function toHex(buf) {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
export async function hashPin(pin, saltHex) {
  const salt = saltHex
    ? Uint8Array.from(saltHex.match(/../g).map((h) => parseInt(h, 16)))
    : crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey('raw', enc.encode(pin), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations: 100000, hash: 'SHA-256' }, key, 256);
  return { hash: toHex(bits), salt: toHex(salt.buffer) };
}
export async function verifyPin(pin, stored) {
  if (!stored || !stored.hash) return false;
  const { hash } = await hashPin(pin, stored.salt);
  // constant-time-ish compare
  let diff = hash.length ^ stored.hash.length;
  for (let i = 0; i < Math.min(hash.length, stored.hash.length); i++) {
    diff |= hash.charCodeAt(i) ^ stored.hash.charCodeAt(i);
  }
  return diff === 0;
}
// M2 extension points (not implemented in M1):
// export async function serverLogin(username, pin) {}
// export function getToken() {}
