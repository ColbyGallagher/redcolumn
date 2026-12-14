// Writes the PDFs the end-to-end tests open. Everything is drawn at known positions so the tests
// can assert exact results: a 100 pt calibration bar marked 10'-0", a 200 x 100 pt room, five
// copies of one symbol and known words to search for. Coordinates below are page points from the
// top-left, as the app reports them; pdf-lib's origin is the bottom-left, so `y` is flipped.
//
//   node fixtures/make-fixtures.mjs     (pnpm --filter @nb/e2e fixtures)
//
// The output is committed; rerun after changing this file and commit the PDFs and expected.json.
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import { PDFDocument, PDFHexString, PDFName, PDFString, StandardFonts, degrees, rgb } from 'pdf-lib';

const here = dirname(fileURLToPath(import.meta.url));
const W = 1224; // 17 x 11 in
const H = 792;
const black = rgb(0, 0, 0);
const white = rgb(1, 1, 1);

/** Where things are on plan.pdf, shared with the specs through expected.json. */
const expected = {
  page: { width: W, height: H },
  /** 100 pt is 10 feet. */
  calibration: { from: [100, 700], to: [200, 700], feet: 10 },
  room: { x: 300, y: 200, w: 200, h: 100 },
  /** plan-shifted.pdf: sheet 1 of plan.pdf alone, plotted this far right and down. */
  shifted: [24, 16],
  symbols: [
    [700, 200],
    [760, 200],
    [820, 200],
    [700, 300],
    [760, 300],
  ],
  symbolRadius: 6,
  search: {
    /** Each phrase, its number of hits and the page (0-based) of the first. */
    'DOOR SCHEDULE': { hits: 1, firstPage: 1 },
    DOOR: { hits: 6, firstPage: 0 },
    'GENERAL NOTES': { hits: 1, firstPage: 2 },
  },
  pageCount: 3,
  /**
   * paper.pdf: sheets drawn for A1 at 1:100 with the scale stated in the title block: one saved
   * at A1, one shrunk to A3 (so it measures at half the stated scale), one not to scale, and one
   * shrunk to A3 whose title block does not say it was for A1, so only its scale bar shows it is
   * wrong; then a sheet of details AS SHOWN, each detail a box with its title and scale under it,
   * inside a frame with the title block in a strip down the right. Sizes are landscape page points;
   * the title block and the scale bar (0 1 2 4m, 1 m is 10 mm at A1) are placed as fractions of the
   * page so they shrink too.
   */
  paper: {
    sheets: [
      { number: 'C-101', title: 'ROAD PLAN 1', scale: '1:100 @ A1', width: 2384, height: 1684, status: 'Ready', applied: '1:100', checked: '✓ scale bar' },
      { number: 'C-102', title: 'ROAD PLAN 2', scale: '1:100 @ A1', width: 1191, height: 842, status: 'Resized', applied: '1:100 @ A1 (on A3)', checked: '✓ scale bar' },
      { number: 'C-103', title: 'LOCALITY PLAN', scale: 'NTS', width: 2384, height: 1684, status: 'Not to scale', applied: null, checked: '—', bar: false },
      { number: 'C-104', title: 'ROAD PLAN 3', scale: '1:100', width: 1191, height: 842, status: 'Check', applied: null, checked: '✗ scale bar ×2.00' },
      {
        number: 'C-105',
        title: 'DETAILS',
        scale: 'AS SHOWN @ A1',
        width: 2384,
        height: 1684,
        status: 'Views',
        applied: null,
        checked: '—',
        bar: false,
        details: [
          { title: 'DETAIL 1 SCALE 1:20', box: { x: 200, y: 300, w: 500, h: 500 } },
          { title: 'DETAIL 2 SCALE 1:50', box: { x: 1000, y: 300, w: 500, h: 500 } },
        ],
      },
    ],
  },
  /** sheets.pdf: three sheets whose title blocks hold a room name and a scale note. */
  sheets: {
    /** A box around each sheet's room name, and what it reads. */
    labelBox: { x: 980, y: 700, w: 200, h: 30 },
    labels: ['ROOM 101', 'ROOM 102', 'ROOM 103'],
    /** A box around each sheet's scale note, and the scale written there. */
    scaleBox: { x: 980, y: 740, w: 200, h: 30 },
    scales: [`1/4" = 1'-0"`, `1/8" = 1'-0"`, `1" = 20'`],
  },
  /**
   * forms.pdf: a Letter page (612 x 792) with two labelled fill-in lines and a labelled 12 pt square,
   * for Auto-Create Fields. Lines and boxes are page points from the top-left.
   */
  forms: {
    page: { width: 612, height: 792 },
    lines: [
      { label: 'NAME', x0: 120, x1: 320, y: 100 },
      { label: 'DATE', x0: 120, x1: 240, y: 140 },
    ],
    box: { label: 'APPROVED', x: 120, y: 170, size: 12 },
  },
  /**
   * permit-form.pdf: a Letter page of text fields with Acrobat form scripts, as permit forms ship
   * them. Boxes are page points from the top-left. Total is calculated by a custom script (and also
   * calls app.launchURL, which is not run but reported).
   */
  permitForm: {
    page: { width: 612, height: 792 },
    fields: {
      Fee: { x: 200, y: 100, w: 150, h: 20, keystroke: 'AFNumber_Keystroke(2, 0, 0, 0, "$", true);', format: 'AFNumber_Format(2, 0, 0, 0, "$", true);' },
      Qty: { x: 200, y: 140, w: 150, h: 20 },
      Rate: { x: 200, y: 180, w: 150, h: 20, keystroke: 'AFNumber_Keystroke(2, 0, 0, 0, "", true);', format: 'AFNumber_Format(2, 0, 0, 0, "", true);' },
      Total: {
        x: 200,
        y: 220,
        w: 150,
        h: 20,
        calculate: 'var q = this.getField("Qty").value;\nvar r = this.getField("Rate").value;\nevent.value = q * r;\nif (event.value > 1000) app.launchURL("https://example.com/large-permits");',
        format: 'AFNumber_Format(2, 0, 2, 0, "$", true);',
      },
      Phone: { x: 200, y: 260, w: 150, h: 20, keystroke: 'AFSpecial_Keystroke(2);', format: 'AFSpecial_Format(2);' },
      Start: { x: 200, y: 300, w: 150, h: 20, keystroke: 'AFDate_KeystrokeEx("mm/dd/yyyy");', format: 'AFDate_FormatEx("mm/dd/yyyy");' },
      Storeys: { x: 200, y: 340, w: 150, h: 20, keystroke: 'AFNumber_Keystroke(0, 0, 0, 0, "", true);', validate: 'AFRange_Validate(true, 1, true, 4);' },
    },
  },
  /**
   * xfa-form.pdf: a dynamic XFA form (NeedsRendering), its only page a placeholder. Its template
   * lays out, in a Letter page's content area 36 pt in, a heading and two fields under it; the data
   * fills Applicant and ticks Approved.
   */
  xfaForm: {
    placeholder: 'Please wait... This form needs Adobe Acrobat.',
    fields: { 'permit.Applicant': 'Ada Builder', 'permit.Approved': 'Yes' },
  },
  /**
   * xfa-dynamic.pdf: a dynamic XFA fee schedule with scripts. Its table of fees repeats one row per
   * data row (two), and an initialize script (JavaScript) adds a blank third row; a FormCalc
   * calculate script totals the Fee column; another initialize script shows the Residential section
   * (hidden in the template) and hides the Business one, as the data says the permit is not
   * commercial. A rich-text heading and a small logo image are drawn above.
   */
  xfaDynamic: {
    placeholder: 'Please wait... This form needs Adobe Acrobat.',
    rows: [
      { item: 'Plan review', fee: '150' },
      { item: 'Inspection', fee: '75.25' },
    ],
    // 150 + 75.25
    total: '225.25',
    newRow: { fee: 'fees.Items.Row[2].Fee', value: '24.75' },
    // 150 + 75.25 + 24.75
    totalAfter: '250',
    shown: 'fees.Residential.Owner',
    hidden: 'fees.Business.Tenant',
    heading: 'Permit Fee Schedule',
  },
  /**
   * rotated.pdf: sheets turned by /Rotate, as CAD exports often are, with their text drawn so it
   * reads normally on screen. Positions are on the page as shown (top-left, y down).
   */
  rotated: {
    pages: [
      { rotate: 180, text: 'STAGE 2 SHEET C-101', x: 100, y: 200 },
      { rotate: 90, text: 'TYPICAL CROSS SECTIONS', x: 100, y: 200 },
    ],
  },
  /**
   * marks.pdf: two 17 x 11 in sheets. The first has detail callouts drawn as split circles, the
   * identifier above the line and the sheet it points at below, and a grid bubble of the same
   * size with no sheet number, each with a white mask under its label. The second is the sheet
   * the callouts point at, with the title of detail 2 (DETAIL 2, underlined).
   */
  marks: {
    sheetNumbers: ['A-101', 'A-501'],
    radius: 16,
    callouts: [
      { x: 300, y: 300, detail: '1', sheet: 'A-501' },
      { x: 600, y: 300, detail: '2', sheet: 'A-501' },
      { x: 900, y: 500, detail: '3', sheet: 'A-501' },
    ],
    grid: { x: 150, y: 650, label: 'B' },
    title: { x: 400, y: 300, detail: '2', text: 'DETAIL' },
  },
  /** stitch.pdf: a road cut into three 36 x 24 in sheets along match lines (see stitchPdf). */
  stitch: {
    page: { width: 36 * 72, height: 24 * 72 },
    /** World x from and to on each sheet, and the sheet's rotation (radians, counterclockwise on paper). */
    sheets: [
      { number: 'C-101', from: -100, to: 1000, angle: 0.2 },
      { number: 'C-102', from: 1000, to: 2000, angle: -0.45 },
      { number: 'C-103', from: 2000, to: 3100, angle: Math.PI / 2 },
    ],
  },
  /**
   * chainage.pdf: a plan and profile sheet with station ticks 10+00 to 15+00, a cross-section
   * sheet with sections at STA 12+00 and 13+00, and a notes sheet citing STA 14+50. Each sheet's
   * title is its largest text.
   */
  chainage: {
    titles: ['PLAN AND PROFILE', 'CROSS SECTIONS', 'GENERAL NOTES'],
    ticks: { from: 1000, to: 1500, step: 100, x: 200, dx: 150, y: 400 },
    sections: [
      { label: 'STA 12+00', x: 300, y: 300 },
      { label: 'STA 13+00', x: 300, y: 500 },
    ],
    note: { text: 'TIE IN AT STA 14+50', x: 100, y: 200 },
  },
  /**
   * doors.pdf and scan.pdf: plan.pdf's calibration bar and room (inside faces of the walls on the
   * room's lines), with a door opening in the top wall from x0 to x1. On doors.pdf the walls are
   * 2 pt lines and the door has its leaf (from the hinge at x0, `swing` long, into the room) and
   * swing. scan.pdf is one picture of the page at 1 pixel per point: 4 px walls round the room,
   * paper darkening from left to right, specks of noise, and a room name of small letters, the
   * first of which is at `letter`.
   */
  rooms: { door: { x0: 380, x1: 410 }, swing: 30, letter: { x: 360, y: 246, w: 5, h: 8 } },
};

