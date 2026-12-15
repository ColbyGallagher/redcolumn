#!/usr/bin/env python3
"""
Generates a clean, uniform-A4 Bluebeam Revu visual specimen template PDF.

Every page is A4 (595.28 x 841.89 pt), with:
  - Flattened category header + page labels (/PageLabels)
  - Generous >= 22 pt whitespace between markup cells (well above e2e/visual's 6 pt crop margin)
  - Very light grey (#EDEDED, darkness 18 < compare.ts FAINT=40) cell guides that are visible
    in Bluebeam Revu but invisible to the pixel diff comparator
  - Real selectable PDF text on the Text Markups page
  - Subtle background bars on opacity/blend cells
  - A 1000 mm calibration bar at the bottom of measurement & rotated pages

Usage:
  python scripts/make_bluebeam_template.py [output.pdf]
"""

import sys
from pathlib import Path
import pymupdf

A4_W, A4_H = 595.28, 841.89
MARGIN_X = 28.0
HEADER_Y = 36.0
TOP_Y = 58.0
BOTTOM_Y = 34.0
GAP_X = 22.0
GAP_Y = 18.0
LABEL_H = 14.0

GUIDE_COLOR = (0.93, 0.93, 0.93)      # #EDEDED -> darkness 18 (< 40 FAINT threshold)
HEADER_COLOR = (0.15, 0.15, 0.18)
SUBTITLE_COLOR = (0.45, 0.45, 0.50)
LABEL_COLOR = (0.35, 0.35, 0.40)
TEXT_COLOR = (0.12, 0.12, 0.14)
STRIPE_A = (0.20, 0.35, 0.55)
STRIPE_B = (0.85, 0.88, 0.92)


def cell(cid: str, title: str, *, full_width: bool = False, stripe: bool = False, text: list[str] | None = None):
    return {"id": cid, "title": title, "full_width": full_width, "stripe": stripe, "text": text}


