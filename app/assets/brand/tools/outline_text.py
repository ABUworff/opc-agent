# -*- coding: utf-8 -*-
"""把字标文本转成 SVG path（矢量轮廓），避免最终 SVG 依赖系统字体。
用法：python outline_text.py > out.json
"""
import json
import os
import sys
from fontTools.ttLib import TTFont
from fontTools.pens.svgPathPen import SVGPathPen

YAHEI = r"C:\Windows\Fonts\msyhbd.ttc"
KAITI = r"C:\Windows\Fonts\STKAITI.TTF"
# 注意：Windows 的 GOTHIC.TTF 是 Century Gothic（几何无衬线），不是黑体字；
# 真黑体字本机没有，用 app/assets/brand/fonts 下的开源 OFL 字体。
CENTURY_GOTHIC = r"C:\Windows\Fonts\GOTHIC.TTF"
CENTURY_SERIF = r"C:\Windows\Fonts\CENTURY.TTF"
FRANKLIN = r"C:\Windows\Fonts\framd.ttf"
FONT_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'fonts')
PIRATA = os.path.join(FONT_DIR, 'PirataOne-Regular.ttf')
UNIFRAKTUR = os.path.join(FONT_DIR, 'UnifrakturCook-Bold.ttf')
GERMANIA = os.path.join(FONT_DIR, 'GermaniaOne-Regular.ttf')
SEGOE_BOLD = r"C:\Windows\Fonts\segoeuib.ttf"
SEGOE_SB = r"C:\Windows\Fonts\seguisb.ttf"


def build(font_path, font_number, text, size, letter_spacing):
    font = TTFont(font_path, fontNumber=font_number)
    upem = font["head"].unitsPerEm
    scale = size / float(upem)
    cmap = font.getBestCmap()
    glyphset = font.getGlyphSet()
    paths = []
    pen_x = 0.0
    for ch in text:
        gname = cmap.get(ord(ch))
        if gname is None:
            pen_x += size * 0.5
            continue
        spen = SVGPathPen(glyphset)
        glyphset[gname].draw(spen)
        d = spen.getCommands()
        if d:
            paths.append({"d": d, "x": round(pen_x, 3)})
        pen_x += glyphset[gname].width * scale + letter_spacing
    total = pen_x - letter_spacing
    return {"paths": paths, "scale": scale, "width": round(total, 3), "size": size}


def x_height_ratio(font):
    upem = font['head'].unitsPerEm
    if 'glyf' in font and 'x' in font['glyf']:
        g = font['glyf']['x']
        if g.numberOfContours != 0:
            return float(g.yMax - g.yMin) / upem
    return 0.5


def cap_ratio(font):
    upem = font['head'].unitsPerEm
    if 'glyf' in font and 'O' in font['glyf']:
        g = font['glyf']['O']
        if g.numberOfContours != 0:
            return float(g.yMax - g.yMin) / upem
    return 0.7


def build_cap(font_path, font_number, text, target_cap, letter_spacing):
    font = TTFont(font_path, fontNumber=font_number)
    size = target_cap / cap_ratio(font)
    return build(font_path, font_number, text, size, letter_spacing)


def build_scaled(font_path, font_number, text, target_x_height, letter_spacing):
    font = TTFont(font_path, fontNumber=font_number)
    size = target_x_height / x_height_ratio(font)
    return build(font_path, font_number, text, size, letter_spacing)


data = {
    "opc": build(SEGOE_BOLD, 0, "OPC", 118, 6),
    "cn": build(YAHEI, 0, "一人公司", 62, 2),
    "en": build(SEGOE_SB, 0, "agent", 92, 0.5),
    "cn_kai": build(KAITI, 0, "一人公司", 62, 2),
    "en_cgothic": build_scaled(CENTURY_GOTHIC, 0, "agent", 48, 0),
    "en_century": build_scaled(CENTURY_SERIF, 0, "agent", 48, 0),
    "en_fg": build_scaled(FRANKLIN, 0, "agent", 48, 0),
    "en_pirata": build_scaled(PIRATA, 0, "agent", 46, 0),
    "en_uni": build_scaled(UNIFRAKTUR, 0, "agent", 46, 0),
    "en_ger": build_scaled(GERMANIA, 0, "agent", 46, 0),
    "own": build_cap(PIRATA, 0, "OWNER", 104, 2),
}
out_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "outline.json")
with open(out_path, "w", encoding="utf-8") as fh:
    json.dump(data, fh, ensure_ascii=False)
print("outline ->", out_path)
