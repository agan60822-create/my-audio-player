# 生成 PWA 图标（部署构建时运行，仓库不存二进制）
from PIL import Image, ImageDraw
import os
os.makedirs('icons', exist_ok=True)
for size in (192, 512):
    img = Image.new('RGB', (size, size), (31, 41, 55))
    d = ImageDraw.Draw(img); s = size
    d.polygon([(s*0.38, s*0.30), (s*0.38, s*0.70), (s*0.68, s*0.50)], fill=(255, 255, 255))
    for r in (0.30, 0.40):
        d.arc([s*(0.5-r), s*(0.5-r), s*(0.5+r), s*(0.5+r)], start=-50, end=50,
              fill=(96, 165, 250), width=max(2, int(s*0.045)))
    img.save(f'icons/icon-{size}.png')
print('icons ok')
