// Do Bluebeam markups look the same in redcolumn as in Bluebeam? Chrome's PDF viewer stands in for
// Bluebeam: both draw the appearance stream saved in the file, while redcolumn draws its own version
// from the annotation's values. Runs before desktop installers are built (release.yml), not on pull
// requests. See e2e/README.md.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import { limitsFor } from './accepted.ts';
import { compare, crop, type Limits } from './compare.ts';
import { makeFixture } from './fixture.ts';
import { readItems, type Item } from './items.ts';
import { report, writeBundle, type Row, type ValueCheck } from './report.ts';
import { chromeShots, redcolumnShots } from './render.ts';
import { makeTempDir } from '../../scripts/lib/safe-node.mjs';
import { measurementLabel } from '../../packages/markup/src/render.ts';
import type { Markup } from '../../packages/markup/src/model.ts';
import type { Scale } from '../../packages/measure/src/scale.ts';

/** Both pictures are resampled to this many pixels per point. */
const PX = 2;
/** Space kept round each markup's /Rect, in points: a label or cap drawn just outside it still counts. */
const MARGIN = 6;
/** Radius 3 px is 1.5 pt: enough for antialiasing, rounding and the two engines' fonts. */
const LIMITS: Limits = { radius: 3, share: 0.08, cluster: 30, ink: 0.25 };

const OUT = resolve(import.meta.dirname, '../visual-report');
const SITE_COMPAT = resolve(import.meta.dirname, '../../apps/web/public/markup-compatibility');

function sameMeasurement(expected: string, actual: string | null): boolean {
  if (!actual) return false;
  const normFi = (s: string) => s.trim().replace(/'-0\s+/g, "'-");
  if (normFi(expected) === normFi(actual)) return true;
  const parse = (s: string) => {
    const m = /^(-?[\d,]*\.?\d+)\s*(.*)$/.exec(s.trim());
    if (!m) return null;
    const digits = m[1]!.replace(/,/g, '');
    const step = 10 ** -(digits.split('.')[1]?.length ?? 0);
    return { n: Number(digits), unit: m[2]!.trim().toLowerCase().replace(/^m²$/, 'sq m').replace(/^m³$/, 'cu m'), step };
  };
  const a = parse(expected);
  const b = parse(actual);
  if (!a || !b) return false;
  if (a.unit !== b.unit) return false;
  const tol = Math.max(a.step * 1.5, Math.abs(a.n) * 0.005);
  return Math.abs(a.n - b.n) <= tol;
}

test('Bluebeam markups look the same in redcolumn as in Chrome', async ({ baseURL }) => {
  const work = makeTempDir('rc-visual-');
  try {
    // A maintainer can point the check at a real drawing. It stays on their machine.
    const real = process.env.BLUEBEAM_VISUAL_PDF;
    const fixture = real ? null : await makeFixture();
    const bytes = fixture ? fixture.bytes : readFileSync(real!);
    const file = join(work, 'bluebeam-visual.pdf');
    writeFileSync(file, bytes);
    const { pages, items } = await readItems(bytes, fixture?.names);
    expect(items.length, 'no markups to compare').toBeGreaterThan(0);

    const reference = await chromeShots(bytes, pages, PX, work);
    const ours = await redcolumnShots(baseURL!, file, pages, PX);

    const rows: Row[] = items.map((item) => {
      const page = pages[item.pageIndex]!;
      const box: Item['box'] = [Math.max(0, item.box[0] - MARGIN), Math.max(0, item.box[1] - MARGIN), Math.min(page.width, item.box[2] + MARGIN), Math.min(page.height, item.box[3] + MARGIN)];
      const [chrome, redcolumn] = [reference[item.pageIndex]!, ours.shots[item.pageIndex]!].map((s) => crop(s.image, s.origin, s.scale, box, PX));
      const { limits, accepted } = limitsFor(item.name, LIMITS, !!real);
      const result = compare(chrome!, redcolumn!, limits);
      const problems = [...result.problems];
      // A markup redcolumn did not import is drawn from its saved appearance, so it would look right
      // while being impossible to select or edit. A markup is here if one of its points is (a count
      // is one markup with a point per tick) or their middle is (a turned markup keeps its points
      // unturned, so they can all fall outside).
      const inside = ([x, y]: [number, number]) => x >= box[0] && x <= box[2] && y >= box[1] && y <= box[3];
      const matched =
        (item.nm ? ours.markups.find((m) => m.pageIndex === item.pageIndex && m.nm === item.nm) : undefined) ??
        ours.markups.find((m) => {
          if (m.pageIndex !== item.pageIndex || !m.points.length) return false;
          const middle = (axis: 0 | 1) => (Math.min(...m.points.map((p) => p[axis])) + Math.max(...m.points.map((p) => p[axis]))) / 2;
          return m.points.some(inside) || inside([middle(0), middle(1)]);
        });
      const imported = !!matched;
      if (fixture && !imported) problems.push('redcolumn did not import it as a markup');

      let valueCheck: ValueCheck | undefined;
      if (item.expectedValue && matched) {
        const m = matched.markup as Markup;
        const lbl = measurementLabel({ ...m, style: { ...m.style, showLabel: true } }, matched.scale as Scale | undefined);
        const actual = lbl?.text ?? null;
        const pass = sameMeasurement(item.expectedValue, actual);
        valueCheck = { expected: item.expectedValue, actual, pass };
        if (!pass) problems.push(`measurement value differs: Bluebeam "${item.expectedValue}", redcolumn "${actual ?? 'none'}"`);
      }

      return {
        name: item.name,
        category: item.category,
        subtype: item.subtype,
        intent: item.intent,
        rotated: item.rotated,
        imported,
        page: item.pageIndex + 1,
        rotate: page.rotate,
        chrome: chrome!,
        redcolumn: redcolumn!,
        result,
        valueCheck,
        problems,
        accepted: accepted.map((a) => a.reason),
      };
    });

    const sourceLabel = real ? 'Bluebeam Revu 19-page visual specimen' : 'Generated Bluebeam fixture (e2e/visual/fixture.ts)';
    mkdirSync(OUT, { recursive: true });
    writeFileSync(join(OUT, 'index.html'), report(rows, sourceLabel));
    writeBundle(OUT, rows, sourceLabel);
    if (process.env.PUBLISH_COMPAT === '1') {
      writeBundle(SITE_COMPAT, rows, sourceLabel);
      console.log(`Published compatibility bundle to ${SITE_COMPAT}`);
    }
    const failures = rows.filter((r) => r.problems.length).map((r) => `  ${r.name}, page ${r.page} (turned ${r.rotate}°): ${r.problems.join('; ')}`);
    console.log(`Compared ${rows.length} markups. Report: ${join(OUT, 'index.html')}`);
    expect(failures.length, `${failures.length} markup(s) do not look as they do in Chrome:\n${failures.join('\n')}\nSide by side: ${join(OUT, 'index.html')}\n`).toBe(0);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
