// Do Bluebeam markups look the same in redcolumn as in Bluebeam? Chrome's PDF viewer stands in for
// Bluebeam: both draw the appearance stream saved in the file, while redcolumn draws its own version
// from the annotation's values. Runs before desktop installers are built (release.yml), not on pull
// requests. See e2e/README.md.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import { limitsFor } from './accepted.ts';
import { compare, crop, type Limits } from './compare.ts';
import { makeFixture } from './fixture.ts';
import { readItems, type Item } from './items.ts';
import { report, type Row } from './report.ts';
import { chromeShots, redcolumnShots } from './render.ts';

/** Both pictures are resampled to this many pixels per point. */
const PX = 2;
/** Space kept round each markup's /Rect, in points: a label or cap drawn just outside it still counts. */
const MARGIN = 6;
/** Radius 3 px is 1.5 pt: enough for antialiasing, rounding and the two engines' fonts. */
const LIMITS: Limits = { radius: 3, share: 0.08, cluster: 30, ink: 0.25 };

const OUT = resolve(import.meta.dirname, '../visual-report');

test('Bluebeam markups look the same in redcolumn as in Chrome', async ({ baseURL }) => {
  const work = mkdtempSync(join(tmpdir(), 'rc-visual-'));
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
      const imported = ours.markups.some((m) => {
        const middle = (axis: 0 | 1) => (Math.min(...m.points.map((p) => p[axis])) + Math.max(...m.points.map((p) => p[axis]))) / 2;
        return m.pageIndex === item.pageIndex && (m.points.some(inside) || inside([middle(0), middle(1)]));
      });
      if (fixture && !imported) problems.push('redcolumn did not import it as a markup');
      return { name: item.name, page: item.pageIndex + 1, rotate: page.rotate, chrome: chrome!, redcolumn: redcolumn!, result, problems, accepted: accepted.map((a) => a.reason) };
    });

    mkdirSync(OUT, { recursive: true });
    writeFileSync(join(OUT, 'index.html'), report(rows, real ? 'A local file (BLUEBEAM_VISUAL_PDF)' : 'The generated fixture (e2e/visual/fixture.ts)'));
    const failures = rows.filter((r) => r.problems.length).map((r) => `  ${r.name}, page ${r.page} (turned ${r.rotate}°): ${r.problems.join('; ')}`);
    console.log(`Compared ${rows.length} markups. Report: ${join(OUT, 'index.html')}`);
    expect(failures.length, `${failures.length} markup(s) do not look as they do in Chrome:\n${failures.join('\n')}\nSide by side: ${join(OUT, 'index.html')}\n`).toBe(0);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
