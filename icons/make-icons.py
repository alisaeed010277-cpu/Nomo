#!/usr/bin/env python3
"""Generates the app icons from assets/logo.png (the owner's own artwork).

Usage: python3 icons/make-icons.py
Needs python3 and Pillow. Resizes only: no redrawing, no recolouring.

- icon-512.png           the logo, full bleed
- icon-192.png           the logo, full bleed
- icon-maskable-512.png  the logo inside the maskable safe zone (80% of the canvas),
                         padded with the brand colour so launchers can crop the edges
- icon.svg               a small vector mark («ن» on the brand colour) used as the
                         favicon before the PNGs load
"""

import pathlib

from PIL import Image

ROOT = pathlib.Path(__file__).resolve().parent.parent
ICONS = ROOT / "icons"
LOGO = ROOT / "assets" / "logo.png"
BRAND = (8, 40, 32, 255)

SVG = """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" role="img" aria-label="نمو">
  <rect width="64" height="64" rx="14" fill="#082820"/>
  <text x="32" y="44" text-anchor="middle" font-family="Cairo, Tahoma, sans-serif"
        font-size="34" font-weight="700" fill="#ffffff">ن</text>
</svg>
"""


def main():
    if not LOGO.exists():
        raise SystemExit(f"missing {LOGO}")
    logo = Image.open(LOGO).convert("RGBA")
    logo.resize((512, 512), Image.LANCZOS).save(ICONS / "icon-512.png")
    logo.resize((192, 192), Image.LANCZOS).save(ICONS / "icon-192.png")

    canvas = Image.new("RGBA", (512, 512), BRAND)
    inner = round(512 * 0.8)
    canvas.paste(logo.resize((inner, inner), Image.LANCZOS), ((512 - inner) // 2, (512 - inner) // 2))
    canvas.save(ICONS / "icon-maskable-512.png")

    (ICONS / "icon.svg").write_text(SVG, encoding="utf-8")
    print("icons written from", LOGO)


if __name__ == "__main__":
    main()
