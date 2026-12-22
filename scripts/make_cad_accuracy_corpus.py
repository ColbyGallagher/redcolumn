"""Build the DWG/DXF measuring accuracy corpus.

    python scripts/make_cad_accuracy_corpus.py [--out DIR]

Writes DXF drawings whose geometry has known real lengths and areas, in several drawing units
and at several scales, to apps/web/test/fixtures/cad/accuracy/ (default), with manifest.json
listing each target: where it lands on the converted page (PDF points, origin bottom-left) and
what it must measure there. apps/web/src/cad/corpus.test.ts converts every drawing, reads the
PDF back the way the viewer does, measures each target and compares it with the manifest.

Each expected value comes from the numbers the drawing is built from, never from the converter.
Page positions come from ezdxf's own model-to-paper transform and the layout's paper setup.

Needs ezdxf (MIT): pip install --user ezdxf==1.4.5. Every drawing is fictional.
"""
import argparse
import json
import math
import os
import subprocess
import sys

if os.environ.get("PYTHONHASHSEED") != "0" and __name__ == "__main__":
    sys.exit(subprocess.call([sys.executable, *sys.argv], env={**os.environ, "PYTHONHASHSEED": "0"}))

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import ezdxf  # noqa: E402
from ezdxf import bbox, units  # noqa: E402
from ezdxf.math import Vec3  # noqa: E402

from make_cad_fixtures import layer, new_doc, replace_default_layouts, viewport  # noqa: E402

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DEFAULT_OUT = os.path.join(ROOT, "apps", "web", "test", "fixtures", "cad", "accuracy")
PT_PER_MM = 72 / 25.4

ezdxf.options.write_fixed_meta_data_for_testing = True

FT = 12.0  # inches per foot


def shoelace(pts):
    return abs(sum(pts[i][0] * pts[(i + 1) % len(pts)][1] - pts[(i + 1) % len(pts)][0] * pts[i][1] for i in range(len(pts)))) / 2


class Sheet:
    """A paper-space layout and where its paper units land on the PDF page."""

    def __init__(self, layout, size, paper_units, margins=(0, 0, 0, 0), offset=(0, 0), rotation=0):
        layout.page_setup(size=size, margins=margins, units=paper_units, offset=offset, rotation=rotation)
        self.layout = layout
        self.name = layout.name
        self.mm_per_unit = 25.4 if paper_units == "inch" else 1.0
        top, right, bottom, left = margins
        self.origin_mm = ((left + offset[0]) * self.mm_per_unit, (bottom + offset[1]) * self.mm_per_unit)
        self.size_mm = (size[0] * self.mm_per_unit, size[1] * self.mm_per_unit)
        self.rotation = rotation
        self.views = []

    def view(self, center, size, view_center, ratio, model_per_paper, **dxf):
        vp = viewport(self.layout, center, size, view_center, ratio, model_per_paper, **dxf)
        self.views.append(vp)
        return vp

    def page_pt(self, paper):
        """Paper-space point to PDF page points: plot origin, then the plot rotation."""
        x = (paper[0] * self.mm_per_unit + self.origin_mm[0]) * PT_PER_MM
        y = (paper[1] * self.mm_per_unit + self.origin_mm[1]) * PT_PER_MM
        w, h = self.size_mm[0] * PT_PER_MM, self.size_mm[1] * PT_PER_MM
        # DXF plot rotation: 1 = 90 degrees counter-clockwise, 2 = upside down, 3 = 90 clockwise.
        return [(x, y), (h - y, x), (w - x, h - y), (y, w - x)][self.rotation]

    def model_pt(self, vp, p):
        q = vp.get_transformation_matrix().transform(Vec3(p[0], p[1], 0))
        return self.page_pt((q.x, q.y))


