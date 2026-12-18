#!/usr/bin/env python3
# 生成占位图标：蓝色圆角方块 + 白色书签图形。
# 为何用纯标准库手写 PNG：不依赖 Pillow，任何环境都能跑；图标仅占位，后续可替换。
import zlib
import struct
import os


def chunk(typ, data):
    c = struct.pack('>I', len(data)) + typ + data
    c += struct.pack('>I', zlib.crc32(typ + data) & 0xFFFFFFFF)
    return c


def rounded_rect(px, py, size, r):
    if px < r and py < r:
        return (px - r) ** 2 + (py - r) ** 2 <= r * r
    if px > size - r and py < r:
        return (px - (size - r)) ** 2 + (py - r) ** 2 <= r * r
    if px < r and py > size - r:
        return (px - r) ** 2 + (py - (size - r)) ** 2 <= r * r
    if px > size - r and py > size - r:
        return (px - (size - r)) ** 2 + (py - (size - r)) ** 2 <= r * r
    return True


def render(size):
    bg = (37, 99, 235, 255)      # #2563eb
    fg = (255, 255, 255, 255)
    r = size * 0.22
    cx = size / 2
    y_top = size * 0.20
    y_tip = size * 0.82
    half_w = size * 0.17
    tri_h = size * 0.20           # 底部尖角高度
    rows = []
    for y in range(size):
        row = []
        for x in range(size):
            px, py = x + 0.5, y + 0.5
            if not rounded_rect(px, py, size, r):
                row.append((0, 0, 0, 0))  # 圆角外透明
                continue
            if y_top <= py <= y_tip:
                if py <= y_tip - tri_h:
                    if abs(px - cx) <= half_w:
                        row.append(fg)
                        continue
                else:
                    w = half_w * (y_tip - py) / tri_h
                    if abs(px - cx) <= w:
                        row.append(fg)
                        continue
            row.append(bg)
        rows.append(row)
    return rows


def make_png(size):
    rows = render(size)
    sig = b'\x89PNG\r\n\x1a\n'
    ihdr = struct.pack('>IIBBBBB', size, size, 8, 6, 0, 0, 0)  # 8-bit RGBA
    raw = b''.join(
        b'\x00' + b''.join(struct.pack('BBBB', *px) for px in row)
        for row in rows
    )
    return sig + chunk(b'IHDR', ihdr) + chunk(b'IDAT', zlib.compress(raw, 9)) + chunk(b'IEND', b'')


def main():
    out_dir = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'icons')
    os.makedirs(out_dir, exist_ok=True)
    for s in (16, 32, 48, 128):
        path = os.path.join(out_dir, 'icon%d.png' % s)
        with open(path, 'wb') as f:
            f.write(make_png(s))
    print('icons generated in', os.path.abspath(out_dir))


if __name__ == '__main__':
    main()
