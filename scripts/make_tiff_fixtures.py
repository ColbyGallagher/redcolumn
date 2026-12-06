"""Build the TIFF fixtures for opening TIFF scans as PDFs (issue #537).

    python scripts/make_tiff_fixtures.py [--out DIR]

Writes small fictional scans to apps/web/test/fixtures/tiff/ (default) with Pillow, which writes
TIFF through libtiff: an encoder independent of the one redcolumn ships (apps/web/src/documents/tiff.ts),
so the reader and the converter are checked against files they did not produce.

  sheet-g4-2page-200dpi.tif   two black and white pages, CCITT Group 4, several strips each, 200 dpi
  scan-g4-1strip-300dpi.tif   one black and white page, CCITT Group 4, a single strip (a PDF can embed it as it is), 300 dpi
  plan-lzw-predictor.tif      colour, LZW with the horizontal predictor, 150 dpi
  detail-packbits-grey.tif    greyscale, PackBits, 300 dpi

Needs Pillow: pip install pillow  (a dev tool, not a repository dependency). Every sheet is fictional.
"""
import argparse
import os

from PIL import Image, ImageDraw

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DEFAULT_OUT = os.path.join(ROOT, "apps", "web", "test", "fixtures", "tiff")
ROWS_PER_STRIP = 278
PREDICTOR = 317


def sheet(width, height, title_lines, diagonal):
    """A black and white sheet: border, title block and a few lines."""
    im = Image.new("1", (width, height), 1)
    d = ImageDraw.Draw(im)
    d.rectangle([20, 20, width - 21, height - 21], outline=0, width=4)
    d.rectangle([width - 360, height - 140, width - 21, height - 21], outline=0, width=2)
    for i in range(title_lines):
        y = height - 120 + i * 30
        d.line([width - 340, y, width - 40, y], fill=0, width=2)
    d.line([80, 120, width - 80, 120], fill=0, width=3)
    d.line([80, 120, 80, height - 200], fill=0, width=3)
    d.rectangle([160, 200, 520, 420], outline=0, width=3)
    d.ellipse([600, 220, 800, 420], outline=0, width=3)
    if diagonal:
        d.line([80, height - 200, width - 80, 120], fill=0, width=2)
    return im


def write(out):
    os.makedirs(out, exist_ok=True)

    # Two pages, several strips each (libtiff's RowsPerStrip), so the converter must decode and rejoin them.
    a = sheet(1000, 700, 3, False)
    b = sheet(1000, 700, 4, True)
    a.save(
        os.path.join(out, "sheet-g4-2page-200dpi.tif"),
        save_all=True,
        append_images=[b],
        compression="group4",
        dpi=(200, 200),
        tiffinfo={ROWS_PER_STRIP: 100},
    )

    # One strip, so the converter can hand the fax data to the PDF unchanged. Pillow writes it BlackIsZero,
    # whose black runs are white pixels: the case a PDF needs BlackIs1 for.
    sheet(800, 600, 2, True).save(os.path.join(out, "scan-g4-1strip-300dpi.tif"), compression="group4", dpi=(300, 300))

    # Colour with a smooth gradient and flat blocks.
    rgb = Image.new("RGB", (300, 200))
    px = rgb.load()
    for y in range(200):
        for x in range(300):
            px[x, y] = (x * 255 // 299, y * 255 // 199, 128)
    d = ImageDraw.Draw(rgb)
    d.rectangle([40, 40, 140, 100], fill=(200, 30, 30))
    d.rectangle([160, 90, 260, 170], fill=(30, 60, 200))
    rgb.save(os.path.join(out, "plan-lzw-predictor.tif"), compression="tiff_lzw", dpi=(150, 150), tiffinfo={PREDICTOR: 2})

    # Greyscale with flat areas (PackBits shortens runs).
    grey = Image.new("L", (240, 160), 255)
    d = ImageDraw.Draw(grey)
    d.rectangle([20, 20, 120, 80], fill=0)
    d.rectangle([100, 60, 200, 140], fill=128)
    d.line([0, 150, 239, 10], fill=40, width=3)
    grey.save(os.path.join(out, "detail-packbits-grey.tif"), compression="packbits", dpi=(300, 300))


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default=DEFAULT_OUT)
    write(ap.parse_args().out)