class Corpus:
    def __init__(self, unit, measurement=None):
        self.doc = new_doc(unit)
        if measurement is not None:
            self.doc.header["$MEASUREMENT"] = measurement
        self.msp = self.doc.modelspace()
        self.targets = []
        self.extra = {}

    def length(self, sheet, vp, a, b, expected, unit, shows=None, ident=None):
        t = {
            "id": ident or "%s %g %s" % (sheet.name, expected, unit),
            "kind": "length",
            "page": sheet.name,
            "points": [list(map(r6, sheet.model_pt(vp, a))), list(map(r6, sheet.model_pt(vp, b)))],
            "expected": expected,
            "unit": unit,
        }
        if shows:
            t["shows"] = shows
        self.targets.append(t)

    def area(self, sheet, vp, pts, expected, unit, ident=None):
        self.targets.append({
            "id": ident or "%s %g sq %s" % (sheet.name, expected, unit),
            "kind": "area",
            "page": sheet.name,
            "points": [list(map(r6, sheet.model_pt(vp, p))) for p in pts],
            "expected": expected,
            "unit": unit,
        })


def r6(v):
    return round(v, 6)


# ---------------------------------------------------------------- inches, architectural scales
def arch_inches():
    """Inches; ARCH D (36 x 24 in) at 1/4" = 1'-0" with a 1" = 1'-0" stair detail; a second sheet
    plotted turned 90 degrees at 1/8" = 1'-0"; blocks (scaled, rotated), hatch with a hole, text,
    a dimension, lineweights and layer names with spaces and accents."""
    c = Corpus(units.IN)
    doc, msp = c.doc, c.msp
    layer(doc, "A-WALL", color=7, lineweight=50)
    layer(doc, "A-ANNO Text", color=3, lineweight=18)
    layer(doc, "A-FLOR-PATT", color=8)
    layer(doc, "Ébauche-é", color=4, lineweight=35)
    layer(doc, "A-DIMS", color=2)
    wall = {"layer": "A-WALL"}

    # A 37'-7 3/16" wall line, a 25'-0" diagonal at 30 degrees, a 12'-6" x 15'-3" room.
    w = 37 * FT + 7 + 3 / 16
    msp.add_line((0, 0), (w, 0), dxfattribs=wall)
    diag = 25 * FT
    d0 = (60.0, 60.0)
    d1 = (d0[0] + diag * math.cos(math.radians(30)), d0[1] + diag * math.sin(math.radians(30)))
    msp.add_line(d0, d1, dxfattribs={"layer": "Ébauche-é"})
    room = [(24.0, 240.0), (24 + 12 * FT + 6, 240.0), (24 + 12 * FT + 6, 240 + 15 * FT + 3), (24.0, 240 + 15 * FT + 3)]
    msp.add_lwpolyline(room, close=True, dxfattribs=wall)
    msp.add_text("ROOM 101", dxfattribs={"layer": "A-ANNO Text", "height": 9, "style": "OpenSans"}).set_placement((60, 300))
    msp.add_text("Ébauche", dxfattribs={"layer": "Ébauche-é", "height": 9, "style": "OpenSans"}).set_placement((60, 330))

    # A 3'-0" door leaf as a block, inserted turned 90 degrees; a 5'-0" x 2'-6" unit drawn at half
    # size (2'-6" x 1'-3") in its block and inserted at scale 2.
    door = doc.blocks.new("DOOR36")
    door.add_line((0, 0), (36, 0))
    door.add_arc((0, 0), 36, 0, 90)
    unit = doc.blocks.new("UNIT-HALF")
    unit.add_lwpolyline([(0, 0), (30, 0), (30, 15), (0, 15)], close=True)
    door_at = (300.0, 240.0)
    msp.add_blockref("DOOR36", door_at, dxfattribs={"layer": "A-WALL", "rotation": 90})
    unit_at = (360.0, 240.0)
    msp.add_blockref("UNIT-HALF", unit_at, dxfattribs={"layer": "A-WALL", "xscale": 2, "yscale": 2})

    # Solid hatch 8'-0" x 6'-0" with a 2'-0" x 2'-0" hole: 44 sf.
    hx, hy = 300.0, 420.0
    h = msp.add_hatch(color=8, dxfattribs={"layer": "A-FLOR-PATT"})
    h.paths.add_polyline_path([(hx, hy), (hx + 96, hy), (hx + 96, hy + 72), (hx, hy + 72)], is_closed=True)
    h.paths.add_polyline_path([(hx + 24, hy + 24), (hx + 48, hy + 24), (hx + 48, hy + 48), (hx + 24, hy + 48)], is_closed=True)

    dim = msp.add_linear_dim(base=(0, -36), p1=(0, 0), p2=(w, 0), dimstyle="EZ_INCH_2_H25", dxfattribs={"layer": "A-DIMS"})
    dim.render()

    # A stair: 7 1/4" risers, 11" treads, far from the plan.
    sx, sy = 2000.0, 0.0
    stair = [(sx, sy)]
    for _ in range(4):
        x, y = stair[-1]
        stair += [(x, y + 7.25), (x + 11, y + 7.25)]
    msp.add_lwpolyline(stair, dxfattribs=wall)

    a101, a102 = replace_default_layouts(doc, ["A-101 FLOOR PLAN", "A-102 ROTATED"])
    s1 = Sheet(a101, (36, 24), "inch")
    s1.layout.add_lwpolyline([(0.5, 0.5), (35.5, 0.5), (35.5, 23.5), (0.5, 23.5)], close=True, dxfattribs={"layer": "A-ANNO Text"})
    plan = s1.view((14, 12), (26, 22), (w / 2, 240.0), 48, 1.0)
    detail = s1.view((31, 12), (8, 10), (sx + 22, sy + 14.5), 12, 1.0)
    s2 = Sheet(a102, (24, 36), "inch", rotation=1)
    turned = s2.view((12, 18), (22, 34), (w / 2, 240.0), 96, 1.0)

    c.length(s1, plan, (0, 0), (w, 0), w, "in", shows="37'-7 3/16\"", ident="wall 37'-7 3/16\" at 1/4\"")
    c.length(s1, plan, d0, d1, diag, "in", shows="25'-0\"", ident="diagonal 25'-0\" at 30 degrees")
    c.area(s1, plan, room, (12 * FT + 6) * (15 * FT + 3), "in", ident="room 12'-6\" x 15'-3\"")
    c.length(s1, plan, door_at, (door_at[0], door_at[1] + 36), 36, "in", shows="3'-0\"", ident="door leaf in a block turned 90 degrees")
    c.length(s1, plan, unit_at, (unit_at[0] + 60, unit_at[1]), 60, "in", shows="5'-0\"", ident="block at scale 2")
    c.length(s1, plan, unit_at, (unit_at[0], unit_at[1] + 30), 30, "in", shows="2'-6\"", ident="block at scale 2, up")
    c.length(s1, detail, stair[0], stair[1], 7.25, "in", shows="0'-7 1/4\"", ident="riser at 1\" = 1'-0\"")
    c.length(s1, detail, stair[1], stair[2], 11, "in", shows="0'-11\"", ident="tread at 1\" = 1'-0\"")
    c.length(s2, turned, (0, 0), (w, 0), w, "in", shows="37'-7 3/16\"", ident="wall on a sheet plotted turned 90 degrees")
    c.area(s2, turned, room, (12 * FT + 6) * (15 * FT + 3), "in", ident="room on the turned sheet")
    c.extra = {
        "units": "in",
        "pages": ["A-101 FLOOR PLAN", "A-102 ROTATED"],
        "scales": {"A-101 FLOOR PLAN": ["1/4\" = 1'-0\"", "1\" = 1'-0\""], "A-102 ROTATED": ["1/8\" = 1'-0\""]},
        "hatches": [{"page": "A-101 FLOOR PLAN", "layer": "A-FLOR-PATT", "expected": 96 * 72 - 24 * 24, "unit": "in"}],
        "lineweights": {"A-WALL": 0.5, "A-ANNO Text": 0.18, "Ébauche-é": 0.35},
        "layers": ["A-WALL", "A-ANNO Text", "A-FLOR-PATT", "Ébauche-é", "A-DIMS"],
        "text": ["ROOM 101", "Ébauche"],
    }
    return c


