#!/usr/bin/env python3
"""Joint Speaker artwork: the soft streak tile and the glossy speaker.

  python3 scripts/make-art.py            # the photo colours (pink, orange, blue)
  python3 scripts/make-art.py pink       # pink only

Writes public/art-streaks.webp (the streaks seen through glass beads, on the
speaker ring's cards and the sync list) and public/art-speaker.webp (the
glossy speaker on home and on the black party card). Needs numpy and Pillow.
"""
import sys, os
import numpy as np
from PIL import Image, ImageFilter, ImageEnhance

palette = sys.argv[1] if len(sys.argv) > 1 else 'photo'
here = os.path.dirname(os.path.abspath(__file__))
public = os.path.join(here, '..', 'public')


def streaks(out, W, H):
    def hexc(h): return np.array([int(h[i:i+2], 16) for i in (1, 3, 5)], float) / 255
    P = {
      'photo': dict(top='#D9CFBC', mid='#B9C0BC', pink='#FF4FA6', pink2='#FF6DB5', orange='#FF6E1F', orange2='#FF8A3D', blue='#6E9CE3', blue2='#8DB3E6', cream='#EFE4CF', green='#8FA68A'),
      'pink':  dict(top='#F6D3E1', mid='#F1BFD3', pink='#FF2E88', pink2='#FF5CA8', orange='#E0367F', orange2='#FF7DB6', blue='#FFB0D2', blue2='#FFC9E1', cream='#FFE6F1', green='#D9518F'),
    }[palette]
    C = {k: hexc(v) for k, v in P.items()}
    y, x = np.mgrid[0:H, 0:W].astype(float)
    u, v = x / W, y / H
    img = C['top'] * (1 - v[..., None]) + C['mid'] * v[..., None]
    def paint(col, a):
        nonlocal img
        a = np.clip(a, 0, 1)[..., None]
        img = img * (1 - a) + C[col] * a
    def stripe(col, x0, w, y0, y1, a, amp=0.0, freq=0.0, ph=0.0, soft=0.12):
        xc = x0 + amp * np.sin(v * freq + ph)
        along = np.clip((v - y0) / soft, 0, 1) * np.clip((y1 - v) / soft, 0, 1)
        paint(col, a * np.exp(-((u - xc) / w) ** 2) * along)
    def blob(col, bx, by, rx, ry, a):
        paint(col, a * np.exp(-((u - bx) / rx) ** 2 - ((v - by) / ry) ** 2))
    # soft blue flows and a cream column on the left
    stripe('blue2', 0.06, 0.07, 0.25, 0.75, 0.75, 0.05, 5, 0.3)
    stripe('blue', 0.19, 0.035, 0.08, 0.8, 0.8, 0.07, 4.2, 1.2)
    stripe('cream', 0.27, 0.035, 0.28, 0.78, 0.8, 0.02, 6, 2)
    stripe('blue2', 0.35, 0.05, 0.0, 0.7, 0.55, 0.03, 5, 0.6)
    stripe('green', 0.405, 0.008, 0.0, 0.45, 0.6, 0.0, 0, 0, 0.2)
    # the hot core: pink with orange beside it, top to bottom
    stripe('pink', 0.47, 0.055, -0.2, 1.2, 1.0, 0.012, 7, 0.4)
    stripe('pink2', 0.43, 0.02, -0.2, 0.9, 0.7)
    stripe('orange', 0.535, 0.03, -0.2, 0.62, 0.95, 0.01, 6, 1.0)
    stripe('pink2', 0.575, 0.02, 0.1, 0.6, 0.6)
    stripe('blue', 0.63, 0.025, 0.05, 0.5, 0.75, 0.01, 8, 0.5)
    stripe('cream', 0.72, 0.05, 0.15, 0.55, 0.5)
    # lower rows: blue, then orange, then pink in the corner
    blob('blue', 0.62, 0.66, 0.42, 0.08, 0.85)
    blob('blue2', 0.18, 0.6, 0.16, 0.12, 0.6)
    blob('orange', 0.75, 0.84, 0.34, 0.12, 1.0)
    blob('orange2', 0.12, 0.92, 0.16, 0.1, 0.85)
    blob('orange', 0.40, 0.98, 0.14, 0.08, 0.8)
    blob('pink', 0.95, 0.97, 0.12, 0.12, 0.9)
    blob('pink2', 0.28, 0.86, 0.06, 0.1, 0.8)
    stripe('pink', 0.47, 0.05, 0.5, 1.2, 0.8)
    im = Image.fromarray((np.clip(img, 0, 1) * 255).astype(np.uint8)).filter(ImageFilter.GaussianBlur(W / 110))
    img = np.asarray(im).astype(float) / 255
    # glass beads: each cell shows a small, magnified piece of what is under it,
    # the cells are taller than wide, and each column of them starts lower or higher
    Bx = W / 34
    By = Bx * 1.45
    cy = np.floor(y / By)
    wob = np.sin(cy * 0.8) * Bx * 0.45
    cx = np.floor((x + wob) / Bx)
    ccx = cx * Bx + Bx / 2 - wob
    ccy = cy * By + By / 2
    dx, dy = x - ccx, y - ccy
    sx = np.clip(ccx + dx * 0.4 + np.sin(cy * 0.7 + cx * 0.35) * Bx * 0.7, 0, W - 1).astype(int)
    sy = np.clip(ccy + dy * 0.25 - By * 0.9, 0, H - 1).astype(int)
    beads = img[sy, sx]
    r = np.sqrt((dx / (Bx / 2)) ** 2 + (dy / (By / 2)) ** 2)
    beads = beads * (1.03 - 0.05 * np.clip(r - 0.7, 0, 1))[..., None]
    start = 0.36 + 0.16 * np.sin(cx * 1.7) * np.sin(cx * 0.45 + 1) + 0.06 * np.sin(cx * 3.1)
    mask = np.clip((v - start) / 0.06, 0, 1)
    mask *= np.clip(0.45 + 0.8 * np.abs(np.sin(u * 3.6 + 0.6)), 0, 1)
    img = img * (1 - mask[..., None]) + beads * mask[..., None]
    im = Image.fromarray((np.clip(img, 0, 1) * 255).astype(np.uint8)).filter(ImageFilter.GaussianBlur(W / 400))

    im = ImageEnhance.Color(im).enhance(1.18)
    if out.endswith('.webp'): im.save(out, quality=84, method=6)
    else: im.save(out)


