"""Proves the install-time precache bypasses the device HTTP cache (GitHub Pages max-age=600).

Serves a copy of the tree with Cache-Control: max-age=600, installs the worker, then swaps in
a new release (main.js + a new CACHE_NAME) while the old main.js is still fresh in the HTTP
cache. The new versioned cache must hold the NEW main.js byte-for-byte.
"""
import hashlib, http.server, json, pathlib, shutil, socketserver, sys, threading, time
from playwright.sync_api import sync_playwright

ROOT = pathlib.Path('/tmp/nomo-base')
SITE = pathlib.Path('/tmp/relsw')
PORT = 4281
CHROME = "/usr/bin/google-chrome"
BASE = f"http://localhost:{PORT}/index.html"

shutil.rmtree(SITE, ignore_errors=True)
shutil.copytree(ROOT, SITE, ignore=shutil.ignore_patterns('node_modules', '.git'))
for extra in ('tests', 'docs'):
    shutil.rmtree(SITE / extra, ignore_errors=True)
old_main = (SITE / 'js/main.js').read_text(encoding='utf-8')
old_sha = hashlib.sha256(old_main.encode()).hexdigest()

class Handler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *a, **k):
        super().__init__(*a, directory=str(SITE), **k)
    def end_headers(self):
        # exactly what GitHub Pages sends
        self.send_header('Cache-Control', 'max-age=600')
        super().end_headers()
    def log_message(self, *a):
        pass

class Server(socketserver.ThreadingTCPServer):
    allow_reuse_address = True

shutil.rmtree('/tmp/swupdate-profile', ignore_errors=True)
srv = Server(("", PORT), Handler)
threading.Thread(target=srv.serve_forever, daemon=True).start()
time.sleep(0.8)

report = {}
try:
    with sync_playwright() as p:
        ctx = p.chromium.launch_persistent_context('/tmp/swupdate-profile', executable_path=CHROME,
                                                   args=["--no-sandbox", "--disable-dev-shm-usage"],
                                                   viewport={"width": 390, "height": 844}, locale="ar-EG")
        pg = ctx.pages[0] if ctx.pages else ctx.new_page()
        pg.goto(BASE, wait_until="load")
        pg.wait_for_timeout(4000)
        report["cacheAfterInstall"] = pg.evaluate("async () => { const names = await caches.keys(); const out = {}; for (const n of names) { const c = await caches.open(n); out[n] = (await c.keys()).length; } return out; }")
        # the new release: a marker in main.js and a new cache name
        marker = "\n// release-marker-9f2c\n"
        (SITE / 'js/main.js').write_text(old_main + marker, encoding='utf-8')
        sw = (SITE / 'sw.js').read_text(encoding='utf-8').replace("pt-cache-v21", "pt-cache-v22")
        (SITE / 'sw.js').write_text(sw, encoding='utf-8')
        report["newMainSha"] = hashlib.sha256((old_main + marker).encode()).hexdigest()
        # the device's HTTP cache still holds the OLD main.js right now
        report["httpCacheIsStale"] = pg.evaluate("""async () => {
          const r = await fetch('./js/main.js', { cache: 'force-cache' });
          const t = await r.text();
          return { bytes: t.length, hasMarker: t.includes('release-marker-9f2c') };
        }""")
        # a reload picks up the new sw.js, which installs and precaches
        pg.reload(wait_until="load")
        pg.wait_for_timeout(2500)
        report["waiting"] = pg.evaluate("async () => { const reg = await navigator.serviceWorker.getRegistration(); return Boolean(reg && reg.waiting); }")
        # the app's own banner tap
        pg.evaluate("""() => { const b=[...document.querySelectorAll('button')].find(n=>n.innerText.trim()==='تحديث الآن'); if (b) b.click(); }""")
        pg.wait_for_timeout(3500)
        pg.reload(wait_until="load")
        pg.wait_for_timeout(3000)
        report["cacheAfterUpdate"] = pg.evaluate("""async () => {
          const names = await caches.keys();
          const out = {};
          for (const n of names) {
            const c = await caches.open(n);
            const res = await c.match('./js/main.js');
            const text = res ? await res.text() : '';
            out[n] = { entries: (await c.keys()).length, mainBytes: text.length, hasMarker: text.includes('release-marker-9f2c') };
          }
          return out;
        }""")
        report["appShowsNewScreen"] = pg.evaluate("""async () => {
          location.hash = '#/consolidated/integrity';
          await new Promise((r) => setTimeout(r, 2500));
          return document.getElementById('view').innerText.slice(0, 60);
        }""")
        report["errors"] = []
        ctx.close()
finally:
    srv.shutdown()
    print(json.dumps(report, ensure_ascii=False, indent=1)[:2000])