# ---------------------------------------------------------------- millimetres
def metric_mm():
    """Millimetres; A1 (841 x 594 mm) with printer margins and a plot offset, 1:100 plan and 1:20
    detail; a block scaled unevenly; an L-shaped room."""
    c = Corpus(units.MM)
    doc, msp = c.doc, c.msp
    layer(doc, "WALLS", color=7, lineweight=35)
    layer(doc, "DETAIL", color=1, lineweight=25)
    msp.add_line((0, 0), (12345, 0), dxfattribs={"layer": "WALLS"})
    ell = [(0, 2000), (4200, 2000), (4200, 3800), (2400, 3800), (2400, 5600), (0, 5600)]
    msp.add_lwpolyline(ell, close=True, dxfattribs={"layer": "WALLS"})
    ell_area = 4200 * 1800 + 2400 * 1800
    blk = doc.blocks.new("PANEL")
    blk.add_lwpolyline([(0, 0), (600, 0), (600, 600), (0, 600)], close=True)
    at = (6000.0, 2000.0)
    msp.add_blockref("PANEL", at, dxfattribs={"layer": "WALLS", "xscale": 2, "yscale": 0.5})
    dx, dy = 30000.0, 0.0
    msp.add_line((dx, dy), (dx + 1237.5, dy), dxfattribs={"layer": "DETAIL"})
    msp.add_line((dx, dy), (dx, dy + 862.5), dxfattribs={"layer": "DETAIL"})

    (a1,) = replace_default_layouts(doc, ["S-201"])
    # page_setup margins run top, right, bottom, left.
    s = Sheet(a1, (841, 594), "mm", margins=(5, 5, 6.35, 6.35), offset=(3, 2))
    plan = s.view((300, 280), (560, 520), (6200, 2800), 100, 1.0)
    det = s.view((700, 300), (200, 200), (dx + 600, dy + 450), 20, 1.0)
    c.length(s, plan, (0, 0), (12345, 0), 12345, "mm", shows="12,345 mm", ident="12 345 mm at 1:100")
    c.area(s, plan, ell, ell_area, "mm", ident="L-shaped room 15.12 m2")
    c.length(s, plan, at, (at[0] + 1200, at[1]), 1200, "mm", shows="1,200 mm", ident="block scaled 2 across")
    c.length(s, plan, at, (at[0], at[1] + 300), 300, "mm", shows="300 mm", ident="block scaled 0.5 up")
    c.length(s, det, (dx, dy), (dx + 1237.5, dy), 1237.5, "mm", ident="1237.5 mm at 1:20")
    c.length(s, det, (dx, dy), (dx, dy + 862.5), 862.5, "mm", ident="862.5 mm at 1:20")
    c.extra = {"units": "mm", "pages": ["S-201"], "scales": {"S-201": ["1:100", "1:20"]}, "lineweights": {"WALLS": 0.35, "DETAIL": 0.25}}
    return c


