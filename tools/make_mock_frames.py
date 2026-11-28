"""Generate mock camera frames for tools/dvr-dev-server.js (macOS: uses sips for JPEG).

python3 tools/make_mock_frames.py
"""
import struct
import subprocess
import tempfile
import zlib
from pathlib import Path

W, H = 640, 360
FRAMES = 6
CHANNELS = 16
FONT = {  # 3x5 digits
    "0": "111101101101111", "1": "010110010010111", "2": "111001111100111", "3": "111001111001111",
    "4": "101101111001001", "5": "111100111001111", "6": "111100111101111", "7": "111001001001001",
    "8": "111101111101111", "9": "111101111001111",
}
PALETTE = [(38, 70, 83), (42, 157, 143), (138, 90, 68), (69, 60, 103), (40, 80, 50), (90, 50, 60)]


def frame(channel, f):
    bg = PALETTE[(channel - 1) % len(PALETTE)]
    px = [[bg] * W for _ in range(H)]
    # moving bar so motion is visible
    bx = int((f / FRAMES) * (W - 80))
    for y in range(H - 40, H - 20):
        for x in range(bx, bx + 80):
            px[y][x] = (240, 240, 240)
    # channel number, scale 18
    text = str(channel)
    s = 18
    x0 = (W - len(text) * 4 * s) // 2
    y0 = (H - 5 * s) // 2 - 20
    for i, ch in enumerate(text):
        bits = FONT[ch]
        for r in range(5):
            for c in range(3):
                if bits[r * 3 + c] == "1":
                    for y in range(y0 + r * s, y0 + (r + 1) * s):
                        for x in range(x0 + i * 4 * s + c * s, x0 + i * 4 * s + (c + 1) * s):
                            px[y][x] = (255, 255, 255)
    raw = b"".join(b"\x00" + bytes(v for p in row for v in p) for row in px)

    def chunk(tag, data):
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data))

    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", W, H, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(raw, 6)) + chunk(b"IEND", b""))


if __name__ == "__main__":
    out = Path(__file__).resolve().parent / "mock-media"
    out.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory() as tmp:
        for ch in range(1, CHANNELS + 1):
            for f in range(FRAMES):
                png = Path(tmp) / f"ch{ch}_f{f}.png"
                png.write_bytes(frame(ch, f))
                subprocess.run(["sips", "-s", "format", "jpeg", "-s", "formatOptions", "60",
                                str(png), "--out", str(out / f"ch{ch}_f{f}.jpg")],
                               check=True, stdout=subprocess.DEVNULL)
    print("wrote", CHANNELS * FRAMES, "frames to", out)
