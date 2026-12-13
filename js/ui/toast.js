// Toasts and persistent banners. Toasts replace alert(); confirms live in sheet.js.

let container = null;

function ensureContainer() {
  if (typeof document === 'undefined') return null;
  if (container && document.body.contains(container)) return container;
  container = document.createElement('div');
  container.className = 'toast-stack';
  container.setAttribute('role', 'status');
  container.setAttribute('aria-live', 'polite');
  document.body.appendChild(container);
  return container;
}

export function toast(message, options = {}) {
  const host = ensureContainer();
  if (!host) return null;
  // The same sentence, already on screen, is not said twice: the route guard and the
  // sheet guard can both fire for one navigation.
  const duplicate = [...host.children].find((child) => child.textContent === message && !child.classList.contains('toast--out'));
  if (duplicate) return duplicate;
  const node = document.createElement('div');
  node.className = `toast toast--${options.tone || 'info'}`;
  node.textContent = message;
  host.appendChild(node);
  const duration = options.duration === undefined ? 3200 : options.duration;
  const remove = () => {
    node.classList.add('toast--out');
    setTimeout(() => node.remove(), 200);
  };
  const timer = setTimeout(remove, duration);
  node.addEventListener('click', () => {
    clearTimeout(timer);
    remove();
  });
  return node;
}

const bannerHost = new Map();

export function showBanner(id, message, options = {}) {
  if (typeof document === 'undefined') return;
  hideBanner(id);
  const host = document.getElementById('banners');
  if (!host) return;
  const node = document.createElement('div');
  node.className = `banner banner--${options.tone || 'warning'}`;
  node.dataset.bannerId = id;
  const text = document.createElement('span');
  text.className = 'banner__text';
  text.textContent = message;
  node.appendChild(text);
  if (options.actionLabel && typeof options.onAction === 'function') {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'banner__action';
    button.textContent = options.actionLabel;
    button.addEventListener('click', options.onAction);
    node.appendChild(button);
  }
  if (options.dismissible) {
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'banner__close';
    close.setAttribute('aria-label', 'close');
    close.textContent = '×';
    close.addEventListener('click', () => hideBanner(id));
    node.appendChild(close);
  }
  host.appendChild(node);
  bannerHost.set(id, node);
}

export function hideBanner(id) {
  const node = bannerHost.get(id);
  if (node) {
    node.remove();
    bannerHost.delete(id);
  }
}

export function clearBanners() {
  for (const id of [...bannerHost.keys()]) hideBanner(id);
}