# ---------------------------------------------------------------- metres
def metres_site():
    """Metres; A3 (420 x 297 mm) site plan at 1:500 and a twisted 1:200 enlargement."""
    c = Corpus(units.M)
    doc, msp = c.doc, c.msp
    layer(doc, "C-PROP", color=4)
    layer(doc, "C-BLDG", color=7, lineweight=50)
    msp.add_line((10, 10), (10 + 87.654, 10), dxfattribs={"layer": "C-PROP"})
    lot = [(10, 20), (90, 20), (95, 60), (50, 80), (5, 55)]
    msp.add_lwpolyline(lot, close=True, dxfattribs={"layer": "C-PROP"})
    a = (40.0, 35.0)
    b = (a[0] + 23.456 * math.cos(math.radians(20)), a[1] + 23.456 * math.sin(math.radians(20)))
    msp.add_line(a, b, dxfattribs={"layer": "C-BLDG"})

    (a3,) = replace_default_layouts(doc, ["C-100 SITE"])
    s = Sheet(a3, (420, 297), "mm")
    site = s.view((150, 150), (260, 230), (50, 50), 500, 0.001)
    # A viewport's view centre is in its own (twisted) frame: turn the model point it centres on.
    tw = math.radians(30)
    mc = (51.0, 39.0)
    enl = s.view((345, 150), (120, 120), (mc[0] * math.cos(tw) - mc[1] * math.sin(tw), mc[0] * math.sin(tw) + mc[1] * math.cos(tw)), 200, 0.001, view_twist_angle=30)
    c.length(s, site, (10, 10), (10 + 87.654, 10), 87.654, "m", shows="87.65 m", ident="87.654 m at 1:500")
    c.area(s, site, lot, shoelace(lot), "m", ident="lot pentagon at 1:500")
    c.length(s, enl, a, b, 23.456, "m", shows="23.46 m", ident="23.456 m in a viewport twisted 30 degrees, 1:200")
    c.length(s, site, a, b, 23.456, "m", ident="the same line at 1:500")
    # Where the enlargement would draw the lot and the long line if it were not cut to its frame:
    # nothing may be there to snap to.
    hidden = []
    m = enl.get_transformation_matrix()
    for a0, a1 in [*zip(lot, lot[1:] + lot[:1]), ((10, 10), (10 + 87.654, 10))]:
        for k in range(1, 20):
            p = (a0[0] + (a1[0] - a0[0]) * k / 20, a0[1] + (a1[1] - a0[1]) * k / 20)
            q = m.transform(Vec3(p[0], p[1], 0))
            # Outside the enlargement's frame, inside the site viewport's.
            if (abs(q.x - 345) > 61 or abs(q.y - 150) > 61) and abs(q.x - 150) < 129 and abs(q.y - 150) < 114:
                hidden.append(list(map(r6, s.page_pt((q.x, q.y)))))
    assert len(hidden) >= 10, hidden
    c.extra = {"units": "m", "pages": ["C-100 SITE"], "scales": {"C-100 SITE": ["1:500", "1:200"]}, "hidden": {"C-100 SITE": hidden}}
    return c


