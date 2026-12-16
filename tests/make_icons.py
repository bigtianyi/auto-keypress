"""生成「按键连发器」扩展图标（纯标准库，无第三方依赖）。

设计：靛蓝渐变圆角方块 + 白色键帽 + 播放三角，寓意「自动按键」。
每个尺寸独立超采样渲染，再写出 RGBA PNG。
"""

from __future__ import annotations

import math
import struct
import zlib
from pathlib import Path

OUT_DIR = Path(__file__).resolve().parent.parent / "auto-keypress" / "icons"

# 以 128x128 画布为基准的设计坐标
DOTS = [(40.9, 34.1), (64.0, 34.1), (87.1, 34.1)]
DOT_R = 5.3

KEY_X, KEY_Y, KEY_W, KEY_H, KEY_R = 24.9, 49.8, 78.2, 51.5, 16.4
SHADOW_DY = 5.2

TRI = [(54.8, 62.9), (77.2, 75.6), (54.8, 88.2)]

BG_TOP = (124, 127, 255)   # #7C7FFF
BG_BOTTOM = (67, 56, 202)  # #4338CA
KEY_TOP = (255, 255, 255)
KEY_BOTTOM = (244, 245, 255)
TRI_TOP = (99, 102, 241)
TRI_BOTTOM = (67, 56, 202)


def rounded_rect_sdf(px: float, py: float, x: float, y: float, w: float, h: float, r: float) -> float:
    cx, cy = x + w / 2.0, y + h / 2.0
    hx, hy = w / 2.0 - r, h / 2.0 - r
    qx, qy = abs(px - cx) - hx, abs(py - cy) - hy
    outside = math.hypot(max(qx, 0.0), max(qy, 0.0))
    inside = min(max(qx, qy), 0.0)
    return outside + inside - r


def inside_triangle(px: float, py: float, pts: list[tuple[float, float]]) -> bool:
    (x1, y1), (x2, y2), (x3, y3) = pts
    d1 = (px - x2) * (y1 - y2) - (x1 - x2) * (py - y2)
    d2 = (px - x3) * (y2 - y3) - (x2 - x3) * (py - y3)
    d3 = (px - x1) * (y3 - y1) - (x3 - x1) * (py - y1)
    has_neg = d1 < 0 or d2 < 0 or d3 < 0
    has_pos = d1 > 0 or d2 > 0 or d3 > 0
    return not (has_neg and has_pos)


def mix(a: tuple[int, int, int], b: tuple[int, int, int], t: float) -> tuple[float, float, float]:
    t = max(0.0, min(1.0, t))
    return (
        a[0] + (b[0] - a[0]) * t,
        a[1] + (b[1] - a[1]) * t,
        a[2] + (b[2] - a[2]) * t,
    )


def blend(dst: tuple[float, float, float, float], src: tuple[float, float, float], alpha: float) -> tuple[float, float, float, float]:
    """Straight-alpha 叠加。"""
    sr, sg, sb = src
    dr, dg, db, da = dst
    out_a = alpha + da * (1.0 - alpha)
    if out_a <= 0.0:
        return 0.0, 0.0, 0.0, 0.0
    out_r = (sr * alpha + dr * da * (1.0 - alpha)) / out_a
    out_g = (sg * alpha + dg * da * (1.0 - alpha)) / out_a
    out_b = (sb * alpha + db * da * (1.0 - alpha)) / out_a
    return out_r, out_g, out_b, out_a


def shade(px: float, py: float) -> tuple[float, float, float, float]:
    """返回连续坐标 (px, py) 在 128 画布上的 RGBA（0-255 / alpha 0-1）。"""
    # 背景圆角方块
    if rounded_rect_sdf(px, py, 0.0, 0.0, 128.0, 128.0, 29.0) > 0.0:
        return 0.0, 0.0, 0.0, 0.0

    color: tuple[float, float, float, float] = (0.0, 0.0, 0.0, 0.0)
    t = (px * 0.55 + py * 0.85) / (128.0 * 1.4)
    bg = mix(BG_TOP, BG_BOTTOM, t)
    # 左上柔光
    gloss = max(0.0, 1.0 - math.hypot(px - 26.0, py - 8.0) / 86.0) * 0.16
    bg = mix(bg, (255, 255, 255), gloss)
    color = blend(color, bg, 1.0)

    # 顶部三个小圆点（键盘暗示）
    for dx, dy in DOTS:
        if math.hypot(px - dx, py - dy) <= DOT_R:
            color = blend(color, (255, 255, 255), 0.62)

    # 键帽投影
    if rounded_rect_sdf(px, py, KEY_X, KEY_Y + SHADOW_DY, KEY_W, KEY_H, KEY_R) <= 0.0:
        color = blend(color, (30, 27, 110), 0.30)

    # 白色键帽
    if rounded_rect_sdf(px, py, KEY_X, KEY_Y, KEY_W, KEY_H, KEY_R) <= 0.0:
        kt = (py - KEY_Y) / KEY_H
        key_color = mix(KEY_TOP, KEY_BOTTOM, kt)
        color = blend(color, key_color, 1.0)
        # 键帽顶部高光细线
        if abs(py - (KEY_Y + 2.4)) <= 0.8 and KEY_X + 18 <= px <= KEY_X + KEY_W - 18:
            color = blend(color, (255, 255, 255), 0.85)

    # 播放三角形
    if inside_triangle(px, py, TRI):
        tt = (py - TRI[0][1]) / (TRI[2][1] - TRI[0][1])
        color = blend(color, mix(TRI_TOP, TRI_BOTTOM, tt), 1.0)

    return color


def render(size: int, ss: int) -> bytes:
    scale = 128.0 / size
    samples_per_pixel = ss * ss
    raw = bytearray()
    for y in range(size):
        raw.append(0)  # PNG filter type: None
        for x in range(size):
            r = g = b = a = 0.0
            for sy in range(ss):
                py = (y + (sy + 0.5) / ss) * scale
                for sx in range(ss):
                    px = (x + (sx + 0.5) / ss) * scale
                    cr, cg, cb, ca = shade(px, py)
                    # 预乘 alpha 累积，边缘更干净
                    r += cr * ca
                    g += cg * ca
                    b += cb * ca
                    a += ca
            if a > 1e-9:
                r, g, b = r / a, g / a, b / a
                alpha = a / samples_per_pixel
            else:
                r = g = b = alpha = 0.0
            raw.extend(
                (
                    max(0, min(255, round(r))),
                    max(0, min(255, round(g))),
                    max(0, min(255, round(b))),
                    max(0, min(255, round(alpha * 255.0))),
                )
            )
    return bytes(raw)


def png_chunk(kind: bytes, data: bytes) -> bytes:
    return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)


def write_png(path: Path, size: int, pixels: bytes) -> None:
    ihdr = struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0)  # 8-bit RGBA
    data = b"\x89PNG\r\n\x1a\n" + png_chunk(b"IHDR", ihdr) + png_chunk(b"IDAT", zlib.compress(pixels, 9)) + png_chunk(b"IEND", b"")
    path.write_bytes(data)


def main() -> None:
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    jobs = [(16, 16), (32, 12), (48, 8), (128, 4)]
    for size, ss in jobs:
        pixels = render(size, ss)
        out = OUT_DIR / f"icon{size}.png"
        write_png(out, size, pixels)
        print(f"{out.name}: {size}x{size}, {len(pixels)} bytes raw, {out.stat().st_size} bytes png")


if __name__ == "__main__":
    main()
