// Writes a large, vector-heavy drawing set for the speed benchmark (e2e/bench/ui-bench.mjs): by
// default 120 sheets of 36 x 24 in floor plans, each with a few thousand walls, doors, hatched
// rooms, furniture, grid lines, dimension strings and room labels. Everything is generated from a
// fixed seed, so every run writes the same bytes. Nothing in it comes from a real drawing.
//
//   node e2e/bench/make-big-plans.mjs [out.pdf] [--pages 120]
//
// The output is not committed (e2e/bench/out/ is ignored): rerun this to get it back.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const pagesAt = args.indexOf('--pages');
const PAGES = pagesAt >= 0 ? Number(args.splice(pagesAt, 2)[1]) : 120;
const out = args[0] ?? join(here, 'out', 'big-plans.pdf');

const SW = 2592; // 36 x 24 in
const SH = 1728;

/** Small deterministic generator (mulberry32), so the file is the same on every run. */
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const f = (n) => (Math.round(n * 100) / 100).toString();
const esc = (s) => s.replace(/[\\()]/g, (c) => `\\${c}`);
const ROOM_NAMES = ['OFFICE', 'STORE', 'CORRIDOR', 'MEETING', 'PLANT', 'LOBBY', 'STAIR', 'WC', 'KITCHEN', 'LAB', 'CLEANER', 'COMMS'];

/** Splits a rectangle into rooms, alternating the cut direction, until they are room sized. */
function rooms(r, rand, depth = 0, acc = []) {
  const [x, y, w, h] = r;
  if ((w < 150 && h < 150) || depth > 9) {
    acc.push(r);
    return acc;
  }
  const vertical = w > h ? true : w < h ? false : rand() < 0.5;
  const t = 0.3 + rand() * 0.4;
  if (vertical) {
    const cut = w * t;
    rooms([x, y, cut, h], rand, depth + 1, acc);
    rooms([x + cut, y, w - cut, h], rand, depth + 1, acc);
  } else {
    const cut = h * t;
    rooms([x, y, w, cut], rand, depth + 1, acc);
    rooms([x, y + cut, w, h - cut], rand, depth + 1, acc);
  }
  return acc;
}