def speaker(out, N):
    S = 3
    M = N * S
    y, x = np.mgrid[0:M, 0:M].astype(float)
    X = (x + 0.5) / M * 2 - 1
    Y = (y + 0.5) / M * 2 - 1
    r = np.hypot(X, Y)
    ang = np.arctan2(Y, X)
    R = 0.84 + 0.045 * np.cos(6 * ang + 0.5)
    q = np.clip(r / R, 0, 1)
    # one puffy pillow, flat-ish on top with a round edge
    h = np.sqrt(np.clip(1 - q ** 3.2, 0, 1)) * 0.62
    # the speaker: a shallow dish in the middle with a small dome cap
    dish = np.clip(1 - (r / 0.46) ** 2, 0, 1)
    h = h - 0.20 * dish ** 1.5
    cap = np.sqrt(np.clip(1 - (r / 0.18) ** 2, 0, 1))
    h = h + 0.15 * cap
    gy, gx = np.gradient(h, 2 / M)
    nx, ny, nz = -gx, -gy, np.ones_like(h)
    n = np.sqrt(nx ** 2 + ny ** 2 + nz ** 2)
    nx, ny, nz = nx / n, ny / n, nz / n
    def hexc(hh): return np.array([int(hh[i:i+2], 16) for i in (1, 3, 5)], float) / 255
    P = {'photo': dict(base='#3E5A36', a='#3D7BFF', b='#D8C640', c='#FF4FA6', d='#FF8A3D', e='#43C59E', rim='#C64BFF'),
         'pink':  dict(base='#B0185E', a='#FF9CC8', b='#FFD1E6', c='#FF2E88', d='#FF6FB4', e='#FFB3D4', rim='#FF5CA8')}[palette]
    C = {k: hexc(v) for k, v in P.items()}
    # colour fields, bent by the surface as if seen through glass
    px, py = X + 0.75 * nx, Y + 0.75 * ny
    col = np.ones((M, M, 3)) * C['base']
    def field(name, cx, cy, s, a=1.0):
        nonlocal col
        w = a * np.exp(-((px - cx) ** 2 + (py - cy) ** 2) / (s * s))
        col = col * (1 - w[..., None]) + C[name] * w[..., None]
    field('b', 0.1, -0.6, 0.5, 0.95)   # gold-green across the top
    field('a', -0.5, 0.5, 0.6, 1.0)   # blue at the lower left
    field('c', 0.55, 0.35, 0.5, 1.0)    # pink at the right
    field('d', 0.35, -0.35, 0.24, 0.8)    # a warm orange glint
    field('e', -0.55, -0.15, 0.22, 0.55)  # a little mint
    fres = np.clip((1 - nz) * 1.25, 0, 1) ** 2.2
    col = col * (1 - 0.6 * fres[..., None]) + C['rim'] * (0.6 * fres[..., None])
    L = np.array([-0.5, -0.65, 0.58]); L /= np.linalg.norm(L)
    diff = np.clip(nx * L[0] + ny * L[1] + nz * L[2], 0, 1)
    Hh = L + np.array([0, 0, 1]); Hh /= np.linalg.norm(Hh)
    spec = np.clip(nx * Hh[0] + ny * Hh[1] + nz * Hh[2], 0, 1)
    L2 = np.array([0.55, 0.6, 0.58]); L2 /= np.linalg.norm(L2)
    H2 = L2 + np.array([0, 0, 1]); H2 /= np.linalg.norm(H2)
    spec2 = np.clip(nx * H2[0] + ny * H2[1] + nz * H2[2], 0, 1)
    c = col * (0.62 + 0.6 * diff[..., None])
    c = c + 0.9 * (spec ** 90)[..., None] + 0.22 * (spec ** 14)[..., None] + 0.3 * (spec2 ** 120)[..., None]
    alpha = np.clip((R - r) * M / 2.0, 0, 1)
    rgba = np.dstack([np.clip(c, 0, 1), alpha])
    Image.fromarray((rgba * 255).astype(np.uint8)).resize((N, N), Image.LANCZOS).save(out, quality=90, method=6)


streaks(os.path.join(public, 'art-streaks.webp'), 1000, 1300)
speaker(os.path.join(public, 'art-speaker.webp'), 480)
