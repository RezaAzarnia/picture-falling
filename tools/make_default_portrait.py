"""
Generates the built-in demo portrait (assets/portrait.jpg + assets/default-portrait.js).

It is an original, procedurally sculpted bust rendered by sphere-tracing a signed
distance field with numpy - no external images involved. Replace it with any photo
by using the Upload button in the app, or regenerate it with:

    python tools/make_default_portrait.py
"""
import base64
import io
import os

import numpy as np
from PIL import Image, ImageFilter

W, H = 900, 1200                      # output resolution (3:4)
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


# ----------------------------------------------------------------- SDF helpers
def length(x, y, z):
    return np.sqrt(x * x + y * y + z * z)


def ellipsoid(px, py, pz, c, r):
    x, y, z = (px - c[0]) / r[0], (py - c[1]) / r[1], (pz - c[2]) / r[2]
    k0 = length(x, y, z)
    k1 = length(x / r[0], y / r[1], z / r[2])
    return k0 * (k0 - 1.0) / np.maximum(k1, 1e-6)


def sphere(px, py, pz, c, r):
    return length(px - c[0], py - c[1], pz - c[2]) - r


def capsule(px, py, pz, a, b, r):
    pax, pay, paz = px - a[0], py - a[1], pz - a[2]
    bax, bay, baz = b[0] - a[0], b[1] - a[1], b[2] - a[2]
    h = np.clip((pax * bax + pay * bay + paz * baz) / (bax * bax + bay * bay + baz * baz), 0, 1)
    return length(pax - bax * h, pay - bay * h, paz - baz * h) - r


def smin(a, b, k):
    h = np.clip(0.5 + 0.5 * (b - a) / k, 0, 1)
    return b * (1 - h) + a * h - k * h * (1 - h)


def smax(a, b, k):
    return -smin(-a, -b, k)


# ----------------------------------------------------------------- the scene
def scene(px, py, pz, want_mat=False):
    ax = np.abs(px)  # mirror for symmetric features

    # --- head and face
    head = ellipsoid(px, py, pz, (0, 0.38, 0), (0.6, 0.8, 0.7))
    jaw = ellipsoid(px, py, pz, (0, -0.1, 0.16), (0.47, 0.52, 0.55))
    d = smin(head, jaw, 0.18)
    chin = sphere(px, py, pz, (0, -0.42, 0.5), 0.15)
    d = smin(d, chin, 0.15)
    cheek = ellipsoid(ax, py, pz, (0.3, 0.17, 0.42), (0.2, 0.15, 0.22))
    d = smin(d, cheek, 0.12)
    brow = ellipsoid(ax, py, pz, (0.2, 0.53, 0.55), (0.2, 0.07, 0.13))
    d = smin(d, brow, 0.1)
    # eye sockets
    sock = ellipsoid(ax, py, pz, (0.21, 0.39, 0.74), (0.15, 0.1, 0.16))
    d = smax(d, -sock, 0.07)
    eye = sphere(ax, py, pz, (0.21, 0.38, 0.55), 0.105)
    d = smin(d, eye, 0.015)
    lid = ellipsoid(ax, py, pz, (0.21, 0.43, 0.6), (0.12, 0.045, 0.08))
    d = smin(d, lid, 0.03)
    # nose
    nose = capsule(px, py, pz, (0, 0.42, 0.66), (0, 0.1, 0.86), 0.055)
    d = smin(d, nose, 0.09)
    d = smin(d, sphere(px, py, pz, (0, 0.07, 0.84), 0.085), 0.06)
    d = smin(d, sphere(ax, py, pz, (0.085, 0.05, 0.74), 0.065), 0.05)
    # lips
    upper = ellipsoid(px, py, pz, (0, -0.1, 0.72), (0.17, 0.045, 0.085))
    lower = ellipsoid(px, py, pz, (0, -0.2, 0.7), (0.15, 0.052, 0.085))
    d = smin(d, smin(upper, lower, 0.03), 0.05)
    slit = ellipsoid(px, py, pz, (0, -0.148, 0.82), (0.2, 0.011, 0.2))
    d = smax(d, -slit, 0.012)
    # ears
    ear = ellipsoid(ax, py, pz, (0.6, 0.3, -0.02), (0.07, 0.19, 0.13))
    d = smin(d, ear, 0.05)
    # neck
    neck = capsule(px, py, pz, (0, -0.3, -0.06), (0, -1.2, -0.08), 0.29)
    d = smin(d, neck, 0.12)
    skin = d

    # --- hair (with strand ripples)
    hair_mass = ellipsoid(px, py, pz, (0, 0.52, -0.08), (0.72, 0.9, 0.82))
    side = ellipsoid(ax, py, pz, (0.52, -0.35, -0.2), (0.25, 1.0, 0.4))
    hair_mass = smin(hair_mass, side, 0.2)
    cut = pz - 0.12 - 1.6 * (py - 0.6)          # keep face open, fringe at the top
    cut = smin(cut, 0.56 - ax, 0.06)            # long hair framing the face
    hair = smax(hair_mass, cut, 0.08)
    strands = 0.01 * np.sin(px * 48 + pz * 22 + np.sin(py * 2.5) * 1.5) + 0.004 * np.sin(px * 120 + pz * 40)
    hair = hair + strands

    # --- clothing / shoulders
    torso = ellipsoid(px, py, pz, (0, -1.68, -0.12), (1.35, 0.62, 0.52))
    folds = 0.012 * np.sin(px * 16 + py * 5) * np.clip(-py - 1.15, 0, 1)
    collar = smax(ellipsoid(px, py, pz, (0, -1.1, -0.05), (0.5, 0.2, 0.42)),
                  -ellipsoid(px, py, pz, (0, -1.0, 0.05), (0.34, 0.16, 0.42)), 0.03)
    cloth = smin(torso + folds, collar, 0.08)

    d = np.minimum(np.minimum(skin, hair), cloth)
    if not want_mat:
        return d
    mat = np.zeros_like(d, dtype=np.int8)       # 0 skin, 1 hair, 2 cloth, 3 eye
    mat[hair <= np.minimum(skin, cloth) + 1e-4] = 1
    mat[(cloth <= np.minimum(skin, hair) + 1e-4)] = 2
    mat[(eye <= d + 0.004) & (mat == 0)] = 3
    return d, mat


