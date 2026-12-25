"""Card fingerprints. A card picture is shrunk to a 16 x 22 grid, normalised for light and colour cast,
then projected to a short vector that keeps what tells cards apart and ignores what a camera changes
(crop, tilt, glare, blur). scan-worker.js does the same steps on the phone, so keep the two in step."""
import cv2
import numpy as np

GW, GH = 16, 22
NIN = GW * GH + 2 * (GW // 2) * (GH // 2)
DIM = 96


def grid(img):
    """BGR picture -> 22 x 16 x 3 RGB bytes"""
    return cv2.resize(img, (GW, GH), interpolation=cv2.INTER_AREA)[:, :, ::-1].astype(np.uint8)


def features(grids):
    """N x 22 x 16 x 3 RGB -> N x NIN floats"""
    g = np.asarray(grids, np.float32)
    n = len(g)
    r, gr, b = g[..., 0], g[..., 1], g[..., 2]
    y = 0.299 * r + 0.587 * gr + 0.114 * b
    cb, cr = b - y, r - y
    std = np.maximum(12.0, y.reshape(n, -1).std(1))[:, None, None]
    y = np.clip((y - y.mean((1, 2), keepdims=True)) / std, -3, 3)

    def chroma(c):
        c = c.reshape(n, GH // 2, 2, GW // 2, 2).mean((2, 4))
        return np.clip((c - c.mean((1, 2), keepdims=True)) / std, -3, 3)

    return np.concatenate([y.reshape(n, -1), chroma(cb).reshape(n, -1), chroma(cr).reshape(n, -1)], 1)


def distort(img, rng):
    """what a hand-held phone does to a card"""
    h, w = img.shape[:2]
    src = np.float32([[0, 0], [w, 0], [w, h], [0, h]])
    s = rng.uniform(-0.035, 0.035)
    off = np.float32([[-s * w, -s * h], [s * w, -s * h], [s * w, s * h], [-s * w, s * h]])
    dst = src + off + rng.normal(0, 0.014, (4, 2)).astype(np.float32) * np.float32([w, h])
    pad = [int(v) for v in rng.integers(0, 255, 3)]
    out = cv2.warpPerspective(img, cv2.getPerspectiveTransform(src, dst), (w, h), borderValue=pad).astype(np.float32)
    k = rng.uniform(0, 2.2)
    if k > 0.4:
        out = cv2.GaussianBlur(out, (0, 0), k)
    yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)
    yy, xx = yy / h - 0.5, xx / w - 0.5
    a = rng.uniform(0, 2 * np.pi)
    out *= (1 + rng.uniform(0, 0.55) * (np.cos(a) * xx + np.sin(a) * yy))[..., None]     # light from one side
    out *= rng.uniform(0.85, 1.15, 3).astype(np.float32)                                  # colour cast
    if rng.random() < 0.5:                                                                # glare spot
        cx, cy, r = rng.uniform(-0.5, 0.5), rng.uniform(-0.5, 0.5), rng.uniform(0.06, 0.28)
        out += (rng.uniform(40, 190) * np.exp(-((xx - cx) ** 2 + (yy - cy) ** 2) / (2 * r * r)))[..., None]
    out = out * rng.uniform(0.5, 1.15) + rng.uniform(0, 45)                               # exposure, washed-out blacks
    return np.clip(out, 0, 255).astype(np.uint8)


def fit(images, seed=1, copies=6):
    """learn the projection from a sample of card pictures -> (mean, projection DIM x NIN)"""
    rng = np.random.default_rng(seed)
    clean = features([grid(i) for i in images])
    diffs = [features([grid(distort(i, rng)) for i in images]) - clean for _ in range(copies)]
    d = np.concatenate(diffs)
    sw = d.T @ d / len(d)
    sw += np.eye(NIN) * np.trace(sw) / NIN * 0.10
    mean = clean.mean(0)
    st = np.cov((clean - mean).T)
    val, vec = np.linalg.eigh(sw)
    white = vec / np.sqrt(val)                       # camera noise becomes equal in every direction
    val2, vec2 = np.linalg.eigh(white.T @ st @ white)
    top = np.argsort(-val2)[:DIM]
    proj = (white @ vec2[:, top]).T
    proj /= np.sqrt(1 + val2[top])[:, None] ** 0.5   # partly even out strong and weak directions
    return mean.astype(np.float32), proj.astype(np.float32)


def project(grids, mean, proj):
    v = (features(grids) - mean) @ proj.T
    return v / np.maximum(1e-6, np.linalg.norm(v, axis=1, keepdims=True))
