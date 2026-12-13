export function toast(message, opts = {}) {
  let host = document.getElementById('toasts');
  if (!host) {
    host = document.createElement('div');
    host.id = 'toasts';
    document.body.appendChild(host);
  }
  const el = document.createElement('div');
  el.className = 'toast' + (opts.error ? ' error' : '');
  el.textContent = message;
  if (opts.actionLabel && opts.onAction) {
    const btn = document.createElement('button');
    btn.textContent = opts.actionLabel;
    btn.onclick = () => { opts.onAction(); el.remove(); };
    el.appendChild(document.createTextNode(' '));
    el.appendChild(btn);
  }
  host.appendChild(el);
  setTimeout(() => el.remove(), opts.duration || 4200);
  return el;
}