PAGES = [
    {
        "label": "01-Shapes",
        "title": "01 — Basic Shapes, Fills, Opacity & Rotation",
        "subtitle": "Keep each markup inside its white box. Set Subject to the cell ID + name (e.g. '1.01 Rect solid').",
        "cols": 3,
        "rotation": 0,
        "calibrate": False,
        "cells": [
            cell("1.01", "Rect — 1pt red, no fill"),
            cell("1.02", "Rect — 2pt blue, yellow fill"),
            cell("1.03", "Rect — 40% fill opacity", stripe=True),
            cell("1.04", "Rect — 6pt thick border"),
            cell("1.05", "Rect — rotated 25 deg"),
            cell("1.06", "Ellipse — 1pt red, no fill"),
            cell("1.07", "Ellipse — 40% fill opacity", stripe=True),
            cell("1.08", "Ellipse — rotated 30 deg"),
            cell("1.09", "Polygon (5+ pts) — 1pt, no fill"),
            cell("1.10", "Polygon — fill + 50% opacity", stripe=True),
            cell("1.11", "Polygon — concave, 4pt border"),
            cell("1.12", "Polyline (4 segs) — 1.5pt solid"),
            cell("1.13", "Arc (3-pt) — 1.5pt solid"),
            cell("1.14", "Pen (freehand curve) — 2pt"),
            cell("1.15", "Highlighter — 12pt yellow", stripe=True),
        ],
    },
    {
        "label": "02-Hatches",
        "title": "02 — Standard Bluebeam Hatches & Variations",
        "subtitle": "Draw a rectangle (or named shape) using each Revu hatch pattern. 1pt red stroke unless noted.",
        "cols": 3,
        "rotation": 0,
        "calibrate": False,
        "cells": [
            cell("2.01", "Hatch — Brick"),
            cell("2.02", "Hatch — Diagonal Brick"),
            cell("2.03", "Hatch — Horizontal"),
            cell("2.04", "Hatch — Vertical"),
            cell("2.05", "Hatch — Diagonal Down"),
            cell("2.06", "Hatch — Diagonal Up"),
            cell("2.07", "Hatch — Grid"),
            cell("2.08", "Hatch — Weave"),
            cell("2.09", "Hatch — 10% Dots"),
            cell("2.10", "Hatch — 20% Dots"),
            cell("2.11", "Hatch — 30% Dots"),
            cell("2.12", "Ellipse — Diag Up + yellow fill"),
            cell("2.13", "Polygon — Grid + 50% opacity", stripe=True),
            cell("2.14", "Cloud — Diagonal Down"),
            cell("2.15", "Rect — Scaled/colored hatch"),
        ],
    },
    {
        "label": "03-Line-Styles",
        "title": "03 — Line Widths, Dash Patterns & Custom Line Styles",
        "subtitle": "Draw horizontal or slight diagonal lines (~180 pt wide) centered in each cell.",
        "cols": 2,
        "rotation": 0,
        "calibrate": False,
        "cells": [
            cell("3.01", "Line — Solid 0.5pt hairline"),
            cell("3.02", "Line — Solid 4pt thick"),
            cell("3.03", "Line — Dashed (default)"),
            cell("3.04", "Line — Short / Fine Dash"),
            cell("3.05", "Line — Long Dash"),
            cell("3.06", "Line — Dotted"),
            cell("3.07", "Line — Dash-Dot"),
            cell("3.08", "Line — Dash-Dot-Dot"),
            cell("3.09", "Custom Line — Double Line"),
            cell("3.10", "Custom Line — Zigzag / Wave"),
            cell("3.11", "Custom Line — Fence / Railway"),
            cell("3.12", "Custom Line — Gas / Water (text)"),
            cell("3.13", "Rect — Dashed 2pt border"),
            cell("3.14", "Ellipse — Dash-Dot 2pt border"),
            cell("3.15", "Polygon — Custom Line Style"),
            cell("3.16", "Polyline — Dashed 2pt corners"),
        ],
    },
    {
        "label": "04-Arrows-Ends",
        "title": "04 — Line Endings & Arrowheads",
        "subtitle": "Use 1.5pt red stroke (unless noted) so arrow shapes and hollow vs filled heads are clear.",
        "cols": 2,
        "rotation": 0,
        "calibrate": False,
        "cells": [
            cell("4.01", "End — Open Arrow"),
            cell("4.02", "End — Closed Arrow (hollow)"),
            cell("4.03", "End — Closed Arrow (filled)"),
            cell("4.04", "End — Reverse Open Arrow"),
            cell("4.05", "End — Reverse Closed (hollow)"),
            cell("4.06", "End — Reverse Closed (filled)"),
            cell("4.07", "Start Hollow Circle / End Filled Circle"),
            cell("4.08", "Start Hollow Square / End Filled Square"),
            cell("4.09", "Start Hollow Diamond / End Filled Diamond"),
            cell("4.10", "Both Ends — Butt / Tick"),
            cell("4.11", "Both Ends — Slash (architectural)"),
            cell("4.12", "Both Ends — Filled Arrows"),
            cell("4.13", "Thick 4pt Line — Filled Arrow"),
            cell("4.14", "Arrow — Blue stroke, yellow fill"),
            cell("4.15", "Polyline — Arrow start + Circle end"),
            cell("4.16", "Arc — Filled Arrow at end"),
        ],
    },
    {
        "label": "05-Clouds-Callouts",
        "title": "05 — Revision Clouds, Callouts & Cloud+",
        "subtitle": "Leave >= 10 pt margin inside each box so cloud arcs and arrow tips stay inside the cell.",
        "cols": 2,
        "rotation": 0,
        "calibrate": False,
        "cells": [
            cell("5.01", "Cloud (rect) — default arc, 1pt red"),
            cell("5.02", "Cloud (polygon, 5 pts) — default arc"),
            cell("5.03", "Cloud — large arc size"),
            cell("5.04", "Cloud — inverted arcs"),
            cell("5.05", "Cloud — filled + 30% fill opacity", stripe=True),
            cell("5.06", "Cloud — rotated 20 deg"),
            cell("5.07", "Callout — 1 leader, left align, border"),
            cell("5.08", "Callout — 1 leader, multi-line + fill"),
            cell("5.09", "Callout — 2 leaders (multi-leader)"),
            cell("5.10", "Callout — rotated 20 deg"),
            cell("5.11", "Cloud+ — standard cloud + callout"),
            cell("5.12", "Cloud+ — multi-line + fill + 2 leaders"),
        ],
    },
    {
        "label": "06-Text-Notes",
        "title": "06 — Text Boxes, Typewriter, Rich Text, Notes & Icons",
        "subtitle": "Use fictional text only (e.g. 'ALDER PIER', 'BAY 4 ONLY'). No real project names.",
        "cols": 2,
        "rotation": 0,
        "calibrate": False,
        "cells": [
            cell("6.01", "Text Box — no border, 12pt left"),
            cell("6.02", "Text Box — 1pt border, fill, center/mid"),
            cell("6.03", "Text Box — right align, bottom valign"),
            cell("6.04", "Text Box — multi-line auto-wrap"),
            cell("6.05", "Text Box — mixed bold/italic/size/color"),
            cell("6.06", "Text Box — rotated 25 deg"),
            cell("6.07", "Text Box — 18pt bold autosized"),
            cell("6.08", "Typewriter — plain 12pt single line"),
            cell("6.09", "Typewriter — multi-line 10pt blue"),
            cell("6.10", "Note — default comment icon"),
            cell("6.11", "Note — custom icon & color"),
            cell("6.12", "Flag / Pennant label"),
            cell("6.13", "Dimension — non-calibrated text"),
            cell("6.14", "File Attachment — paperclip icon"),
        ],
    },
    {
        "label": "07-Text-Markups",
        "title": "07 — Text Markups on Real PDF Text",
        "subtitle": "Mark the selectable PDF text inside each row. Keep markups on the target words only.",
        "cols": 1,
        "rotation": 0,
        "calibrate": False,
        "cells": [
            cell("7.01", "Text Highlight — single line, yellow", text=[
                "Highlight the middle phrase in this specimen sentence for single-line comparison.",
            ]),
            cell("7.02", "Text Highlight — spanning two lines, green/cyan", text=[
                "Start the two-line highlight near the end of this first specimen line and continue",
                "across the opening words of the second line so multi-quad highlighting is tested.",
            ]),
            cell("7.03", "Underline — single line, blue", text=[
                "Underline the central technical phrase in this line using a standard blue underline.",
            ]),
            cell("7.04", "Underline — spanning two lines, red", text=[
                "Start a red underline near the end of this first sentence line and carry it",
                "through the first several words of the second line underneath.",
            ]),
            cell("7.05", "Strikethrough — single line, red", text=[
                "Strike through the superseded specification clause in the middle of this sentence.",
            ]),
            cell("7.06", "Squiggly — single line, blue/orange", text=[
                "Apply a squiggly review underline across the flagged words in this specimen line.",
            ]),
            cell("7.07", "Replace Text (strikethrough + caret) — single phrase", text=[
                "Use the Replace Text tool on the phrase 'old concrete grade' in this specimen line.",
            ]),
        ],
    },
    {
        "label": "08-Measurements-Linear",
        "title": "08 — Linear, Radial & Angle Measurements (Calibrated)",
        "subtitle": "Calibrate this page using the 1000 mm bar at the bottom before placing measurements.",
        "cols": 2,
        "rotation": 0,
        "calibrate": True,
        "cells": [
            cell("8.01", "Length — default, no label, ext lines"),
            cell("8.02", "Length — custom Label + Value (2 lines)"),
            cell("8.03", "Length — angled ~25 deg"),
            cell("8.04", "Polylength — 3 segs, total only"),
            cell("8.05", "Polylength — 3 segs, Show Segment Values"),
            cell("8.06", "Perimeter — 4-segment path"),
            cell("8.07", "Diameter — across circle"),
            cell("8.08", "Radius — center to rim"),
            cell("8.09", "Angle — acute (~45 deg)"),
            cell("8.10", "Angle — obtuse (~125 deg)"),
        ],
    },
    {
        "label": "09-Measurements-Area-Count",
        "title": "09 — Area, Volume, Sketch-to-Scale & Counts (Calibrated)",
        "subtitle": "Calibrate this page using the 1000 mm bar at the bottom before placing measurements.",
        "cols": 2,
        "rotation": 0,
        "calibrate": True,
        "cells": [
            cell("9.01", "Area — polygon with fill + label"),
            cell("9.02", "Area — hatch + label + segment lengths"),
            cell("9.03", "Area — polygon with cutout (hole)"),
            cell("9.04", "Volume — depth set (cu m)"),
            cell("9.05", "Sketch to Scale — Rectangle (no label)"),
            cell("9.06", "Sketch to Scale — Polygon"),
            cell("9.07", "Sketch to Scale — Ellipse"),
            cell("9.08", "Sketch to Scale — Polyline"),
            cell("9.09", "Count — Checkmark (3 ticks)"),
            cell("9.10", "Count — Circle (3 ticks)"),
            cell("9.11", "Count — Triangle (3 ticks)"),
            cell("9.12", "Count — Custom Symbol (3 ticks)"),
        ],
    },
    {
        "label": "10-Stamps-Images-Legends",
        "title": "10 — Stamps, Images, Snapshots, Blends, Spaces & Legends",
        "subtitle": "Use fictional stamp/image content only. Last two rows are full-width for Space and Legend.",
        "cols": 2,
        "rotation": 0,
        "calibrate": False,
        "cells": [
            cell("10.01", "Stamp — built-in text (APPROVED)"),
            cell("10.02", "Stamp — dynamic (date/user)"),
            cell("10.03", "Stamp — rotated 30 or 90 deg"),
            cell("10.04", "Stamp — 50% opacity", stripe=True),
            cell("10.05", "Image — placed raster PNG/JPG"),
            cell("10.06", "Snapshot — vector snapshot"),
            cell("10.07", "Blend Mode — Multiply shape", stripe=True),
            cell("10.08", "Grouped — rect + arrow + text"),
            cell("10.09", "Space — named polygon space (e.g. 'Zone A')", full_width=True),
            cell("10.10", "Legend — Revu markup legend table", full_width=True),
        ],
    },
]