# ---------------------------------------------------------------- feet, engineering scales
def feet_civil():
    """Feet; ANSI D (34 x 22 in) at 1" = 20' and 1" = 50'."""
    c = Corpus(units.FT)
    doc, msp = c.doc, c.msp
    layer(doc, "C-PKNG", color=7)
    msp.add_line((0, 0), (312.5, 0), dxfattribs={"layer": "C-PKNG"})
    lot = [(0, 20), (180, 20), (180, 80), (0, 80)]
    msp.add_lwpolyline(lot, close=True, dxfattribs={"layer": "C-PKNG"})
    msp.add_line((0, 100), (0, 100 + 47 + 9 / 16 / 12), dxfattribs={"layer": "C-PKNG"})

    (sh,) = replace_default_layouts(doc, ["C-101"])
    s = Sheet(sh, (34, 22), "inch")
    near = s.view((11, 11), (20, 20), (160, 70), 240, 1 / 12)
    far = s.view((28, 11), (10, 20), (150, 60), 600, 1 / 12)
    c.length(s, near, (0, 0), (312.5, 0), 312.5 * FT, "in", shows="312'-6\"", ident="312'-6\" at 1\" = 20'")
    c.area(s, near, lot, 180 * 60 * FT * FT, "in", ident="parking 180' x 60' at 1\" = 20'")
    c.length(s, near, (0, 100), (0, 100 + 47 + 9 / 16 / 12), 47 * FT + 9 / 16, "in", shows="47'-0 9/16\"", ident="47'-0 9/16\" at 1\" = 20'")
    c.length(s, far, (0, 0), (312.5, 0), 312.5 * FT, "in", shows="312'-6\"", ident="312'-6\" at 1\" = 50'")
    c.extra = {"units": "ft", "pages": ["C-101"], "scales": {"C-101": ["1\" = 20'", "1\" = 50'"]}}
    return c


# ---------------------------------------------------------------- US survey feet
def survey_feet():
    """US survey feet ($INSUNITS 21); ANSI D at 1" = 200'. A 5000-foot line is 1/8" longer in
    survey feet than in international feet, so the unit must be read, not taken for feet."""
    c = Corpus(units.FT)
    doc, msp = c.doc, c.msp
    doc.header["$INSUNITS"] = 21
    layer(doc, "V-ROW", color=7)
    msp.add_line((0, 0), (5000, 0), dxfattribs={"layer": "V-ROW"})
    (sh,) = replace_default_layouts(doc, ["V-101"])
    s = Sheet(sh, (34, 22), "inch")
    vp = s.view((17, 11), (30, 18), (2500, 0), 2400, 1 / 12)
    survey_in = 5000 * 1200 / 3937 / 0.0254  # 5000 US survey feet in inches
    c.length(s, vp, (0, 0), (5000, 0), survey_in, "in", ident="5000 US survey feet at 1\" = 200'")
    c.extra = {"units": "us survey ft", "pages": ["V-101"], "scales": {"V-101": ["1\" = 200'"]}}
    return c