/** `rev` 1 adds a revision note to sheet 1, so it is a different file (for a second document, and compare). */
async function plan(rev = 0, [sx, sy] = [0, 0], sheets = 3) {
  const doc = await PDFDocument.create();
  doc.setTitle(sheets === 1 ? 'E2E plan shifted' : rev ? `E2E plan rev ${rev}` : 'E2E plan');
  doc.setProducer('redcolumn e2e fixtures');
  doc.setCreator('redcolumn e2e fixtures');
  doc.setCreationDate(new Date(0));
  doc.setModificationDate(new Date(0));
  const font = await doc.embedFont(StandardFonts.Helvetica);
  // Everything drawn `sx` right and `sy` down (plan-shifted.pdf: the plan plotted elsewhere on the sheet).
  const text = (page, s, x, y, size = 12) => page.drawText(s, { x: x + sx, y: H - y - sy, size, font, color: black });
  const line = (page, [x0, y0], [x1, y1], thickness = 1) => page.drawLine({ start: { x: x0 + sx, y: H - y0 - sy }, end: { x: x1 + sx, y: H - y1 - sy }, thickness, color: black });

  // Sheet 1: the plan.
  const p1 = doc.addPage([W, H]);
  text(p1, 'LEVEL 1 PLAN', 60, 60, 18);
  if (rev) text(p1, `REVISION ${rev}`, 1000, 60, 12);
  const { from, to } = expected.calibration;
  line(p1, from, to, 1);
  line(p1, [from[0], from[1] - 6], [from[0], from[1] + 6]);
  line(p1, [to[0], to[1] - 6], [to[0], to[1] + 6]);
  text(p1, `10'-0"`, 135, 690, 10);
  const r = expected.room;
  const corners = [
    [r.x, r.y],
    [r.x + r.w, r.y],
    [r.x + r.w, r.y + r.h],
    [r.x, r.y + r.h],
  ];
  corners.forEach((c, i) => line(p1, c, corners[(i + 1) % 4], 2));
  text(p1, 'DOOR 1', 320, 330);
  text(p1, 'DOOR 2', 420, 330);
  for (const [x, y] of expected.symbols) {
    p1.drawCircle({ x: x + sx, y: H - y - sy, size: expected.symbolRadius, borderColor: black, borderWidth: 1 });
    line(p1, [x - 4, y], [x + 4, y]);
    line(p1, [x, y - 4], [x, y + 4]);
  }

  if (sheets === 1) return doc.save({ useObjectStreams: false });

  // Sheet 2: a schedule.
  const p2 = doc.addPage([W, H]);
  text(p2, 'DOOR SCHEDULE', 60, 60, 18);
  text(p2, 'DOOR 1   HOLLOW CORE', 60, 100);
  text(p2, 'DOOR 2   SOLID CORE', 60, 120);
  text(p2, 'DOOR 3   GLASS', 60, 140);

  // Sheet 3: notes.
  const p3 = doc.addPage([W, H]);
  text(p3, 'GENERAL NOTES', 60, 60, 18);
  text(p3, 'ALL DIMENSIONS ARE IN FEET AND INCHES.', 60, 100);

  return doc.save({ useObjectStreams: false });
}