ROTATION_CELLS = [
    cell("R.01", "Rect — Hatch (Diagonal Up)"),
    cell("R.02", "Cloud — polygon (5 pts)"),
    cell("R.03", "Arrow — dashed + filled head"),
    cell("R.04", "Text Box — bordered, 2 lines"),
    cell("R.05", "Callout — leader + text"),
    cell("R.06", "Length Measurement — with label"),
    cell("R.07", "Area Measurement — fill + label"),
    cell("R.08", "Count — Checkmark (3 ticks)"),
    cell("R.09", "Stamp — built-in text"),
]

for idx, rot in enumerate([90, 180, 270], start=11):
    PAGES.append({
        "label": f"{idx}-Rotated-{rot}",
        "title": f"{idx} — Rotated Page Sampler ({rot} deg)",
        "subtitle": f"Page rotation is {rot} deg. Calibrate to 1000 mm bar, then place the 9 sampler markups.",
        "cols": 3,
        "rotation": rot,
        "calibrate": True,
        "cells": ROTATION_CELLS,
    })


def build_rows(cells: list[dict], cols: int) -> list[list[dict]]:
    rows: list[list[dict]] = []
    current: list[dict] = []
    for c in cells:
        if c["full_width"]:
            if current:
                rows.append(current)
                current = []
            rows.append([c])
        else:
            current.append(c)
            if len(current) == cols:
                rows.append(current)
                current = []
    if current:
        rows.append(current)
    return rows


