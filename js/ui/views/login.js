// M1: local quick-unlock screen only. Server login arrives in M2 (extension point).
import { ar } from '../../i18n/ar.js';
import { esc } from '../format.js';
import { verifyPin } from '../../auth/session.js';

export function renderLock(root, storedPin, onUnlock) {
  root.innerHTML = `
    <div class="lock-screen"><div class="card lock-card">
      <div style="font-size:2.6rem">🔒</div>
      <h1>${esc(ar.appName)}</h1>
      <div class="field"><label>${esc(ar.enterPin)}</label>
        <input id="lock-pin" class="pin-input" inputmode="numeric" type="password" autocomplete="current-password"></div>
      <div class="field error" id="lock-error"></div>
      <button class="btn" id="lock-btn" style="width:100%">${esc(ar.unlock)}</button>
    </div></div>`;
  const input = root.querySelector('#lock-pin');
  const tryUnlock = async () => {
    if (await verifyPin(input.value.trim(), storedPin)) onUnlock();
    else root.querySelector('#lock-error').textContent = ar.wrongPin;
  };
  root.querySelector('#lock-btn').addEventListener('click', tryUnlock);
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') tryUnlock(); });
  input.focus();
}
