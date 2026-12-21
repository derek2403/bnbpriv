"""Build Snap Script from the SIL OFL Lobster-Regular.ttf in google/fonts/ofl/lobster.
Usage: python build.py path/to/Lobster-Regular.ttf (requires fonttools).
"""
from pathlib import Path
import sys

from fontTools.pens.basePen import BasePen
from fontTools.pens.ttGlyphPen import TTGlyphPen
from fontTools.ttLib import TTFont


class GridPen(BasePen):
    # Sample the slanted outline, then fill the nonzero winding spans on a grid.
    def __init__(self, glyphs):
        super().__init__(glyphs)
        self.edges = []

    def _moveTo(self, point):
        self.first = self.last = point

    def _lineTo(self, point):
        x, y = self.last
        u, v = point
        if y != v:
            self.edges.append((x + 0.18*y, y, u + 0.18*v, v))
        self.last = point

    def _qCurveToOne(self, control, end):
        start = self.last
        for i in range(1, 13):
            t = i / 12
            self._lineTo(tuple((1-t)**2*a + 2*(1-t)*t*b + t*t*c
                               for a, b, c in zip(start, control, end)))

    def _closePath(self):
        self._lineTo(self.first)

    def raster(self, step=40):
        pen = TTGlyphPen(None)
        for bottom in range(-600, 1400, step):
            y = bottom + step/2
            hits = sorted((round((x + (y-a)*(u-x)/(b-a))/step)*step, 1 if b>a else -1)
                          for x,a,u,b in self.edges if min(a,b)<=y<max(a,b))
            winding = 0
            for x, sign in hits:
                if winding == 0:
                    left = x
                winding += sign
                if winding == 0 and left < x:
                    left -= 10
                    x += 10
                    pen.moveTo((left,bottom))
                    pen.lineTo((left,bottom+step))
                    pen.lineTo((x,bottom+step))
                    pen.lineTo((x,bottom))
                    pen.closePath()
        return pen.glyph()


font = TTFont(sys.argv[1])
glyphs = font.getGlyphSet()
converted = {}
for name in font.getGlyphOrder():
    pen = GridPen(glyphs)
    glyphs[name].draw(pen)
    converted[name] = pen.raster()
for name, glyph in converted.items():
    font["glyf"][name] = glyph
    glyph.recalcBounds(font["glyf"])
    font["hmtx"][name] = (font["hmtx"][name][0], glyph.xMin)
for table in ("DSIG", "fpgm", "prep", "cvt "):
    if table in font:
        del font[table]
names = font["name"]
for key, value in {1:"Snap Script", 2:"Regular", 3:"SnapScript-Regular-1.0", 4:"Snap Script Regular",
                   5:"Version 1.000", 6:"SnapScript-Regular", 16:"Snap Script", 17:"Regular"}.items():
    names.removeNames(nameID=key)
    names.setName(value, key, 3, 1, 0x409)
names.removeNames(nameID=7)
font.flavor = "woff"
font.save(Path(__file__).with_name("snap-script.woff"))