/**
 * crowded.pdf: one sheet with a grid of 30 x 25 tags; `rev` 1 renumbers every one of them, so a
 * compare finds far more differences than a page keeps (as when two revisions do not line up).
 */
async function crowded(rev = 0) {
  const doc = await PDFDocument.create();
  doc.setTitle(rev ? `E2E crowded rev ${rev}` : 'E2E crowded');
  doc.setProducer('redcolumn e2e fixtures');
  doc.setCreator('redcolumn e2e fixtures');
  doc.setCreationDate(new Date(0));
  doc.setModificationDate(new Date(0));
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([W, H]);
  for (let row = 0; row < 25; row++)
    for (let col = 0; col < 30; col++) page.drawText(`${rev ? 'B' : 'A'}${row * 30 + col}`, { x: 20 + col * 40, y: H - 30 - row * 30, size: 8, font, color: black });
  return doc.save({ useObjectStreams: false });
}

/** Three sheets with title blocks: a room name and a scale note in the same place on each. */
async function sheets() {
  const doc = await PDFDocument.create();
  doc.setTitle('E2E sheets');
  doc.setProducer('redcolumn e2e fixtures');
  doc.setCreator('redcolumn e2e fixtures');
  doc.setCreationDate(new Date(0));
  doc.setModificationDate(new Date(0));
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const { labelBox, scaleBox, labels, scales } = expected.sheets;
  labels.forEach((label, i) => {
    const p = doc.addPage([W, H]);
    const text = (s, x, y, size) => p.drawText(s, { x, y: H - y, size, font, color: black });
    text(`SHEET ${i + 1} OF ${labels.length}`, 60, 60, 18);
    // Each line sits in its box: baseline 10 pt above the box's bottom edge.
    text(label, labelBox.x + 10, labelBox.y + labelBox.h - 10, 12);
    text(`SCALE: ${scales[i]}`, scaleBox.x + 10, scaleBox.y + scaleBox.h - 10, 10);
  });
  return doc.save({ useObjectStreams: false });
}

/** Sheets saved at A1 and A3 with their scale stated for A1 (see expected.paper). */
async function paper() {
  const doc = await PDFDocument.create();
  doc.setTitle('E2E paper sizes');
  doc.setProducer('redcolumn e2e fixtures');
  doc.setCreator('redcolumn e2e fixtures');
  doc.setCreationDate(new Date(0));
  doc.setModificationDate(new Date(0));
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const sheet of expected.paper.sheets) {
    const p = doc.addPage([sheet.width, sheet.height]);
    // The title block of the A1 sheet, shrunk with the page: k is 1 at A1, 0.5 at A3.
    const k = sheet.width / 2384;
    const text = (s, x, y, size) => p.drawText(s, { x: x * k, y: sheet.height - y * k, size: size * k, font, color: black });
    text(sheet.title, 1900, 1560, 18);
    text(`SCALE: ${sheet.scale}`, 1900, 1600, 10);
    text(sheet.number, 1900, 1650, 32);
    if (sheet.details) {
      const rule = (x1, y1, x2, y2) => p.drawLine({ start: { x: x1, y: sheet.height - y1 }, end: { x: x2, y: sheet.height - y2 }, thickness: 1, color: black });
      p.drawRectangle({ x: 20, y: 20, width: sheet.width - 40, height: sheet.height - 40, borderColor: black, borderWidth: 1 });
      rule(1880, 20, 1880, sheet.height - 20);
      for (const { title, box } of sheet.details) {
        p.drawRectangle({ x: box.x, y: sheet.height - box.y - box.h, width: box.w, height: box.h, borderColor: black, borderWidth: 1 });
        rule(box.x + 50, box.y + box.h / 2, box.x + box.w - 50, box.y + box.h / 2);
        text(title, box.x + 100, box.y + box.h + 40, 12);
      }
    }
    if (sheet.bar === false) continue;
    for (const v of [0, 1, 2, 4]) {
      const label = v === 4 ? '4m' : String(v);
      const x = (100 + (v * 10 * 72) / 25.4) * k - font.widthOfTextAtSize(label, 8 * k) / 2;
      p.drawText(label, { x, y: sheet.height - 1600 * k, size: 8 * k, font, color: black });
    }
  }
  return doc.save({ useObjectStreams: false });
}

