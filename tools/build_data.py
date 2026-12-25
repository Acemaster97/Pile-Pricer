"""Runs on GitHub (see .github/workflows/update.yml), never on your phone.

Every day:    downloads Scryfall's price list and writes data/prices.bin
Every Monday: also picks up new cards and adds their picture fingerprints
First run:    fingerprints every Magic card, which takes a while. Later runs only fetch what is new.
"""
import concurrent.futures as cf
import datetime as dt
import gzip
import hashlib
import json
import os
import pathlib
import struct
import sys
import threading
import time

import cv2
import numpy as np
import requests

sys.path.insert(0, str(pathlib.Path(__file__).parent))
import fingerprint as fp

API = os.environ.get("SCRYFALL_API", "https://api.scryfall.com")
STATE = pathlib.Path(os.environ.get("STATE_DIR", "state"))
OUT = pathlib.Path(os.environ.get("OUT_DIR", "data"))
HEADERS = {"User-Agent": "PilePricer/1.0 (personal card price scanner)", "Accept": "*/*"}
SCALE = 300                       # fingerprint numbers are stored as whole numbers from -127 to 127
ODD_SETS = {"plst", "mb1", "fmb1", "sld", "slp", "sum", "30a"}
ODD_TYPES = {"memorabilia", "promo", "masterpiece", "box", "treasure_chest"}


def get(url, tries=5, **kw):
    for k in range(tries):
        try:
            r = requests.get(url, headers=HEADERS, timeout=60, **kw)
            if r.status_code == 429 or r.status_code >= 500:
                raise requests.HTTPError(f"{r.status_code} from {url}")
            r.raise_for_status()
            return r
        except requests.RequestException as e:
            if k == tries - 1 or (getattr(e, "response", None) is not None and e.response.status_code == 404):
                raise
            time.sleep(2 ** k * 2)


def bulk_cards():
    """every paper card, trimmed to the fields used here"""
    listing = get(API + "/bulk-data").json()["data"]
    item = next(d for d in listing if d["type"] == "default_cards")
    url = item.get("jsonl_download_uri") or item.get("download_uri")
    if not url:
        raise SystemExit(f"Scryfall changed its download list again. It now has these fields: {sorted(item)}")
    path = STATE / "bulk.tmp"
    with get(url, stream=True) as r, open(path, "wb") as f:
        for part in r.iter_content(1 << 20):
            f.write(part)
    with open(path, "rb") as f:
        packed = f.read(2) == b"\x1f\x8b"
    cards = []
    with (gzip.open if packed else open)(path, "rt", encoding="utf-8") as f:
        try:                                          # one card per line, read one at a time to save memory
            for line in f:
                line = line.strip().rstrip(",")
                if line in ("", "[", "]"):
                    continue
                keep(json.loads(line), cards)
        except (json.JSONDecodeError, AttributeError, TypeError):
            cards = []
            f.seek(0)
            for c in json.load(f):
                keep(c, cards)
    path.unlink()
    if not cards:
        raise SystemExit("Scryfall's card file had no cards in it. Try running this again later.")
    return cards, item.get("updated_at", "")


def keep(c, cards):
    if "paper" not in c.get("games", []) or c.get("oversized") or c.get("digital"):
        return
    faces = c.get("card_faces") or []
    if c.get("image_uris"):
        pics = [(c["image_uris"].get("small"), c.get("illustration_id") or (faces[0].get("illustration_id") if faces else None))]
    else:
        pics = [(f["image_uris"].get("small"), f.get("illustration_id")) for f in faces if f.get("image_uris")]
    if c.get("image_status") in ("missing", "placeholder"):
        pics = []
    p = c.get("prices") or {}
    cents = lambda *ks: next((round(float(p[k]) * 100) for k in ks if p.get(k)), 0)
    odd = bool(c.get("promo") or c.get("set_type") in ODD_TYPES or c["set"] in ODD_SETS or c.get("lang", "en") != "en")
    cards.append({
        "id": c["id"], "name": c["name"], "set": c["set"], "set_name": c["set_name"], "cn": c["collector_number"],
        "date": c.get("released_at", "")[:10], "odd": odd, "nonfoil": "nonfoil" in c.get("finishes", ["nonfoil"]),
        "usd": cents("usd"), "foil": cents("usd_foil", "usd_etched"), "pics": pics,
        "hires": c.get("image_status") == "highres_scan",
        # printings with the same art in the same frame look the same to a camera
        "look": "|".join(str(v) for v in (c.get("oracle_id") or c["name"], pics[0][1] if pics and pics[0][1] else c["id"], c.get("frame"),
                                          c.get("border_color"), c.get("full_art"), c.get("textless"), ",".join(sorted(c.get("frame_effects") or [])))),
    })


