"""Render the installer hero bitmaps from the mascot SVG.

Usage: python make.py OUTPUT_DIR   (needs Chrome and Pillow)
Writes installerHero-{100,150,200}.bmp (24-bit, as NSIS needs) to OUTPUT_DIR.
"""
import os
import subprocess
import sys
from pathlib import Path

from PIL import Image

OUT = os.path.abspath(sys.argv[1])
CHROME = r"C:\Program Files\Google\Chrome\Application\chrome.exe"
BG, GROUND = "#F6F2EC", "#E6DCCF"
SVG = (Path(__file__).with_name("eve-mascot.svg").read_text(encoding="utf-8")
       .replace('width="400" height="500"', 'style="display:block;width:100%;height:100%"'))

W, H = 240, 300  # logical size at 100%
M = 250  # mascot box height
x, y, w = W / 2 - M * 0.4 + 6, 10, M * 0.8
body = (
    f'<div style="position:absolute;left:{x + w * 0.12}px;top:{y + M * 0.917}px;width:{w * 0.8}px;'
    f'height:{M * 0.07}px;border-radius:50%;background:{GROUND}"></div>'
    f'<div style="position:absolute;left:{x}px;top:{y}px;width:{w}px;height:{M}px">{SVG}</div>'
)
html = os.path.join(OUT, "installerHero.html")
Path(html).write_text(
    f'<!doctype html><html><head><style>html,body{{margin:0}}#a{{position:absolute;left:0;top:0;'
    f'width:{W}px;height:{H}px;background:{BG};overflow:hidden}}</style></head>'
    f'<body><div id="a">{body}</div></body></html>',
    encoding="utf-8",
)
for scale, tag in ((1, "100"), (1.5, "150"), (2, "200")):
    png = os.path.join(OUT, f"installerHero@{tag}.png")
    subprocess.run([CHROME, "--headless=new", "--disable-gpu", "--hide-scrollbars",
                    "--user-data-dir=" + os.path.join(OUT, "profile"), "--window-size=800,600",
                    f"--force-device-scale-factor={scale}", f"--screenshot={png}", Path(html).as_uri()],
                   capture_output=True, check=True)
    image = Image.open(png).convert("RGB").crop((0, 0, round(W * scale), round(H * scale)))
    image.save(os.path.join(OUT, f"installerHero-{tag}.bmp"))