# ---------------------------------------------------------------- centimetres, model space only
def cm_model():
    """Centimetres, model space only (no layouts): one page around the model at a fitted scale."""
    c = Corpus(units.CM)
    doc, msp = c.doc, c.msp
    layer(doc, "MOBILIER", color=7)
    msp.add_line((0, 0), (523.4, 0), dxfattribs={"layer": "MOBILIER"})
    msp.add_lwpolyline([(0, 50), (380, 50), (380, 320), (0, 320)], close=True, dxfattribs={"layer": "MOBILIER"})
    c.model = [
        {"kind": "length", "id": "523.4 cm in model space", "model": [[0, 0], [523.4, 0]], "expected": 5234, "unit": "mm", "shows": "523.4 cm"},
        {"kind": "area", "id": "380 x 270 cm in model space", "model": [[0, 50], [380, 50], [380, 320], [0, 320]], "expected": 3800 * 2700, "unit": "mm"},
    ]
    c.extra = {"units": "cm", "pages": ["Model"]}
    return c


# ---------------------------------------------------------------- unitless
def unitless():
    """No $INSUNITS: the person picks the unit. Converted as inches and as feet."""
    c = Corpus(units.IN, measurement=0)
    doc, msp = c.doc, c.msp
    doc.header["$INSUNITS"] = 0
    layer(doc, "PLAN", color=7)
    msp.add_line((0, 0), (240, 0), dxfattribs={"layer": "PLAN"})
    msp.add_line((0, 10), (0, 106.5), dxfattribs={"layer": "PLAN"})
    c.model = [
        {"kind": "length", "id": "240 units as inches", "convert": {"units": 1}, "model": [[0, 0], [240, 0]], "expected": 240, "unit": "in", "shows": "20'-0\""},
        {"kind": "length", "id": "96.5 units as inches", "convert": {"units": 1}, "model": [[0, 10], [0, 106.5]], "expected": 96.5, "unit": "in", "shows": "8'-0 1/2\""},
        {"kind": "length", "id": "240 units as feet", "convert": {"units": 2}, "model": [[0, 0], [240, 0]], "expected": 240 * FT, "unit": "in", "shows": "240'-0\""},
    ]
    c.extra = {"units": "none", "pages": ["Model"]}
    return c


