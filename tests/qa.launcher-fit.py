#!/usr/bin/env python3
"""Measures the launcher: does the whole screen (hero, four tiles with their
captions, and the hint) fit the viewport without scrolling or clipping, is the
hint fully visible, and is any tile artwork cropped?

The app shell is height-locked on the launcher, so document.scrollHeight alone
proves nothing. This measures the real boxes: every launcher child must end
above the viewport bottom, the launcher must not overflow its own box, and the
hint must have clear space under it.

Usage: python3 tests/qa.launcher-fit.py
"""

import json
import pathlib
import subprocess
import sys
import time

from playwright.sync_api import sync_playwright

ROOT = pathlib.Path(__file__).resolve().parent.parent
PORT = 8781
CHROME = "/usr/bin/google-chrome"

VIEWPORTS = [(360, 640), (390, 844), (768, 1024), (1440, 900)]
EXTRA_VIEWPORTS = [(320, 568), (412, 732), (430, 932)]

SEED = """
async () => {
  const demo = await import('./js/demo.js');
  const dbmod = await import('./js/db.js');
  const storemod = await import('./js/store.js');
  const raw = await dbmod.openDatabase({ name: 'ptDemo' });
  const access = dbmod.createDbAccess(raw);
  const store = storemod.createAppStore({ db: access, deviceId: 'fit', userId: 'fit' });
  await store.ensureMeta();
  if (await store.isEmpty()) await demo.generateDemoData(store);
  return true;
}
"""

MEASURE = """
() => {
  const vh = window.innerHeight;
  const vw = window.innerWidth;
  const rect = (e) => { const b = e.getBoundingClientRect(); return { top: b.top, bottom: b.bottom, height: b.height, width: b.width }; };
  const launcher = document.querySelector('.launcher');
  const view = document.querySelector('.view');
  const hint = document.querySelector('.launcher__hint');

  // every direct child of the launcher, plus every tile, must be inside the viewport
  const kids = [...launcher.children].map((e) => ({ cls: e.className, ...rect(e) }));
  const hintRect = rect(hint);

  const lineCount = (e) => {
    if (!e || getComputedStyle(e).display === 'none') return 0;
    const cs = getComputedStyle(e);
    const lh = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.2;
    return Math.round(e.getBoundingClientRect().height / lh);
  };

  const tiles = [...document.querySelectorAll('.tile')].map((t) => {
    const img = t.querySelector('.tile__img');
    const box = t.querySelector('.tile__art').getBoundingClientRect();
    const fit = getComputedStyle(img).objectFit;
    const natural = img.naturalWidth && img.naturalHeight ? img.naturalWidth / img.naturalHeight : 1;
    const boxRatio = box.width / box.height;
    const sub = t.querySelector('.tile__subtitle');
    const b = t.getBoundingClientRect();
    return {
      division: t.dataset.division,
      objectFit: fit,
      natural: Number(natural.toFixed(3)),
      boxRatio: Number(boxRatio.toFixed(3)),
      cropped: fit === 'cover' && Math.abs(natural - boxRatio) > 0.01,
      letterboxed: fit === 'contain' && Math.abs(natural - boxRatio) > 0.01,
      artSize: [Math.round(box.width), Math.round(box.height)],
      tileSize: [Math.round(b.width), Math.round(b.height)],
      subtitleLines: lineCount(sub),
      subtitleText: sub ? sub.innerText.trim() : '',
      subtitleClippedX: sub ? sub.scrollWidth > sub.clientWidth + 1 : false,
      tileBottom: Math.round(b.bottom),
      insideViewport: b.bottom <= vh + 0.5,
    };
  });

  const clippedKids = kids.filter((k) => k.bottom > vh + 0.5 || k.top < -0.5).map((k) => k.cls);
  const appRect = document.getElementById('app').getBoundingClientRect();
  const launcherRect = launcher.getBoundingClientRect();
  // the app shell clips on the launcher: content must end inside it, not past it
  const contentOverflow = Math.round((hintRect.bottom - launcherRect.bottom) * 100) / 100;
  const appGap = Math.round((appRect.bottom - hintRect.bottom) * 100) / 100;

  return {
    viewport: [vw, vh],
    docScrollHeight: document.documentElement.scrollHeight,
    contentOverflow,
    appGap,
    clippedKids,
    fits: clippedKids.length === 0 && contentOverflow <= 0.5,
    hintVisible: hintRect.bottom <= vh + 0.5 && hintRect.top >= 0,
    hintGap: Math.round(vh - hintRect.bottom),
    subtitlesShown: tiles.every((t) => t.subtitleLines > 0),
    pillText: (document.getElementById('status-pill') || {}).textContent || '',
    allocationBanner: [...document.querySelectorAll('.banner')].some((b) => b.textContent.includes('توزيع المصاريف')),
    bannerCount: document.querySelectorAll('.banner').length,
    noCrop: tiles.every((t) => !t.cropped),
    tiles,
  };
}
"""


