# -*- coding: utf-8 -*-
"""彩色验证码识别桥：从 stdin 读 "颜色|图片路径"，向 stdout 输出一行 JSON。

税局查验平台的验证码是双色/多色混排，页面会提示"请输入验证码图片中<颜色>文字"，
因此必须按颜色掩膜抠出目标色的字符再交给 ddddocr，整图识别必然失败。
"""
import json
import os
import sys

import numpy as np
from PIL import Image, ImageFilter

_ocr = {}


def _get(beta=False):
    key = "beta" if beta else "main"
    if key not in _ocr:
        import ddddocr
        _ocr[key] = ddddocr.DdddOcr(show_ad=False, beta=beta)
    return _ocr[key]


def _mask(arr, color):
    r = arr[:, :, 0].astype(np.int16)
    g = arr[:, :, 1].astype(np.int16)
    b = arr[:, :, 2].astype(np.int16)
    if color == "red":
        m = (r > 130) & (r - np.maximum(g, b) > 30)
    elif color == "blue":
        m = (b > 130) & (b - np.maximum(r, g) > 30)
    elif color == "green":
        m = (g > 120) & (g - np.maximum(r, b) > 25)
    elif color == "yellow":
        m = (r > 150) & (g > 120) & (b < 120)
    else:
        m = (r < 100) & (g < 100) & (b < 100)
    return m


def recognize(color, path):
    img = Image.open(path).convert("RGB")
    arr = np.array(img)
    mask = _mask(arr, color)
    canvas = np.where(mask, 0, 255).astype(np.uint8)
    base = Image.fromarray(canvas).convert("L")
    variants = [base, base.filter(ImageFilter.MinFilter(3))]
    out = []
    for v in variants:
        big = v.resize((v.width * 8, v.height * 8), Image.LANCZOS)
        tmp = path + "." + str(len(out)) + ".png"
        big.save(tmp)
        for beta in (False, True):
            try:
                text = _get(beta).classification(open(tmp, "rb").read())
            except Exception as exc:  # noqa: BLE001
                text = ""
            text = "".join(ch for ch in (text or "") if ("0" <= ch <= "9") or ("a" <= ch <= "z") or ("A" <= ch <= "Z"))
            if text:
                out.append(text)
        try:
            os.remove(tmp)
        except OSError:
            pass
    if not out:
        return {"ok": False, "text": "", "cands": [], "color": color}
    counts = {}
    for t in out:
        counts[t] = counts.get(t, 0) + 1
    best = sorted(counts.items(), key=lambda kv: (-kv[1], -len(kv[0])))[0]
    if best[1] >= 2:
        text = best[0]
    else:
        pool = [t for t in out if 2 <= len(t) <= 5]
        text = max(pool, key=len) if pool else out[0]
    return {"ok": bool(text), "text": text, "cands": out, "color": color}


def main():
    if len(sys.argv) >= 3 and sys.argv[1] == "--one":
        print(json.dumps(recognize(sys.argv[2], sys.argv[3]), ensure_ascii=False))
        return
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            color, path = line.split("|", 1)
            res = recognize(color.strip(), path.strip())
        except Exception as exc:  # noqa: BLE001
            res = {"ok": False, "text": "", "error": str(exc)[:200]}
        sys.stdout.write(json.dumps(res, ensure_ascii=False) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()