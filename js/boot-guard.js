// The boot watchdog, kept in a file of its own so the page needs no inline script and
// the Content-Security-Policy can stay at script-src 'self'.
// If the module graph never runs (a broken or half-updated cache), the static
// skeleton below would stay on screen forever with no explanation.
//
// Offline rules (3.3.24): this guard must never kill offline use.
// - A slow-but-alive boot (main.js sets __nomoBooting once its module graph has
//   loaded) is waited for, not reloaded under and not wiped off the screen.
// - No automatic reload while offline: it cannot fetch new files, and it can
//   throw away the cached screen the user is looking at.
// - The refresh button deletes this app's offline files, so it needs the
//   internet: it warns clearly before running and refuses while offline.
// - It unregisters ONLY this app's own service-worker scope. Other programs on
//   the same origin (e.g. sibling apps on one GitHub Pages site) keep theirs.
window.__nomoBooted = false;
var nomoBootWaitAttempts = 0;
function nomoBootOnline() {
  return !('onLine' in navigator) || navigator.onLine !== false;
}
function nomoBootGuardCheck() {
  if (window.__nomoBooted) return;
  // Demo seeding is alive work with its own on-screen indicator: wait for
  // it however long it takes, never reload under it.
  if (window.__nomoSeeding || (document.querySelector && document.querySelector('.demo-seeding'))) {
    nomoBootWaitAttempts = 0;
    window.setTimeout(nomoBootGuardCheck, 7000);
    return;
  }
  if (window.__nomoBooting && nomoBootWaitAttempts < 3) {
    nomoBootWaitAttempts += 1;
    window.setTimeout(nomoBootGuardCheck, 7000);
    return;
  }
  // one automatic retry first: by now a newly installed worker has usually
  // taken over, so the reload lands on the new release and heals by itself.
  // Online only — offline, a reload heals nothing and risks the cached screen.
  try {
    if (nomoBootOnline() && !window.sessionStorage.getItem('nomo-boot-retry')) {
      window.sessionStorage.setItem('nomo-boot-retry', '1');
      location.reload();
      return;
    }
  } catch (error) { /* private mode: fall through to the message */ }
  var view = document.getElementById('view');
  if (!view) return;
  view.textContent = '';
  var box = document.createElement('div');
  box.className = 'empty-state';
  var title = document.createElement('p');
  title.className = 'empty-state__title';
  title.textContent = 'تعذّر تشغيل التطبيق';
  var hint = document.createElement('p');
  hint.className = 'empty-state__hint';
  hint.textContent = 'اقفل الصفحة وافتحها تاني. ولو لسه واقف، حدّث ملفات التطبيق فقط من الزر تحت — بياناتك المحلية مش هتتمسح. تنبيه: زر التحديث محتاج إنترنت، لأنه بيمسح ملفات التطبيق المحفوظة على الجهاز وينزّلها من جديد؛ من غير إنترنت التطبيق مش هيفتح لحد ما النت يرجع.';
  var retry = document.createElement('button');
  retry.type = 'button';
  retry.className = 'button button--primary';
  retry.textContent = 'إعادة المحاولة';
  retry.addEventListener('click', function () { try { window.sessionStorage.removeItem('nomo-boot-retry'); } catch (e) {} location.reload(); });
  var refresh = document.createElement('button');
  refresh.type = 'button';
  refresh.className = 'button button--ghost';
  refresh.textContent = 'تحديث ملفات التطبيق فقط (بدون مسح البيانات)';
  var refreshArmed = false;
  refresh.addEventListener('click', async function () {
    if (!nomoBootOnline()) {
      hint.textContent = 'مفيش إنترنت دلوقتي، فمش هنحدّث ملفات التطبيق: التحديث بيمسح الملفات المحفوظة على الجهاز وينزّلها من جديد، ومن غير إنترنت التطبيق مش هيفتح لحد ما النت يرجع. وصّل إنترنت الأول وبعدين اضغط الزر.';
      return;
    }
    // Two-step warning instead of confirm(): confirm() may never appear inside
    // an installed iPhone PWA, which would silently block the recovery path.
    if (!refreshArmed) {
      refreshArmed = true;
      hint.textContent = 'تحذير: تحديث ملفات التطبيق محتاج إنترنت. هيتمسح نسخة التطبيق المحفوظة على الجهاز وتتنزّل من جديد، ولو النت قطع في النص التطبيق مش هيفتح لحد ما النت يرجع. بياناتك المحلية مش هتتمسح. لو النت شغال ومتأكد، اضغط زر التحديث مرة تانية.';
      refresh.textContent = 'أيوه، حدّث ملفات التطبيق — النت شغال عندي';
      return;
    }
    if (!nomoBootOnline()) {
      hint.textContent = 'مفيش إنترنت دلوقتي، فمش هنحدّث ملفات التطبيق. وصّل إنترنت الأول وبعدين اضغط الزر.';
      return;
    }
    refresh.disabled = true;
    try {
      if ('serviceWorker' in navigator) {
        var registrations = await navigator.serviceWorker.getRegistrations();
        // Only this app's own scope (its own directory). getRegistrations()
        // returns every program on the origin; unregistering them all killed
        // the offline mode of the other programs sharing this origin.
        var ownScope = new URL('./', window.location.href).href;
        var own = registrations.filter(function (r) { return r.scope === ownScope; });
        await Promise.all(own.map(function (r) { return r.unregister(); }));
      }
      if ('caches' in window) {
        var keys = await caches.keys();
        await Promise.all(keys.filter(function (k) { return k.indexOf('pt-cache-') === 0; }).map(function (k) { return caches.delete(k); }));
      }
    } catch (e) { /* reload anyway */ }
    try { window.sessionStorage.removeItem('nomo-boot-retry'); } catch (e) {}
    location.reload();
  });
  box.appendChild(title);
  box.appendChild(hint);
  box.appendChild(retry);
  box.appendChild(refresh);
  view.appendChild(box);
}
window.setTimeout(nomoBootGuardCheck, 7000);