def main():
    server = subprocess.Popen(
        [sys.executable, "-m", "http.server", str(PORT), "--directory", str(ROOT)],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    time.sleep(1.2)
    rows = []
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(executable_path=CHROME, args=["--no-sandbox"])
            page = browser.new_context(viewport={"width": 390, "height": 844}, locale="ar-EG").new_page()
            page.goto(f"http://localhost:{PORT}/index.html", wait_until="load")
            page.wait_for_timeout(700)
            page.evaluate("localStorage.setItem('pt-mode','demo'); localStorage.setItem('pt-theme','light')")
            page.evaluate(SEED)
            page.reload(wait_until="load")
            page.wait_for_timeout(1800)
            for width, height in VIEWPORTS + EXTRA_VIEWPORTS:
                page.set_viewport_size({"width": width, "height": height})
                for theme in ("light", "dark"):
                    page.evaluate(f"localStorage.setItem('pt-theme','{theme}')")
                    page.reload(wait_until="load")
                    page.wait_for_timeout(900)
                    page.goto(f"http://localhost:{PORT}/index.html#/", wait_until="load")
                    page.wait_for_timeout(1400)
                    result = page.evaluate(MEASURE)
                    result["theme"] = theme
                    result["required"] = (width, height) in VIEWPORTS
                    result["allocationConfigured"] = page.evaluate("""
                      async () => {
                        const dbmod = await import('./js/db.js');
                        const storemod = await import('./js/store.js');
                        const raw = await dbmod.openDatabase({ name: 'ptDemo' });
                        const store = storemod.createAppStore({ db: dbmod.createDbAccess(raw), deviceId: 'fit', userId: 'fit' });
                        const policies = await store.list('allocationPolicies');
                        return policies.some((p) => p.method && p.method !== 'none');
                      }
                    """)
                    rows.append(result)
            browser.close()
    finally:
        server.terminate()

    print(json.dumps(rows, ensure_ascii=False, indent=1))

    print("\n===== SUMMARY =====", file=sys.stderr)
    bad = 0
    for r in rows:
        w, h = r["viewport"]
        flag = "ok  " if (r["fits"] and r["hintVisible"] and r["noCrop"] and r["subtitlesShown"]
                          and not r["allocationBanner"] and r["pillText"] == 'محلي') else "FAIL"
        if flag == "FAIL":
            bad += 1
        lines = " ".join(f"{t['division']}:{t['subtitleLines']}L/{t['artSize'][0]}px" for t in r["tiles"])
        print(
            f"{flag} {w}x{h} {r['theme']:<5} fits={r['fits']} hint={r['hintVisible']} gap={r['hintGap']}px "
            f"crop={'no' if r['noCrop'] else 'YES'} subtitles={'yes' if r['subtitlesShown'] else 'NO'} "
            f"pill={r['pillText']} allocBanner={'YES' if r['allocationBanner'] else 'no'} "
            f"clipped={r['clippedKids']} | {lines}",
            file=sys.stderr,
        )
    print(f"failures: {bad}", file=sys.stderr)
    sys.exit(1 if bad else 0)


if __name__ == "__main__":
    main()