def fetch_grids(jobs, have):
    """download small card pictures and shrink each to its grid; keeps a few full ones for training"""
    local, lock, sample, failed = threading.local(), threading.Lock(), [], 0
    want_sample = set(np.random.default_rng(3).choice(len(jobs), min(3000, len(jobs)), replace=False).tolist()) if jobs else set()

    def one(k):
        key, url = jobs[k]
        s = getattr(local, "s", None) or requests.Session()
        local.s = s
        for a in range(4):
            try:
                r = s.get(url, headers=HEADERS, timeout=30)
                if r.status_code == 404:
                    return k, None
                r.raise_for_status()
                img = cv2.imdecode(np.frombuffer(r.content, np.uint8), cv2.IMREAD_COLOR)
                return k, img
            except requests.RequestException:
                time.sleep(1.5 * 2 ** a)
        return k, None

    t0 = time.time()
    with cf.ThreadPoolExecutor(16) as pool:
        for n, (k, img) in enumerate(pool.map(one, range(len(jobs))), 1):
            if img is None:
                failed += 1
            else:
                have[jobs[k][0]] = fp.grid(img)
                if k in want_sample:
                    sample.append(cv2.resize(img, (146, 204), interpolation=cv2.INTER_AREA))
            if n % 2000 == 0:
                print(f"  {n}/{len(jobs)} pictures, {time.time() - t0:.0f}s", flush=True)
    if len(jobs) > 1000 and failed > len(jobs) * 0.05:
        raise SystemExit(f"{failed} of {len(jobs)} pictures failed to download. Run this again later.")
    return sample, failed