def draw_page(doc: pymupdf.Document, spec: dict):
    page = doc.new_page(width=A4_W, height=A4_H)
    rot = spec["rotation"]
    if rot:
        page.set_rotation(rot)

    w, h = page.rect.width, page.rect.height
    bottom_reserve = BOTTOM_Y + (28.0 if spec["calibrate"] else 0.0)

    # Header (flattened base content)
    page.insert_text((MARGIN_X, HEADER_Y), spec["title"], fontsize=13, fontname="helv", color=HEADER_COLOR)
    page.insert_text((MARGIN_X, HEADER_Y + 13), spec["subtitle"], fontsize=8, fontname="helv", color=SUBTITLE_COLOR)

    rows = build_rows(spec["cells"], spec["cols"])
    usable_w = w - 2 * MARGIN_X
    usable_h = h - TOP_Y - bottom_reserve
    n_rows = len(rows)
    row_h = (usable_h - GAP_Y * (n_rows - 1)) / n_rows
    box_h = row_h - LABEL_H

    for r_idx, row in enumerate(rows):
        y0 = TOP_Y + r_idx * (row_h + GAP_Y)
        is_full = len(row) == 1 and row[0]["full_width"]
        n_cols = 1 if is_full else spec["cols"]
        col_w = (usable_w - GAP_X * (n_cols - 1)) / n_cols

        for c_idx, item in enumerate(row):
            x0 = MARGIN_X + c_idx * (col_w + GAP_X)
            # Cell label sits above the drawing box
            label_text = f"{item['id']}  {item['title']}"
            page.insert_text((x0, y0 + 10), label_text, fontsize=7.5, fontname="helv", color=LABEL_COLOR)

            # Drawing box: light #EDEDED guide border (darkness 18 < 40 FAINT)
            box = pymupdf.Rect(x0, y0 + LABEL_H, x0 + col_w, y0 + LABEL_H + box_h)
            page.draw_rect(box, color=GUIDE_COLOR, width=0.75, dashes="[3 3] 0")

            # Optional background stripe for opacity / blend / highlighter cells
            if item["stripe"]:
                cx = (box.x0 + box.x1) / 2
                sw = min(22.0, col_w * 0.14)
                s_rect1 = pymupdf.Rect(cx - sw, box.y0 + 10, cx, box.y1 - 10)
                s_rect2 = pymupdf.Rect(cx, box.y0 + 10, cx + sw, box.y1 - 10)
                page.draw_rect(s_rect1, color=None, fill=STRIPE_A)
                page.draw_rect(s_rect2, color=None, fill=STRIPE_B)

            # Optional selectable PDF text for Text Markups page
            if item["text"]:
                ty = box.y0 + box_h * 0.44 if len(item["text"]) == 1 else box.y0 + box_h * 0.36
                for line in item["text"]:
                    page.insert_text((box.x0 + 14, ty), line, fontsize=11, fontname="helv", color=TEXT_COLOR)
                    ty += 18.0

    # Calibration reference bar at the bottom of measurement & rotated pages
    if spec["calibrate"]:
        bar_y = h - 22.0
        bar_w = 141.732  # 50 mm on paper -> calibrate as 1000 mm (1:20)
        x_start = MARGIN_X
        x_end = x_start + bar_w
        page.draw_line((x_start, bar_y), (x_end, bar_y), color=HEADER_COLOR, width=1.0)
        page.draw_line((x_start, bar_y - 4), (x_start, bar_y + 4), color=HEADER_COLOR, width=1.0)
        page.draw_line((x_end, bar_y - 4), (x_end, bar_y + 4), color=HEADER_COLOR, width=1.0)
        page.insert_text(
            (x_end + 10, bar_y + 3),
            "Calibration bar: 1000 mm (1:20) — calibrate page in Revu before placing measurements",
            fontsize=7.5,
            fontname="helv",
            color=SUBTITLE_COLOR,
        )


def main():
    out = Path(sys.argv[1]) if len(sys.argv) > 1 else Path("reference-data/bluebeam-specimen-template.pdf")
    out.parent.mkdir(parents=True, exist_ok=True)
    doc = pymupdf.open()
    for spec in PAGES:
        draw_page(doc, spec)

    # Set PDF Page Labels so each page has its category name in Revu and in future report grouping
    doc.set_page_labels([
        {"startpage": i, "prefix": spec["label"], "style": ""}
        for i, spec in enumerate(PAGES)
    ])

    doc.save(out, deflate=True)
    total_cells = sum(len(p["cells"]) for p in PAGES)
    print(f"Wrote {out} ({len(PAGES)} A4 pages, {total_cells} cells)")


if __name__ == "__main__":
    main()