/** Linear work: a plan with station ticks, its cross sections and a note (see expected.chainage). */
async function chainage() {
  const doc = await PDFDocument.create();
  doc.setTitle('E2E chainage');
  doc.setProducer('redcolumn e2e fixtures');
  doc.setCreator('redcolumn e2e fixtures');
  doc.setCreationDate(new Date(0));
  doc.setModificationDate(new Date(0));
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const { titles, ticks, sections, note } = expected.chainage;
  const pages = titles.map((title) => {
    const p = doc.addPage([W, H]);
    p.drawText(title, { x: 60, y: H - 60, size: 20, font, color: black });
    return p;
  });
  const text = (p, s, x, y) => p.drawText(s, { x, y: H - y, size: 10, font, color: black });
  for (let v = ticks.from, i = 0; v <= ticks.to; v += ticks.step, i++) text(pages[0], `${Math.floor(v / 100)}+${String(v % 100).padStart(2, '0')}`, ticks.x + i * ticks.dx, ticks.y);
  for (const s of sections) text(pages[1], s.label, s.x, s.y);
  text(pages[2], note.text, note.x, note.y);
  return doc.save({ useObjectStreams: false });
}

/** Sheets turned by /Rotate whose text reads normally on screen (see expected.rotated). */
async function rotated() {
  const doc = await PDFDocument.create();
  doc.setTitle('E2E rotated');
  doc.setProducer('redcolumn e2e fixtures');
  doc.setCreator('redcolumn e2e fixtures');
  doc.setCreationDate(new Date(0));
  doc.setModificationDate(new Date(0));
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const { rotate, text, x, y } of expected.rotated.pages) {
    const p = doc.addPage([W, H]);
    p.setRotation(degrees(rotate));
    // Where a point on the page as shown sits on the unrotated page, and which way text must run there.
    if (rotate === 180) p.drawText(text, { x: W - x, y, size: 20, font, color: black, rotate: degrees(180) });
    else p.drawText(text, { x: y, y: x, size: 20, font, color: black, rotate: degrees(90) });
  }
  return doc.save({ useObjectStreams: false });
}

/** Detail callouts drawn as shapes, for teaching a mark (see expected.marks). */
async function marks() {
  const doc = await PDFDocument.create();
  doc.setTitle('E2E marks');
  doc.setProducer('redcolumn e2e fixtures');
  doc.setCreator('redcolumn e2e fixtures');
  doc.setCreationDate(new Date(0));
  doc.setModificationDate(new Date(0));
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const { radius: r, callouts, grid, title } = expected.marks;
  const plan = doc.addPage([W, H]);
  const centred = (s, cx, cy, size) => plan.drawText(s, { x: cx - font.widthOfTextAtSize(s, size) / 2, y: H - cy - size * 0.35, size, font, color: black });
  const bubble = (cx, cy, detail, sheet) => {
    plan.drawCircle({ x: cx, y: H - cy, size: r, borderColor: black, borderWidth: 1 });
    plan.drawLine({ start: { x: cx - r, y: H - cy }, end: { x: cx + r, y: H - cy }, thickness: 1, color: black });
    // A white mask under the label, in strips as CAD exports draw them: it shows nothing.
    for (let k = 0; k < 3; k++) plan.drawRectangle({ x: cx - r * 0.6, y: H - cy + 2 + k * 4, width: r * 1.2, height: 3, color: white });
    centred(detail, cx, cy - r / 2, 10);
    if (sheet) centred(sheet, cx, cy + r / 2, 6);
  };
  plan.drawText('LEVEL 1 PLAN', { x: 60, y: H - 60, size: 18, font, color: black });
  for (const c of callouts) bubble(c.x, c.y, c.detail, c.sheet);
  bubble(grid.x, grid.y, grid.label, null);
  const details = doc.addPage([W, H]);
  details.drawText('DETAILS', { x: 60, y: H - 60, size: 18, font, color: black });
  // The title of the detail callout 2 points to: its word, its number and an underline.
  details.drawText(title.text, { x: title.x, y: H - title.y, size: 12, font, color: black });
  details.drawText(title.detail, { x: title.x + font.widthOfTextAtSize(`${title.text} `, 12), y: H - title.y, size: 12, font, color: black });
  details.drawLine({ start: { x: title.x - 4, y: H - title.y - 5 }, end: { x: title.x + 90, y: H - title.y - 5 }, thickness: 1, color: black });
  return doc.save({ useObjectStreams: false });
}

/** A text field's script, as an action of its /AA (C calculate, F format, K keystroke, V validate). */
const scriptAction = (doc, js) => doc.context.obj({ S: 'JavaScript', JS: PDFHexString.fromText(js) });