/** One sheet's content stream. */
function pageOps(index) {
  const rand = rng(1000 + index);
  const ops = [];
  const sheet = `A-${String(101 + index)}`;
  // Border and title block.
  ops.push('2 w 0 0 0 RG');
  ops.push(`36 36 ${SW - 72} ${SH - 72} re S`);
  ops.push(`${SW - 360} 36 324 ${SH - 72} re S`);
  for (let y = 120; y < SH - 72; y += 60) ops.push(`${SW - 360} ${y} m ${SW - 36} ${y} l S`);
  ops.push(`BT /F1 36 Tf ${SW - 330} 60 Td (${sheet}) Tj ET`);
  ops.push(`BT /F1 14 Tf ${SW - 330} 140 Td (LEVEL ${index + 1} FLOOR PLAN) Tj ET`);
  ops.push(`BT /F1 10 Tf ${SW - 330} 200 Td (SCALE 1:100) Tj ET`);
  for (let i = 0; i < 18; i++) ops.push(`BT /F1 8 Tf ${SW - 330} ${260 + i * 60} Td (NOTE ${i + 1}: GENERAL NOTE TEXT FOR THIS SHEET ${sheet}) Tj ET`);

  const plan = [96, 96, SW - 520, SH - 192];
  // Structural grid: dashed lines with lettered/numbered bubbles.
  ops.push('0.5 w 0.4 0.4 0.4 RG [12 4 2 4] 0 d');
  const cols = 14;
  const rows = 9;
  for (let i = 0; i <= cols; i++) {
    const x = plan[0] + (plan[2] * i) / cols;
    ops.push(`${f(x)} ${plan[1] - 40} m ${f(x)} ${plan[1] + plan[3] + 40} l S`);
  }
  for (let j = 0; j <= rows; j++) {
    const y = plan[1] + (plan[3] * j) / rows;
    ops.push(`${plan[0] - 40} ${f(y)} m ${plan[0] + plan[2] + 40} ${f(y)} l S`);
  }
  ops.push('[] 0 d');
  const bubble = (cx, cy, r) => {
    const k = 0.5523 * r;
    return `${f(cx + r)} ${f(cy)} m ${f(cx + r)} ${f(cy + k)} ${f(cx + k)} ${f(cy + r)} ${f(cx)} ${f(cy + r)} c ${f(cx - k)} ${f(cy + r)} ${f(cx - r)} ${f(cy + k)} ${f(cx - r)} ${f(cy)} c ${f(cx - r)} ${f(cy - k)} ${f(cx - k)} ${f(cy - r)} ${f(cx)} ${f(cy - r)} c ${f(cx + k)} ${f(cy - r)} ${f(cx + r)} ${f(cy - k)} ${f(cx + r)} ${f(cy)} c S`;
  };
  for (let i = 0; i <= cols; i++) {
    const x = plan[0] + (plan[2] * i) / cols;
    ops.push(bubble(x, plan[1] + plan[3] + 56, 14));
    ops.push(`BT /F1 12 Tf ${f(x - 4)} ${f(plan[1] + plan[3] + 52)} Td (${String.fromCharCode(65 + i)}) Tj ET`);
  }
  for (let j = 0; j <= rows; j++) {
    const y = plan[1] + (plan[3] * j) / rows;
    ops.push(bubble(plan[0] - 56, y, 14));
    ops.push(`BT /F1 12 Tf ${f(plan[0] - 60)} ${f(y - 4)} Td (${j + 1}) Tj ET`);
  }

  // Rooms: double-line walls, a door swing each, furniture, hatching in some, a label in all.
  const all = rooms(plan, rand);
  let number = 1;
  for (const [x, y, w, h] of all) {
    const t = 6;
    ops.push('1.4 w 0 0 0 RG');
    ops.push(`${f(x)} ${f(y)} ${f(w)} ${f(h)} re S`);
    ops.push('0.6 w');
    ops.push(`${f(x + t)} ${f(y + t)} ${f(w - 2 * t)} ${f(h - 2 * t)} re S`);
    // Door: a leaf and a quarter-circle swing on the bottom wall.
    const dw = 36;
    const dx = x + 20 + rand() * Math.max(1, w - dw - 40);
    const k = 0.5523 * dw;
    ops.push('0.3 w 0.2 0.2 0.2 RG');
    ops.push(`${f(dx)} ${f(y + t)} m ${f(dx)} ${f(y + t + dw)} l S`);
    ops.push(`${f(dx)} ${f(y + t + dw)} m ${f(dx + k)} ${f(y + t + dw)} ${f(dx + dw)} ${f(y + t + k)} ${f(dx + dw)} ${f(y + t)} c S`);
    // Furniture: desks and chairs along the walls.
    const items = Math.floor((w * h) / 4000);
    ops.push('0.25 w 0.3 0.3 0.5 RG');
    for (let i = 0; i < items; i++) {
      const fx = x + t + 10 + rand() * Math.max(1, w - 2 * t - 50);
      const fy = y + t + 10 + rand() * Math.max(1, h - 2 * t - 40);
      ops.push(`${f(fx)} ${f(fy)} 30 18 re S ${f(fx + 9)} ${f(fy + 20)} 12 10 re S`);
    }
    // Hatching: 45 degree lines clipped to the room, in about a third of the rooms.
    if (rand() < 0.35) {
      ops.push('q 0.15 w 0.5 0.5 0.5 RG');
      ops.push(`${f(x + t)} ${f(y + t)} ${f(w - 2 * t)} ${f(h - 2 * t)} re W n`);
      for (let s = -h; s < w; s += 8) ops.push(`${f(x + s)} ${f(y)} m ${f(x + s + h)} ${f(y + h)} l S`);
      ops.push('Q');
    }
    // Label: name, number and area.
    const name = ROOM_NAMES[Math.floor(rand() * ROOM_NAMES.length)];
    ops.push('0 0 0 rg');
    ops.push(`BT /F1 9 Tf ${f(x + w / 2 - 24)} ${f(y + h / 2 + 4)} Td (${esc(name)}) Tj 0 -11 Td (${index + 1}${String(number).padStart(2, '0')}) Tj 0 -11 Td (${f((w * h) / 1000)} m2) Tj ET`);
    number++;
  }

  // Dimension strings along the bottom and left of the plan.
  ops.push('0.3 w 0 0 0 RG');
  const xs = [...new Set(all.map((r) => Math.round(r[0])))].sort((a, b) => a - b);
  const ys = [...new Set(all.map((r) => Math.round(r[1])))].sort((a, b) => a - b);
  for (let i = 0; i + 1 < xs.length; i++) {
    const a = xs[i];
    const b = xs[i + 1];
    const dy = plan[1] - 24;
    ops.push(`${a} ${dy} m ${b} ${dy} l S ${a - 3} ${dy - 3} m ${a + 3} ${dy + 3} l S`);
    ops.push(`BT /F1 6 Tf ${f((a + b) / 2 - 8)} ${dy + 3} Td (${(b - a) * 10}) Tj ET`);
  }
  for (let i = 0; i + 1 < ys.length; i++) {
    const a = ys[i];
    const b = ys[i + 1];
    const dx = plan[0] - 24;
    ops.push(`${dx} ${a} m ${dx} ${b} l S ${dx - 3} ${a - 3} m ${dx + 3} ${a + 3} l S`);
  }
  return Buffer.from(ops.join('\n'), 'latin1');
}

function build() {
  const bin = (s) => Buffer.from(s, 'latin1');
  const objs = [bin(''), bin('')];
  const add = (body) => objs.push(typeof body === 'string' ? bin(body) : body);
  const catalog = 1;
  const pagesObj = 2;
  const font = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const kids = [];
  for (let i = 0; i < PAGES; i++) {
    const data = deflateSync(pageOps(i));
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

const pdf = build();
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, pdf);
console.log(`${out}: ${PAGES} pages, ${(pdf.length / 1e6).toFixed(1)} MB`);
