import subprocess, sys, os
from pathlib import Path
from PIL import Image
O = sys.argv[1]
CHROME = r"C:\Program Files\Google\Chrome\Application\chrome.exe"
BG = "#F6F2EC"; INK = "#2B2725"; GROUND = "#E6DCCF"
def svg(face=True, sparks=True, vb="22 -8 200 250"):
    s = f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="{vb}" style="display:block;width:100%;height:100%">'
    s += f'<g fill="none" stroke="{INK}" stroke-linecap="round" stroke-linejoin="round"><path d="M100 172 H84 Q46 172 46 138 V102" stroke-width="40"/><path d="M140 182 H164 Q200 182 200 152 V124" stroke-width="36"/></g>'
    s += f'<path fill="{INK}" d="M72 72 A50 50 0 0 1 172 72 C172 140 160 190 157 228 Q156 238 146 238 H98 Q88 238 87 228 C84 190 72 140 72 72 Z"/>'
    if face: s += f'<g fill="none" stroke="{BG}" stroke-width="6" stroke-linecap="round"><path d="M100 91 Q110 80 120 91"/><path d="M136 87 Q146 76 156 87"/></g>'
    if sparks: s += f'<g fill="none" stroke="{INK}" stroke-width="5.5" stroke-linecap="round"><path d="M171 13 L179 1"/><path d="M182 25 L196 15"/><path d="M188 37 L204 34"/></g>'
    return s + '</svg>'
open(os.path.join(O, 'eve-mascot.svg'), 'w').write(svg().replace('style="display:block;width:100%;height:100%"', 'width="400" height="500"'))
def page(w, h, body, bg=BG):
    return f'<!doctype html><html><head><meta charset="utf-8"><style>html,body{{margin:0;background:#888}}#a{{position:absolute;left:0;top:0;width:{w}px;height:{h}px;background:{bg};overflow:hidden}}</style></head><body><div id="a">{body}</div></body></html>'
def mascot_box(x, y, h, ground=True):
    w = h * 0.8
    g = f'<div style="position:absolute;left:{x + w*0.12}px;top:{y + h*0.952 - h*0.035}px;width:{w*0.8}px;height:{h*0.07}px;border-radius:50%;background:{GROUND}"></div>' if ground else ''
    return g + f'<div style="position:absolute;left:{x}px;top:{y}px;width:{w}px;height:{h}px">{svg()}</div>'
assets = {
  # MUI2 welcome/finish sidebar (assisted installer or custom page), logical 164x314
  'installerSidebar': (164, 314, mascot_box(164/2 - 118*0.8/2, 86, 118)),
  'uninstallerSidebar': (164, 314, mascot_box(164/2 - 118*0.8/2, 86, 118)),
  # MUI2 header image (assisted installer), logical 150x57, mascot on the right
  'installerHeader': (150, 57, mascot_box(150 - 50*0.8 - 8, 3, 50, ground=False)),
  # Hero for a custom one-click progress page (nsDialogs/skinned), logical 240x300
  'installerHero': (240, 300, mascot_box(240/2 - 250*0.8/2 + 6, 10, 250)),
}
tmp = os.path.join(O, 'src')
for name, (w, h, body) in assets.items():
    html = os.path.join(tmp, f'{name}.html'); open(html, 'w').write(page(w, h, body))
    for scale, tag in ((1, '100'), (1.5, '150'), (2, '200')):
        png = os.path.join(tmp, f'{name}@{tag}.png')
        subprocess.run([CHROME, '--headless=new', '--disable-gpu', '--hide-scrollbars', '--user-data-dir='+os.path.join(tmp,'prof'), '--window-size=800,600', f'--force-device-scale-factor={scale}', f'--screenshot={png}', Path(html).as_uri()], capture_output=True)
        im = Image.open(png).convert('RGB').crop((0, 0, round(w*scale), round(h*scale)))
        im.save(os.path.join(O, f'{name}-{tag}.bmp'))  # 24-bit BMP, no alpha (NSIS requirement)
        if name == 'installerHero': im.save(os.path.join(O, f'{name}-{tag}.png'))
# installerHeaderIcon (the only branding hook one-click uses): face kept from 32 px up
sizes = [16, 20, 24, 32, 40, 48, 64, 128, 256]
frames = []
for s in sizes:
    face = s >= 32
    vb = '22 -8 200 250' if s >= 48 else '22 16 200 226'
    html = os.path.join(tmp, f'ico{s}.html')
    open(html, 'w').write(f'<!doctype html><html><head><style>html,body{{margin:0;background:transparent}}#a{{position:absolute;left:0;top:0;width:{s}px;height:{s}px;display:flex;justify-content:center}}#a>div{{height:{s}px;width:{s*0.8 if s>=48 else s*200/226}px}}</style></head><body><div id="a"><div>{svg(face=face, sparks=s >= 48, vb=vb)}</div></div></body></html>')
    png = os.path.join(tmp, f'ico{s}.png')
    subprocess.run([CHROME, '--headless=new', '--disable-gpu', '--hide-scrollbars', '--default-background-color=00000000', '--user-data-dir='+os.path.join(tmp,'prof'), '--window-size=800,600', '--force-device-scale-factor=1', f'--screenshot={png}', Path(html).as_uri()], capture_output=True)
    frames.append(Image.open(png).convert('RGBA').crop((0, 0, s, s)))
frames[-1].save(os.path.join(O, 'installerHeaderIcon.ico'), sizes=[(s, s) for s in sizes], append_images=frames[:-1])
print('done')