# ---------------------------------------------------------------- one of each entity type
def entities():
    """Feet; ANSI B (17 x 11 in) at 1/8" = 1'-0": one entity of each kind, each measured between
    points the measure tools snap to (ends, vertices, quadrant points)."""
    c = Corpus(units.FT)
    doc, msp = c.doc, c.msp
    layer(doc, "E", color=7)
    e = {"layer": "E"}
    t = []  # (entity, a, b, expected feet, shows)

    msp.add_line((0, 0), (10, 0), dxfattribs=e)
    t.append(("LINE", (0, 0), (10, 0), 10, "10'-0\""))
    # A polyline with a half-circle bulge between its first two vertices, then a straight run.
    msp.add_lwpolyline([(0, 10, 1), (6, 10, 0), (6, 16.25, 0)], format="xyb", dxfattribs=e)
    t.append(("LWPOLYLINE bulge chord", (0, 10), (6, 10), 6, "6'-0\""))
    t.append(("LWPOLYLINE straight", (6, 10), (6, 16.25), 6.25, "6'-3\""))
    msp.add_polyline2d([(20, 0), (27.5, 0), (27.5, 4)], dxfattribs=e)
    t.append(("POLYLINE", (20, 0), (27.5, 0), 7.5, "7'-6\""))
    msp.add_circle((40, 5), 4, dxfattribs=e)
    t.append(("CIRCLE diameter", (36, 5), (44, 5), 8, "8'-0\""))
    a0, a1 = math.radians(30), math.radians(120)
    msp.add_arc((55, 0), 5, 30, 120, dxfattribs=e)
    t.append(("ARC chord", (55 + 5 * math.cos(a0), 5 * math.sin(a0)), (55 + 5 * math.cos(a1), 5 * math.sin(a1)), 2 * 5 * math.sin(math.radians(45)), None))
    msp.add_ellipse((70, 20), major_axis=(6, 0), ratio=0.5, dxfattribs=e)
    t.append(("ELLIPSE major axis", (64, 20), (76, 20), 12, "12'-0\""))
    t.append(("ELLIPSE minor axis", (70, 17), (70, 23), 6, "6'-0\""))
    msp.add_spline([(0, 30), (4, 34), (8, 30), (12, 34)], dxfattribs=e)
    t.append(("SPLINE ends", (0, 30), (12, 34), math.hypot(12, 4), None))
    msp.add_solid([(20, 30), (23, 30), (20, 33), (23, 33)], dxfattribs=e)
    t.append(("SOLID side", (20, 30), (23, 30), 3, "3'-0\""))
    sq = doc.blocks.new("SQ1")
    sq.add_lwpolyline([(0, 0), (1, 0), (1, 1), (0, 1)], close=True)
    grid = msp.add_blockref("SQ1", (30, 30), dxfattribs=e)
    grid.grid(size=(2, 3), spacing=(4, 3))  # 2 rows 4' apart, 3 columns 3' apart
    t.append(("MINSERT row spacing", (30, 30), (30, 34), 4, "4'-0\""))
    t.append(("MINSERT column spacing", (30, 30), (33, 30), 3, "3'-0\""))
    bar = doc.blocks.new("BAR")
    bar.add_line((0, 0), (2.5, 0))
    msp.add_blockref("BAR", (50, 30), dxfattribs={**e, "xscale": -1})
    t.append(("INSERT mirrored", (47.5, 30), (50, 30), 2.5, "2'-6\""))
    msp.add_leader([(60, 30), (64, 33), (70, 33)], dxfattribs=e)
    t.append(("LEADER landing", (64, 33), (70, 33), 6, "6'-0\""))
    msp.add_text("TEXT ÄÖÜ 1/2\"", dxfattribs={"layer": "E", "height": 1, "style": "OpenSans"}).set_placement((0, 40))
    msp.add_mtext("MTEXT first\\Psecond 50%", dxfattribs={"layer": "E", "char_height": 1, "width": 20}).set_location((20, 42))

    (sh,) = replace_default_layouts(doc, ["E-101"])
    s = Sheet(sh, (17, 11), "inch")
    vp = s.view((8.5, 5.5), (15, 9), (40, 21), 96, 1 / 12)
    for name, a, b, ft, shows in t:
        c.length(s, vp, a, b, ft * FT, "in", shows=shows, ident=name)
    c.extra = {"units": "ft", "pages": ["E-101"], "scales": {"E-101": ["1/8\" = 1'-0\""]}, "text": ["TEXT ÄÖÜ 1/2\"", "MTEXT first", "second 50%"]}
    return c


CORPUS = {
    "entities": entities,
    "arch-in": arch_inches,
    "metric-mm": metric_mm,
    "metres-site": metres_site,
    "feet-civil": feet_civil,
    "survey-ft": survey_feet,
    "cm-model": cm_model,
    "unitless": unitless,
}


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--out", default=DEFAULT_OUT)
    args = ap.parse_args()
    os.makedirs(args.out, exist_ok=True)
    manifest = {"generator": "scripts/make_cad_accuracy_corpus.py", "ezdxf": ezdxf.__version__, "tolerance": {"length": "1/16 in", "lengthMeters": 0.0254 / 16}, "drawings": {}}
    for name, build in CORPUS.items():
        c = build()
        c.doc.saveas(os.path.join(args.out, name + ".dxf"))
        entry = dict(c.extra)
        if c.targets:
            entry["targets"] = c.targets
        if getattr(c, "model", None):
            # A model-space page spans the model's extents: the test places model points with them.
            box = bbox.extents(c.msp, fast=False)
            entry["extents"] = [r6(v) for v in (box.extmin.x, box.extmin.y, box.extmax.x, box.extmax.y)]
            entry["modelTargets"] = c.model
        manifest["drawings"][name] = entry
        print("wrote %s.dxf" % name)
    with open(os.path.join(args.out, "manifest.json"), "w", encoding="utf-8", newline="\n") as f:
        json.dump(manifest, f, indent=2, ensure_ascii=False)
        f.write("\n")


if __name__ == "__main__":
    main()
