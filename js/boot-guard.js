// The boot watchdog, kept in a file of its own so the page needs no inline script and
// the Content-Security-Policy can stay at script-src 'self'.
// If the module graph never runs (a broken or half-updated cache), the static
  // skeleton below would stay on screen forever with no explanation.
  window.__nomoBooted = false;
  window.setTimeout(function () {
    if (window.__nomoBooted) return;
    // one automatic retry first: by now a newly installed worker has usually
    // taken over, so the reload lands on the new release and heals by itself
    try {
      if (!window.sessionStorage.getItem('nomo-boot-retry')) {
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
    hint.textContent = 'اقفل الصفحة وافتحها تاني. ولو لسه واقف، اعمل نسخة احتياطية من مركز النسخ الاحتياطي قبل أي حاجة تانية.';
    var retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'button button--primary';
    retry.textContent = 'إعادة المحاولة';
    retry.addEventListener('click', function () { location.reload(); });
    box.appendChild(title);
    box.appendChild(hint);
    box.appendChild(retry);
    view.appendChild(box);
  }, 7000);