/** Fields with Acrobat form scripts: number, special and date formats, a range check and a custom calculation. */
async function permitForm() {
  const { page: size, fields } = expected.permitForm;
  const doc = await PDFDocument.create();
  doc.setTitle('E2E permit form');
  doc.setProducer('redcolumn e2e fixtures');
  doc.setCreator('redcolumn e2e fixtures');
  doc.setCreationDate(new Date(0));
  doc.setModificationDate(new Date(0));
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const p = doc.addPage([size.width, size.height]);
  const form = doc.getForm();
  const co = [];
  for (const [name, f] of Object.entries(fields)) {
    p.drawText(name.toUpperCase(), { x: 72, y: size.height - f.y - 15, size: 11, font, color: black });
    const field = form.createTextField(name);
    field.addToPage(p, { x: f.x, y: size.height - f.y - f.h, width: f.w, height: f.h, borderWidth: 1, borderColor: rgb(0.35, 0.45, 0.6), backgroundColor: white, font });
    const aa = {};
    if (f.calculate) aa.C = scriptAction(doc, f.calculate);
    if (f.format) aa.F = scriptAction(doc, f.format);
    if (f.keystroke) aa.K = scriptAction(doc, f.keystroke);
    if (f.validate) aa.V = scriptAction(doc, f.validate);
    if (Object.keys(aa).length) field.acroField.dict.set(PDFName.of('AA'), doc.context.obj(aa));
    if (f.calculate) co.push(field.ref);
  }
  form.acroForm.dict.set(PDFName.of('CO'), doc.context.obj(co));
  return doc.save({ useObjectStreams: false });
}

/** A dynamic XFA form: a placeholder page, NeedsRendering, and the template and data as XFA packets. */
async function xfaForm() {
  const doc = await PDFDocument.create();
  doc.setTitle('E2E XFA form');
  doc.setProducer('redcolumn e2e fixtures');
  doc.setCreator('redcolumn e2e fixtures');
  doc.setCreationDate(new Date(0));
  doc.setModificationDate(new Date(0));
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const p = doc.addPage([612, 792]);
  p.drawText(expected.xfaForm.placeholder, { x: 72, y: 700, size: 14, font, color: black });
  const template = `<template xmlns="http://www.xfa.org/schema/xfa-template/3.3/">
  <subform name="permit" layout="tb" locale="en_US">
    <pageSet><pageArea name="Page1"><contentArea x="0.5in" y="0.5in" w="7.5in" h="10in"/><medium stock="letter" short="8.5in" long="11in"/></pageArea></pageSet>
    <draw name="Heading" w="7.5in" h="24pt"><font size="16pt" weight="bold"/><value><text>Building Permit Application</text></value></draw>
    <field name="Applicant" w="5in" h="20pt"><ui><textEdit/></ui><font size="10pt"/><caption reserve="1.5in"><value><text>Applicant</text></value></caption></field>
    <field name="Approved" w="2in" h="16pt"><ui><checkButton/></ui><items><integer>1</integer><integer>0</integer></items><caption reserve="1in"><value><text>Approved</text></value></caption></field>
  </subform>
</template>`;
  const datasets = `<xfa:datasets xmlns:xfa="http://www.xfa.org/schema/xfa-data/1.0/"><xfa:data><permit><Applicant>Ada Builder</Applicant><Approved>1</Approved></permit></xfa:data></xfa:datasets>`;
  const stream = (text) => doc.context.register(doc.context.flateStream(text));
  doc.catalog.set(PDFName.of('AcroForm'), doc.context.obj({ Fields: [], XFA: [PDFString.of('template'), stream(template), PDFString.of('datasets'), stream(datasets)] }));
  doc.catalog.set(PDFName.of('NeedsRendering'), doc.context.obj(true));
  return doc.save({ useObjectStreams: false });
}

/** A dynamic XFA form with a repeating table, a FormCalc total and script-driven sections. */
async function xfaDynamic() {
  const doc = await PDFDocument.create();
  doc.setTitle('E2E XFA dynamic form');
  doc.setProducer('redcolumn e2e fixtures');
  doc.setCreator('redcolumn e2e fixtures');
  doc.setCreationDate(new Date(0));
  doc.setModificationDate(new Date(0));
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const p = doc.addPage([612, 792]);
  const x = expected.xfaDynamic;
  p.drawText(x.placeholder, { x: 72, y: 700, size: 14, font, color: black });
  // A 1 x 1 PNG, as a logo.
  const logo = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==';
  const decimal = (name, extra = '') => `<field name="${name}" h="20pt"${extra}><ui><numericEdit/></ui><value><decimal fracDigits="2"/></value></field>`;
  const template = `<template xmlns="http://www.xfa.org/schema/xfa-template/3.3/">
  <subform name="fees" layout="tb" locale="en_US">
    <pageSet><pageArea name="Page1"><contentArea x="0.5in" y="0.5in" w="7.5in" h="10in"/><medium stock="letter" short="8.5in" long="11in"/></pageArea></pageSet>
    <subform name="Top" layout="lr-tb" w="7.5in">
      <draw name="Logo" w="0.5in" h="0.5in"><value><image contentType="image/png">${logo}</image></value></draw>
      <draw name="Heading" w="7in" h="0.5in"><font size="16pt"/><value><exData contentType="text/html"><body xmlns="http://www.w3.org/1999/xhtml"><p><b>${x.heading}</b> <i>(fill in each fee)</i></p></body></exData></value></draw>
    </subform>
    <field name="Commercial" w="2in" h="16pt"><ui><checkButton/></ui><items><integer>1</integer><integer>0</integer></items><caption reserve="1.2in"><value><text>Commercial</text></value></caption></field>
    <subform name="Items" layout="table" columnWidths="3in 1.5in">
      <event activity="initialize"><script contentType="application/x-javascript">_Row.addInstance(1);</script></event>
      <overflow leader="Header"/>
      <subform name="Header" layout="row">
        <draw name="H1" h="18pt"><font weight="bold"/><value><text>Item</text></value></draw>
        <draw name="H2" h="18pt"><font weight="bold"/><value><text>Fee</text></value></draw>
      </subform>
      <subform name="Row" layout="row"><occur min="1" max="-1"/>
        <field name="Item" h="20pt"><ui><textEdit/></ui></field>
        ${decimal('Fee')}
      </subform>
    </subform>
    ${decimal('Total', ' w="4.5in" access="readOnly"').replace('</field>', '<caption reserve="3in"><value><text>Total</text></value></caption><calculate><script contentType="application/x-formcalc">Sum(Items.Row[*].Fee)</script></calculate></field>')}
    <subform name="Business" layout="tb">
      <draw name="CNote" w="7.5in" h="16pt"><value><text>Commercial permits: tenant details</text></value></draw>
      <field name="Tenant" w="4in" h="20pt"><ui><textEdit/></ui><caption reserve="1.2in"><value><text>Tenant</text></value></caption></field>
    </subform>
    <subform name="Residential" layout="tb" presence="hidden">
      <draw name="RNote" w="7.5in" h="16pt"><value><text>Residential permits: owner details</text></value></draw>
      <field name="Owner" w="4in" h="20pt"><ui><textEdit/></ui><caption reserve="1.2in"><value><text>Owner</text></value></caption></field>
    </subform>
    <event activity="initialize"><script contentType="application/x-javascript">var commercial = Commercial.rawValue == 1;
Business.presence = commercial ? "visible" : "hidden";
Residential.presence = commercial ? "hidden" : "visible";</script></event>
  </subform>
</template>`;
  const rows = x.rows.map((r) => `<Row><Item>${r.item}</Item><Fee>${r.fee}</Fee></Row>`).join('');
  const datasets = `<xfa:datasets xmlns:xfa="http://www.xfa.org/schema/xfa-data/1.0/"><xfa:data><fees><Commercial>0</Commercial><Items>${rows}</Items></fees></xfa:data></xfa:datasets>`;
  const stream = (text) => doc.context.register(doc.context.flateStream(text));
  doc.catalog.set(PDFName.of('AcroForm'), doc.context.obj({ Fields: [], XFA: [PDFString.of('template'), stream(template), PDFString.of('datasets'), stream(datasets)] }));
  doc.catalog.set(PDFName.of('NeedsRendering'), doc.context.obj(true));
  return doc.save({ useObjectStreams: false });
}

