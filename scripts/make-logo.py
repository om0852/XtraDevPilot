#!/usr/bin/env python3
"""Generate the XtraDevPilot logo (master SVG + every PNG/ICO size) from one geometry.

Mark: the Xtra family chevron (half of the X) in violet + a cyan "P" (Pilot), flat,
two-tone folded like XtraSecurity's mark. Canvas 128 x 128 units.

    python scripts/make-logo.py        (needs Pillow)
"""
import math
import os
from PIL import Image, ImageDraw

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))

VIOLET_LIGHT = '#8b6cff'   # upper arm of the chevron
VIOLET_DARK = '#6247d9'    # lower arm (the "fold")
CYAN_LIGHT = '#22d3ee'     # P bowl
CYAN_DARK = '#0ea5c6'      # P stem (drawn over the bowl, reads as a fold)
TILE = '#141218'           # dark tile for app icons that cannot be transparent

# --- geometry (128-unit canvas) ------------------------------------------------
CHEVRON_UP = [(8, 16), (40, 16), (68, 64), (36, 64)]
CHEVRON_DOWN = [(36, 64), (68, 64), (40, 112), (8, 112)]
STEM = [(74, 16), (94, 16), (94, 112), (74, 112)]
BOWL_CENTER = (96, 42)
BOWL_R_OUT, BOWL_R_IN = 26, 9          # 17-unit bowl, a larger counter that stays open at 16 px


def arc(cx, cy, r, a0, a1, steps=48):
    return [(cx + r * math.cos(math.radians(a0 + (a1 - a0) * i / steps)),
             cy + r * math.sin(math.radians(a0 + (a1 - a0) * i / steps))) for i in range(steps + 1)]


def bowl_outer():
    cx, cy = BOWL_CENTER
    return [(84, cy - BOWL_R_OUT)] + arc(cx, cy, BOWL_R_OUT, -90, 90) + [(84, cy + BOWL_R_OUT)]


def bowl_inner():
    cx, cy = BOWL_CENTER
    return [(84, cy - BOWL_R_IN)] + arc(cx, cy, BOWL_R_IN, -90, 90) + [(84, cy + BOWL_R_IN)]


# --- SVG ---------------------------------------------------------------------
def pts(p):
    return ' '.join(f'{x:g},{y:g}' for x, y in p)


def svg(tile=False):
    cx, cy = BOWL_CENTER
    ro, ri = BOWL_R_OUT, BOWL_R_IN
    bowl = (f'M84 {cy - ro} H{cx} A{ro} {ro} 0 0 1 {cx} {cy + ro} H84 Z '
            f'M84 {cy - ri} H{cx} A{ri} {ri} 0 0 1 {cx} {cy + ri} H84 Z')
    bg = f'<rect width="128" height="128" rx="28" fill="{TILE}"/>\n  ' if tile else ''
    inner = (f'<g transform="translate(12.8 12.8) scale(0.8)">' if tile else '<g>')
    return f'''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128" width="128" height="128" role="img" aria-label="XtraDevPilot">
  <title>XtraDevPilot</title>
  {bg}{inner}
    <polygon points="{pts(CHEVRON_UP)}" fill="{VIOLET_LIGHT}"/>
    <polygon points="{pts(CHEVRON_DOWN)}" fill="{VIOLET_DARK}"/>
    <path d="{bowl}" fill="{CYAN_LIGHT}" fill-rule="evenodd"/>
    <polygon points="{pts(STEM)}" fill="{CYAN_DARK}"/>
  </g>
</svg>
'''


# --- raster ------------------------------------------------------------------
def render(size, tile=False, pad=0.0):
    """Draw at 8x and downsample for clean anti-aliased edges at every size."""
    ss = 8
    big = size * ss
    img = Image.new('RGBA', (big, big), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    if tile:
        d.rounded_rectangle([0, 0, big - 1, big - 1], radius=int(big * 28 / 128), fill=TILE)
    inset = pad if not tile else 0.1
    k = big * (1 - 2 * inset) / 128
    off = big * inset
    tf = lambda p: [(off + x * k, off + y * k) for x, y in p]
    d.polygon(tf(CHEVRON_UP), fill=VIOLET_LIGHT)
    d.polygon(tf(CHEVRON_DOWN), fill=VIOLET_DARK)
    # bowl with its counter cut out
    mask = Image.new('L', (big, big), 0)
    md = ImageDraw.Draw(mask)
    md.polygon(tf(bowl_outer()), fill=255)
    md.polygon(tf(bowl_inner()), fill=0)
    img.paste(Image.new('RGBA', (big, big), CYAN_LIGHT), (0, 0), mask)
    d = ImageDraw.Draw(img)
    d.polygon(tf(STEM), fill=CYAN_DARK)
    return img.resize((size, size), Image.LANCZOS)


def save(img, *rel):
    for r in rel:
        path = os.path.join(ROOT, r)
        if os.path.isdir(os.path.dirname(path)):
            img.save(path, optimize=True)
            print('wrote', r, img.size)


def main():
    for name, tile in (('assets/xtradevpilot-logo.svg', False), ('assets/xtradevpilot-logo-tile.svg', True)):
        with open(os.path.join(ROOT, name), 'w', encoding='utf-8') as f:
            f.write(svg(tile))
        print('wrote', name)

    # Chrome extension toolbar / store icons: transparent, small inset so it is not cramped.
    for s in (16, 32, 48, 128):
        save(render(s, pad=0.02 if s <= 32 else 0.04), f'extension/icon-{s}.png')

    # Logo files used by README, landing, docs and the website.
    logo = render(512, pad=0.04)
    save(logo, 'xtradevpilot_logo.png', 'xtradevpilot_icon.png', 'assets/xtradevpilot_logo.png', 'website/public/xtradevpilot_logo.png')

    # Favicons: transparent at 16/32; app icons get the dark tile (iOS/Android do not keep transparency).
    for folder in ('assets', 'website/public'):
        save(render(16, pad=0.02), f'{folder}/favicon-16x16.png')
        save(render(32, pad=0.02), f'{folder}/favicon-32x32.png')
        save(render(180, tile=True), f'{folder}/apple-touch-icon.png')
        save(render(192, tile=True), f'{folder}/android-chrome-192x192.png')
        save(render(512, tile=True), f'{folder}/android-chrome-512x512.png')
        ico = render(256, pad=0.02)
        ico_path = os.path.join(ROOT, folder, 'favicon.ico')
        if os.path.isdir(os.path.dirname(ico_path)):
            ico.save(ico_path, sizes=[(16, 16), (32, 32), (48, 48), (64, 64)])
            print('wrote', f'{folder}/favicon.ico')

    # Large preview sheet for review (not shipped).
    sheet = Image.new('RGBA', (760, 300), (255, 255, 255, 255))
    dark = Image.new('RGBA', (760, 150), (30, 27, 41, 255))
    sheet.paste(dark, (0, 150))
    x = 20
    for s in (128, 48, 32, 16):
        for y0 in (11, 161):
            sheet.alpha_composite(render(s, pad=0.04), (x, y0 + (128 - s) // 2))
        x += s + 40
    sheet.alpha_composite(render(128, tile=True), (x + 20, 11))
    out = os.path.join(os.environ.get('XDP_LOGO_PREVIEW_DIR', ROOT), 'logo-preview.png')
    sheet.save(out)
    print('preview', out)


if __name__ == '__main__':
    main()
