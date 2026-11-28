"""Generate myTcam launcher icons (stdlib only): python3 tools/make_icons.py"""
import math
import struct
import sys
import zlib
from pathlib import Path

BG = (16, 24, 38)
RING = (33, 150, 243)
LENS = (8, 12, 20)
GLINT = (180, 220, 255)
DOT = (244, 67, 54)


def pixel(x, y, size):
    c = size / 2
    corner = size * 0.18
    # rounded-square mask
    dx = max(abs(x - c) - (c - corner), 0)
    dy = max(abs(y - c) - (c - corner), 0)
    if math.hypot(dx, dy) > corner:
        return (0, 0, 0, 0)
    d = math.hypot(x - c, y - c)
    r = size * 0.34
    if d < r * 0.42:
        g = math.hypot(x - (c - r * 0.15), y - (c - r * 0.15))
        return (*GLINT, 255) if g < r * 0.1 else (*LENS, 255)
    if d < r * 0.62:
        return (*LENS, 255)
    if d < r:
        return (*RING, 255)
    if math.hypot(x - size * 0.8, y - size * 0.2) < size * 0.06:
        return (*DOT, 255)
    return (*BG, 255)


def render(size, ss=4):
    rows = []
    for y in range(size):
        row = bytearray([0])
        for x in range(size):
            acc = [0, 0, 0, 0]
            for sy in range(ss):
                for sx in range(ss):
                    p = pixel(x + (sx + 0.5) / ss, y + (sy + 0.5) / ss, size)
                    for i in range(4):
                        acc[i] += p[i]
            row.extend(v // (ss * ss) for v in acc)
        rows.append(bytes(row))
    return b"".join(rows)


def png(size):
    def chunk(tag, data):
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data))

    ihdr = struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0)
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr)
            + chunk(b"IDAT", zlib.compress(render(size), 9)) + chunk(b"IEND", b""))


if __name__ == "__main__":
    out = Path(sys.argv[1] if len(sys.argv) > 1 else Path(__file__).resolve().parent.parent)
    for name, size in (("icon.png", 80), ("largeIcon.png", 130)):
        (out / name).write_bytes(png(size))
        print("wrote", out / name)