/** A form to fill in by hand: labels beside fill-in lines and a check box. */
async function forms() {
  const { page: size, lines, box } = expected.forms;
  const doc = await PDFDocument.create();
  doc.setTitle('E2E form');
  doc.setProducer('redcolumn e2e fixtures');
  doc.setCreator('redcolumn e2e fixtures');
  doc.setCreationDate(new Date(0));
  doc.setModificationDate(new Date(0));
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const p = doc.addPage([size.width, size.height]);
  const Y = (y) => size.height - y;
  const line = ([x0, y0], [x1, y1]) => p.drawLine({ start: { x: x0, y: Y(y0) }, end: { x: x1, y: Y(y1) }, thickness: 1, color: black });
  // Each label ends 11 pt or more left of its line, on the line's baseline.
  for (const l of lines) {
    p.drawText(l.label, { x: 72, y: Y(l.y), size: 12, font, color: black });
    line([l.x0, l.y], [l.x1, l.y]);
  }
  p.drawText(box.label, { x: 40, y: Y(box.y + box.size - 2), size: 12, font, color: black });
  const [x0, y0, x1, y1] = [box.x, box.y, box.x + box.size, box.y + box.size];
  line([x0, y0], [x1, y0]);
  line([x1, y0], [x1, y1]);
  line([x1, y1], [x0, y1]);
  line([x0, y1], [x0, y0]);
  return doc.save({ useObjectStreams: false });
}

/**
 * A port of scripts/make_stitch_test_pdf.py: a road corridor (edges, centreline, utilities, cross
 * streets, street names) drawn in world units, cut at stations 10+00 and 20+00 onto three sheets,
 * each rotated differently, with labelled dashed match lines and title blocks. Stitching should put
 * them back together exactly. World y is up, like PDF user space.
 */