# ----------------------------------------------------------------- render
def render():
    aspect = W / H
    ys, xs = np.mgrid[0:H, 0:W].astype(np.float32)
    span = 1.75
    u = (xs / W - 0.5) * 2 * span * aspect
    v = -(ys / H - 0.5) * 2 * span - 0.35
    # slight perspective camera
    cam = np.array([0.0, 0.1, 6.0], dtype=np.float32)
    dx, dy, dz = u - cam[0] * 0, v - cam[1], np.full_like(u, -6.0)
    dx, dy = u / 6.0 * 1.0, (v - cam[1]) / 6.0
    n = np.sqrt(dx * dx + dy * dy + 1)
    dx, dy, dz = dx / n, dy / n, -1 / n
    ox, oy, oz = np.zeros_like(u), np.full_like(u, cam[1]), np.full_like(u, cam[2])
    t = np.full_like(u, 3.5)
    hit = np.zeros(u.shape, bool)
    alive = np.ones(u.shape, bool)
    for _ in range(140):
        idx = alive
        if not idx.any():
            break
        px, py, pz = ox[idx] + dx[idx] * t[idx], oy[idx] + dy[idx] * t[idx], oz[idx] + dz[idx] * t[idx]
        dist = scene(px, py, pz)
        t[idx] += dist * 0.8
        h = dist < 0.0008
        far = t[idx] > 9
        sub_hit = np.zeros_like(alive)
        sub_hit[idx] = h
        hit |= sub_hit
        done = np.zeros_like(alive)
        done[idx] = h | far
        alive &= ~done

    px, py, pz = ox + dx * t, oy + dy * t, oz + dz * t
    P = (px[hit], py[hit], pz[hit])
    e = 0.0015
    nx = scene(P[0] + e, P[1], P[2]) - scene(P[0] - e, P[1], P[2])
    ny = scene(P[0], P[1] + e, P[2]) - scene(P[0], P[1] - e, P[2])
    nz = scene(P[0], P[1], P[2] + e) - scene(P[0], P[1], P[2] - e)
    nl = np.sqrt(nx * nx + ny * ny + nz * nz) + 1e-9
    nx, ny, nz = nx / nl, ny / nl, nz / nl
    _, mat = scene(*P, want_mat=True)

    def norm(v):
        v = np.array(v, dtype=np.float32)
        return v / np.linalg.norm(v)

    key = norm([-0.55, 0.55, 0.65])
    rim = norm([0.85, 0.25, -0.45])
    fill = norm([0.6, -0.2, 0.75])
    ndl = nx * key[0] + ny * key[1] + nz * key[2]
    diff = np.clip(ndl, 0, 1) ** 1.1
    rimv = np.clip(nx * rim[0] + ny * rim[1] + nz * rim[2], 0, 1) ** 2
    fillv = np.clip(nx * fill[0] + ny * fill[1] + nz * fill[2], 0, 1)
    # specular (view dir ~ +z)
    hx, hy, hz = key[0], key[1], key[2] + 1
    hl = np.sqrt(hx * hx + hy * hy + hz * hz)
    spec = np.clip((nx * hx + ny * hy + nz * hz) / hl, 0, 1)

    # ambient occlusion
    ao = np.ones_like(nx)
    for i in range(1, 6):
        s = 0.035 * i
        dd = scene(P[0] + nx * s, P[1] + ny * s, P[2] + nz * s)
        ao -= (s - dd) * (1.6 / i)
    ao = np.clip(ao, 0, 1)

    # soft shadow toward key light
    sh = np.ones_like(nx)
    tt = np.full_like(nx, 0.05)
    for _ in range(40):
        dd = scene(P[0] + key[0] * tt, P[1] + key[1] * tt, P[2] + key[2] * tt)
        sh = np.minimum(sh, 6 * dd / tt)
        tt += np.clip(dd, 0.01, 0.15)
    sh = np.clip(sh, 0, 1)

    albedo = np.choose(mat, [0.72, 0.42, 0.3, 1.0])
    specw = np.choose(mat, [0.35, 0.6, 0.1, 1.4])
    specp = np.choose(mat, [24, 40, 8, 90])
    col = albedo * (0.05 + 1.05 * diff * (0.25 + 0.75 * sh) + 0.18 * fillv) * (0.35 + 0.65 * ao)
    col += specw * spec ** specp * sh
    col += 0.55 * rimv * (0.5 + 0.5 * ao)
    # pupils / irises: darken the centre of the eyeball
    eyeball = mat == 3
    ex = np.abs(P[0]) - 0.21
    ey = P[1] - 0.38
    rr = np.sqrt(ex * ex + ey * ey)
    iris = eyeball & (rr < 0.055)
    col = np.where(iris, col * np.clip(rr / 0.055, 0.08, 1) * 0.35, col)
    # hair strand highlights
    hairm = mat == 1
    streak = 0.5 + 0.5 * np.sin(P[0] * 70 + P[2] * 30 + np.sin(P[1] * 3) * 2)
    col = np.where(hairm, col * (0.7 + 0.6 * streak), col)

    img = np.zeros(u.shape, np.float32)
    img[hit] = col
    # fade lower torso into darkness
    fade = np.clip((v + 1.75) / 0.7, 0, 1)
    img *= 0.25 + 0.75 * fade
    img = np.clip(img, 0, 1) ** (1 / 1.6)
    return img


def main():
    img = render()
    pil = Image.fromarray((img * 255).astype(np.uint8), "L").filter(ImageFilter.GaussianBlur(0.6))
    os.makedirs(os.path.join(ROOT, "assets"), exist_ok=True)
    jpg = os.path.join(ROOT, "assets", "portrait.jpg")
    pil.convert("RGB").save(jpg, quality=90)
    buf = io.BytesIO()
    pil.convert("RGB").save(buf, "JPEG", quality=86)
    b64 = base64.b64encode(buf.getvalue()).decode()
    with open(os.path.join(ROOT, "assets", "default-portrait.js"), "w") as f:
        f.write("/* Auto-generated by tools/make_default_portrait.py - built-in demo portrait.\n"
                "   Embedded as a data URL so the app works from file:// without a server. */\n")
        f.write('window.DEFAULT_PORTRAIT = "data:image/jpeg;base64,' + b64 + '";\n')
    print("wrote", jpg, len(b64) // 1024, "KB base64")


if __name__ == "__main__":
    main()