def rebuild_cards(cards):
    cards = [c for c in cards]
    looks = {}
    for c in cards:
        looks.setdefault(c["look"], []).append(c)
    order, look_ids, rows = [], [], []
    for li, group in enumerate(looks.values()):
        group.sort(key=lambda c: c["date"], reverse=True)          # newest first...
        group.sort(key=lambda c: (c["odd"], not c["nonfoil"]))     # ...but ordinary printings before promos and oddities
        order += group
        look_ids += [li] * len(group)
        pic = next((c for c in group if c["pics"] and c["hires"]), next((c for c in group if c["pics"]), None))
        if pic:
            for f, (url, _) in enumerate(pic["pics"]):
                if url:
                    rows.append((f"{pic['look']}#{f}", url, li))
    print(f"{len(cards)} printings, {len(looks)} different looks, {len(rows)} pictures")

    raw_file, have = STATE / "grids.npz", {}
    if raw_file.exists():
        z = np.load(raw_file)
        have = dict(zip(z["keys"].tolist(), z["grids"]))
    jobs = [(k, u) for k, u, _ in rows if k not in have]
    print(f"{len(jobs)} new pictures to fetch")
    sample, failed = fetch_grids(jobs, have)
    np.savez_compressed(raw_file, keys=np.array(list(have)), grids=np.array(list(have.values()), np.uint8))

    proj_file = STATE / "projection.npz"
    if proj_file.exists():
        z = np.load(proj_file)
        mean, proj = z["mean"], z["proj"]
    else:
        print("learning what tells cards apart")
        mean, proj = fp.fit(sample)
        np.savez(proj_file, mean=mean, proj=proj)

    rows = [r for r in rows if r[0] in have]
    grids = np.array([have[r[0]] for r in rows])
    vec = np.concatenate([fp.project(grids[i:i + 4096], mean, proj) for i in range(0, len(grids), 4096)])
    q = np.clip(np.round(vec * SCALE), -127, 127).astype(np.int8)
    head = json.dumps({"n": len(q), "dim": q.shape[1], "nin": len(mean)}).encode()
    head += b" " * (-(4 + len(head)) % 4)
    (STATE / "fingerprints.bin").write_bytes(struct.pack("<I", len(head)) + head + mean.astype("<f4").tobytes() + proj.astype("<f4").tobytes()
                                             + np.array([r[2] for r in rows], "<u4").tobytes() + q.tobytes())

    names, sets = {}, {}
    for c in order:
        names.setdefault(c["name"], len(names))
        sets.setdefault(c["set"], (len(sets), c["set_name"]))
    (STATE / "cards.json").write_text(json.dumps({
        "names": list(names), "sets": [[k, v[1]] for k, v in sets.items()],
        "name": [names[c["name"]] for c in order], "set": [sets[c["set"]][0] for c in order], "cn": [c["cn"] for c in order],
        "year": [int(c["date"][:4] or 0) for c in order], "look": look_ids, "odd": [int(c["odd"]) for c in order],
        "nonfoil": [int(c["nonfoil"]) for c in order], "id": [c["id"] for c in order],
    }, separators=(",", ":"), ensure_ascii=False), encoding="utf-8")

    note = f"Fingerprinted {len(q)} pictures ({len(jobs)} new, {failed} failed)."
    if sample:
        rng = np.random.default_rng(9)
        pick = sample[:600]
        db = vec.astype(np.float32)
        truth = fp.project([fp.grid(i) for i in pick], mean, proj)
        seen = fp.project([fp.grid(fp.distort(i, rng)) for i in pick], mean, proj)
        good = 0
        for a, b in zip(truth, seen):
            hit = int(np.argmax(db @ b))
            good += float(db[hit] @ a) > 0.985           # the match is the card itself (or its twin)
        note += f" Self-check with bent, blurred and glare-covered cards: {good / len(pick):.1%} recognised."
    print(note)
    return note


def main():
    STATE.mkdir(exist_ok=True)
    OUT.mkdir(exist_ok=True)
    cards, updated = bulk_cards()
    print(f"{len(cards)} paper cards from Scryfall, updated {updated}")
    done = all((STATE / f).exists() for f in ("cards.json", "fingerprints.bin", "grids.npz", "projection.npz"))
    full = not done or dt.datetime.now(dt.timezone.utc).weekday() == 0 or os.environ.get("NEW_CARDS") == "true"
    note = rebuild_cards(cards) if full else "Prices only today. New cards are added on Mondays."

    table = json.loads((STATE / "cards.json").read_text(encoding="utf-8"))
    by_id = {c["id"]: c for c in cards}
    prices = np.zeros((len(table["id"]), 2), "<u4")
    for i, cid in enumerate(table["id"]):
        c = by_id.get(cid)
        if c:
            prices[i] = c["usd"], c["foil"]
    (OUT / "prices.bin").write_bytes(prices.tobytes())
    for f in ("cards.json", "fingerprints.bin"):
        (OUT / f).write_bytes((STATE / f).read_bytes())
    tag = lambda f: hashlib.sha256((OUT / f).read_bytes()).hexdigest()[:12]
    (OUT / "version.json").write_text(json.dumps({
        "cards": tag("cards.json"), "fingerprints": tag("fingerprints.bin"), "prices": tag("prices.bin"),
        "bytes": sum((OUT / f).stat().st_size for f in ("cards.json", "fingerprints.bin", "prices.bin")),
        "date": updated[:10] or dt.date.today().isoformat(), "count": len(table["id"])}))
    if os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as f:
            f.write(f"### Card data\n{note}\n\nPrices for {int((prices.max(1) > 0).sum())} of {len(prices)} printings, dated {updated[:10]}.\n")
    if os.environ.get("GITHUB_OUTPUT"):
        with open(os.environ["GITHUB_OUTPUT"], "a") as f:
            f.write(f"changed={'true' if full else 'false'}\n")


if __name__ == "__main__":
    main()