function stitchPdf() {
  const { width: SW, height: SH } = expected.stitch.page;
  const titles = ['ROADWAY PLAN STA 0+00 TO 10+00', 'ROADWAY PLAN STA 10+00 TO 20+00', 'ROADWAY PLAN STA 20+00 TO 31+00'];
  const SHEETS = expected.stitch.sheets.map((s, i) => ({ ...s, title: titles[i] }));
  const MATCH = [
    [1000, '10+00'],
    [2000, '20+00'],
  ];
  const f3 = (n) => n.toFixed(3);
  const f5 = (n) => n.toFixed(5);
  function* worldLines() {
    for (const y of [-20, 0, 20, 35, -52, 88, -130]) yield [-100, y, 3100, y];
    for (const x of [230, 610, 980, 1015, 1333, 1720, 1985, 2040, 2480]) yield [x, -300, x, 300];
    for (const x of [400, 995, 1500, 2010]) yield [x - 60, -200, x + 60, 200];
  }
  const clipX = ([ax, ay, bx, by], x0, x1) => {
    if (Math.max(ax, bx) < x0 || Math.min(ax, bx) > x1) return null;
    const at = (x) => (bx === ax ? [x, ay] : [x, ay + ((by - ay) * (x - ax)) / (bx - ax)]);
    const s = ax < x0 ? at(x0) : ax > x1 ? at(x1) : [ax, ay];
    const e = bx < x0 ? at(x0) : bx > x1 ? at(x1) : [bx, by];
    return [...s, ...e];
  };
  const pageOps = ({ number, title, from: x0, to: x1, angle }) => {
    const cx = (x0 + x1) / 2;
    const c = Math.cos(angle);
    const s = Math.sin(angle);
    // World -> PDF user space: rotate about the slice centre, centre on the sheet.
    const tf = (x, y) => {
      x -= cx;
      return [SW / 2 + c * x - s * y, SH / 2 + s * x + c * y];
    };
    const ops = ['0.6 w 0 0 0 RG'];
    for (const seg of worldLines()) {
      const k = clipX(seg, x0, x1);
      if (!k) continue;
      const a = tf(k[0], k[1]);
      const b = tf(k[2], k[3]);
      ops.push(`${f3(a[0])} ${f3(a[1])} m ${f3(b[0])} ${f3(b[1])} l S`);
    }
    const text = (t, x, y, size, rot = 0) => {
      const [px, py] = tf(x, y);
      const a = angle + rot;
      return `BT /F1 ${size} Tf ${f5(Math.cos(a))} ${f5(Math.sin(a))} ${f5(-Math.sin(a))} ${f5(Math.cos(a))} ${f3(px)} ${f3(py)} Tm (${t}) Tj ET`;
    };
    // Street names and station ticks along the road, so a misalignment is visible.
    ops.push('0 0 0 rg');
    for (let x = 0; x < 3100; x += 100) if (x0 <= x && x <= x1) ops.push(text(`${Math.floor(x / 100)}+00`, x - 12, -40, 7));
    for (const x of [500, 1300, 2600]) if (x0 <= x - 60 && x + 60 <= x1) ops.push(text('MAIN STREET', x - 50, 5, 9));
    // Match lines: heavy dashed lines, labels running along them on this sheet's side.
    ops.push('1.8 w 0.2 0.2 0.2 RG');
    for (const [mx, station] of MATCH) {
      if (mx !== x0 && mx !== x1) continue;
      for (let y = -320; y < 320; y += 30) {
        const a = tf(mx, y);
        const b = tf(mx, y + 18);
        ops.push(`${f3(a[0])} ${f3(a[1])} m ${f3(b[0])} ${f3(b[1])} l S`);
      }
      const side = mx === x1 ? -1 : 1;
      const target = SHEETS.find((t) => (mx === x1 ? t.from === mx : t.to === mx)).number;
      // Text runs up the match line, set just inside this sheet's side.
      ops.push(text(`MATCH LINE STA ${station} SEE SHEET ${target}`, mx + side * 14 - (side < 0 ? 8 : 0), -250, 10, Math.PI / 2));
    }
    // Title block (unrotated, bottom right) and border.
    ops.push(`1 w 0 0 0 RG 36 36 ${SW - 72} ${SH - 72} re S ${SW - 400} 36 364 170 re S`);
    ops.push(`BT /F1 7 Tf ${SW - 380} 190 Td (SHEET TITLE) Tj /F1 12 Tf 0 -20 Td (${title}) Tj /F1 8 Tf 0 -20 Td (SCALE: 1\\" = 20') Tj ET`);
    ops.push(`BT /F1 28 Tf ${SW - 130} 80 Td (${number}) Tj ET`);
    return Buffer.from(ops.join('\n'), 'latin1');
  };

  const bin = (s) => Buffer.from(s, 'latin1');
  const objs = [bin(''), bin('')];
  const add = (body) => objs.push(typeof body === 'string' ? bin(body) : body);
  const catalog = 1;
  const pagesObj = 2;
  const font = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const kids = [];
  for (const sheet of SHEETS) {
    const data = deflateSync(pageOps(sheet));
    const content = add(Buffer.concat([bin(`<< /Length ${data.length} /Filter /FlateDecode >>\nstream\n`), data, bin('\nendstream')]));
    kids.push(add(`<< /Type /Page /Parent ${pagesObj} 0 R /MediaBox [0 0 ${SW} ${SH}] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${content} 0 R >>`));
  }
  objs[catalog - 1] = bin(`<< /Type /Catalog /Pages ${pagesObj} 0 R >>`);
  objs[pagesObj - 1] = bin(`<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${kids.length} >>`);
  const parts = [bin('%PDF-1.7\n')];
  let size = parts[0].length;
  const offsets = objs.map((body, i) => {
    const at = size;
    const chunk = Buffer.concat([bin(`${i + 1} 0 obj\n`), body, bin('\nendobj\n')]);
    parts.push(chunk);
    size += chunk.length;
    return at;
  });
  const table = offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('');
  parts.push(bin(`xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${table}trailer\n<< /Size ${objs.length + 1} /Root ${catalog} 0 R >>\nstartxref\n${size}\n%%EOF\n`));
  return Buffer.concat(parts);
}

/** A 40 x 20 px PNG (red left half, blue right half), for the image tool. */
/** doors.pdf: the room with a door opening, its leaf and its swing (see expected.rooms). */
async function doors() {
  const doc = await PDFDocument.create();
  doc.setProducer('redcolumn e2e fixtures');
  doc.setCreator('redcolumn e2e fixtures');
  doc.setCreationDate(new Date(0));
  doc.setModificationDate(new Date(0));
  const line = (page, [x0, y0], [x1, y1], thickness = 1) => page.drawLine({ start: { x: x0, y: H - y0 }, end: { x: x1, y: H - y1 }, thickness, color: black });
  const p = doc.addPage([W, H]);
  const { from, to } = expected.calibration;
  line(p, from, to, 1);
  line(p, [from[0], from[1] - 6], [from[0], from[1] + 6]);
  line(p, [to[0], to[1] - 6], [to[0], to[1] + 6]);
  const r = expected.room;
  const { door, swing } = expected.rooms;
  line(p, [r.x, r.y], [door.x0, r.y], 2);
  line(p, [door.x1, r.y], [r.x + r.w, r.y], 2);
  line(p, [r.x + r.w, r.y], [r.x + r.w, r.y + r.h], 2);
  line(p, [r.x + r.w, r.y + r.h], [r.x, r.y + r.h], 2);
  line(p, [r.x, r.y + r.h], [r.x, r.y], 2);
  line(p, [door.x0, r.y], [door.x0, r.y + swing]);
  // The swing: a quarter circle about the hinge, from the leaf's end back to the other jamb.
  p.drawSvgPath(`M ${door.x0} ${r.y + swing} A ${swing} ${swing} 0 0 0 ${door.x0 + swing} ${r.y}`, { x: 0, y: H, borderColor: black, borderWidth: 1 });
  return doc.save({ useObjectStreams: false });
}

/** scan.pdf: the room as a scanned picture (see expected.rooms). */
async function scan() {
  const doc = await PDFDocument.create();
  doc.setProducer('redcolumn e2e fixtures');
  doc.setCreator('redcolumn e2e fixtures');
  doc.setCreationDate(new Date(0));
  doc.setModificationDate(new Date(0));
  const data = new Uint8Array(W * H);
  const paper = (x) => Math.round(245 - (150 * x) / (W - 1));
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) data[y * W + x] = paper(x);
  const ink = (x0, y0, x1, y1) => {
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) data[y * W + x] = Math.round(paper(x) / 4);
  };
  const { from, to } = expected.calibration;
  ink(from[0], from[1], to[0] + 1, from[1] + 1);
  const r = expected.room;
  const { door, letter } = expected.rooms;
  ink(r.x - 4, r.y - 4, door.x0, r.y);
  ink(door.x1, r.y - 4, r.x + r.w + 4, r.y);
  ink(r.x - 4, r.y + r.h, r.x + r.w + 4, r.y + r.h + 4);
  ink(r.x - 4, r.y - 4, r.x, r.y + r.h + 4);
  ink(r.x + r.w, r.y - 4, r.x + r.w + 4, r.y + r.h + 4);
  // A room name: seven 5 × 8 letters, 3 px apart.
  for (let k = 0; k < 7; k++) ink(letter.x + k * (letter.w + 3), letter.y, letter.x + k * (letter.w + 3) + letter.w, letter.y + letter.h);
  // Specks (one pixel in a hundred, black or white) round the room, from a fixed seed.
  let seed = 7;
  const rnd = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x80000000;
  };
  for (let y = r.y - 60; y < r.y + r.h + 60; y++) {
    for (let x = r.x - 60; x < r.x + r.w + 60; x++) {
      const v = rnd();
      if (v < 0.005) data[y * W + x] = 0;
      else if (v < 0.01) data[y * W + x] = 255;
    }
  }
  const img = await doc.embedPng(grayPng(W, H, data));
  const p = doc.addPage([W, H]);
  p.drawImage(img, { x: 0, y: 0, width: W, height: H });
  return doc.save({ useObjectStreams: false });
}

/** An 8-bit greyscale PNG, each row filtered as the difference from the one above. */
function grayPng(w, h, data) {
  const rows = [];
  for (let y = 0; y < h; y++) {
    const row = Buffer.alloc(w + 1);
    row[0] = y ? 2 : 0;
    for (let x = 0; x < w; x++) row[x + 1] = (data[y * w + x] - (y ? data[(y - 1) * w + x] : 0)) & 0xff;
    rows.push(row);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 0; // greyscale
  return pngFile(ihdr, deflateSync(Buffer.concat(rows), { level: 9 }));
}

function pngFile(ihdr, idat) {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf) => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, body) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(body.length);
    const typed = Buffer.concat([Buffer.from(type, 'ascii'), body]);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc(typed));
    return Buffer.concat([len, typed, sum]);
  };
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
}

function png() {
  const w = 40;
  const h = 20;
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf) => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc(body));
    return Buffer.concat([len, body, sum]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const rows = [];
  for (let y = 0; y < h; y++) {
    const row = [0];
    for (let x = 0; x < w; x++) row.push(...(x < w / 2 ? [255, 0, 0] : [0, 0, 255]));
    rows.push(Buffer.from(row));
  }
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', deflateSync(Buffer.concat(rows))), chunk('IEND', Buffer.alloc(0))]);
}

writeFileSync(join(here, 'plan.pdf'), await plan());
writeFileSync(join(here, 'plan-rev1.pdf'), await plan(1));
writeFileSync(join(here, 'plan-shifted.pdf'), await plan(0, expected.shifted, 1));
writeFileSync(join(here, 'sheets.pdf'), await sheets());
writeFileSync(join(here, 'forms.pdf'), await forms());
writeFileSync(join(here, 'permit-form.pdf'), await permitForm());
writeFileSync(join(here, 'xfa-form.pdf'), await xfaForm());
writeFileSync(join(here, 'xfa-dynamic.pdf'), await xfaDynamic());
writeFileSync(join(here, 'marks.pdf'), await marks());
writeFileSync(join(here, 'chainage.pdf'), await chainage());
writeFileSync(join(here, 'paper.pdf'), await paper());
writeFileSync(join(here, 'rotated.pdf'), await rotated());
writeFileSync(join(here, 'stitch.pdf'), stitchPdf());
writeFileSync(join(here, 'crowded.pdf'), await crowded());
writeFileSync(join(here, 'crowded-rev1.pdf'), await crowded(1));
writeFileSync(join(here, 'doors.pdf'), await doors());
writeFileSync(join(here, 'scan.pdf'), await scan());
writeFileSync(join(here, 'picture.png'), png());
writeFileSync(join(here, 'notes.txt'), 'Attached notes for the e2e tests.\n');
writeFileSync(join(here, 'expected.json'), JSON.stringify(expected, null, 2) + '\n');
<<<<<<< HEAD
console.log('wrote plan.pdf, plan-rev1.pdf, sheets.pdf, forms.pdf, permit-form.pdf, xfa-form.pdf, xfa-dynamic.pdf, marks.pdf, chainage.pdf, paper.pdf, rotated.pdf, stitch.pdf, crowded.pdf, crowded-rev1.pdf, doors.pdf, scan.pdf, picture.png, notes.txt, expected.json');
=======
console.log('wrote plan.pdf, plan-rev1.pdf, plan-shifted.pdf, sheets.pdf, forms.pdf, permit-form.pdf, xfa-form.pdf, marks.pdf, chainage.pdf, paper.pdf, rotated.pdf, stitch.pdf, crowded.pdf, crowded-rev1.pdf, doors.pdf, scan.pdf, picture.png, notes.txt, expected.json');
>>>>>>> outclass/portals-2
