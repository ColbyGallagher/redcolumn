// The side-by-side HTML report + publishable JSON/PNG bundle for the website.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PNG } from 'pngjs';
import type { Image, Result } from './compare.ts';

export interface ValueCheck {
  expected: string;
  actual: string | null;
  pass: boolean;
}

export interface Row {
  name: string;
  category: string;
  subtype: string;
  intent: string;
  rotated: boolean;
  imported: boolean;
  page: number;
  rotate: number;
  chrome: Image;
  redcolumn: Image;
  result: Result;
  valueCheck?: ValueCheck;
  problems: string[];
  accepted: string[];
}

const escape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function pngBytes(image: Image): Buffer {
  const png = new PNG({ width: image.width, height: image.height });
  png.data = Buffer.from(image.data);
  return PNG.sync.write(png);
}

export function dataUri(image: Image): string {
  return `data:image/png;base64,${pngBytes(image).toString('base64')}`;
}

/** Writes `data.json` and cropped PNGs into `dir` for the Markup Compatibility website page. */
export function writeBundle(dir: string, rows: Row[], source: string): void {
  const imgDir = join(dir, 'img');
  rmSync(imgDir, { recursive: true, force: true });
  mkdirSync(imgDir, { recursive: true });
  const items = rows.map((r, i) => {
    const id = `m-${String(i + 1).padStart(3, '0')}`;
    writeFileSync(join(imgDir, `${id}-ref.png`), pngBytes(r.chrome));
    writeFileSync(join(imgDir, `${id}-rc.png`), pngBytes(r.redcolumn));
    writeFileSync(join(imgDir, `${id}-diff.png`), pngBytes(r.result.diff));
    const status = r.problems.length ? 'fail' : r.accepted.length ? 'accepted' : 'pass';
    return {
      id,
      name: r.name,
      category: r.category,
      subtype: r.subtype,
      intent: r.intent,
      page: r.page,
      rotate: r.rotate,
      rotated: r.rotated,
      status,
      imported: r.imported,
      visualPass: r.result.problems.length === 0,
      valueCheck: r.valueCheck ?? null,
      problems: r.problems,
      accepted: r.accepted,
      metrics: {
        missing: Math.round(r.result.missing * 1000) / 10,
        extra: Math.round(r.result.extra * 1000) / 10,
        missingCluster: r.result.missingCluster,
        extraCluster: r.result.extraCluster,
        ink: Math.round(r.result.ink * 1000) / 10,
      },
      images: {
        ref: `img/${id}-ref.png`,
        rc: `img/${id}-rc.png`,
        diff: `img/${id}-diff.png`,
        width: r.chrome.width,
        height: r.chrome.height,
      },
    };
  });
  const payload = {
    generatedAt: new Date().toISOString(),
    source,
    summary: {
      total: items.length,
      passed: items.filter((x) => x.status === 'pass').length,
      accepted: items.filter((x) => x.status === 'accepted').length,
      failed: items.filter((x) => x.status === 'fail').length,
      imported: items.filter((x) => x.imported).length,
      measuredTotal: items.filter((x) => x.valueCheck).length,
      measuredPassed: items.filter((x) => x.valueCheck?.pass).length,
      pages: Math.max(0, ...items.map((x) => x.page)),
    },
    items,
  };
  writeFileSync(join(dir, 'data.json'), JSON.stringify(payload, null, 2));
}

export function report(rows: Row[], source: string): string {
  const failed = rows.filter((r) => r.problems.length);
  const section = (r: Row) => {
    const { result: v } = r;
    const picture = (image: Image, caption: string) => `<figure><img width="${image.width}" src="${dataUri(image)}" alt="${caption}"><figcaption>${caption}</figcaption></figure>`;
    const val = r.valueCheck
      ? `<p class="${r.valueCheck.pass ? 'accepted' : 'problem'}">Measurement: Bluebeam <strong>${escape(r.valueCheck.expected)}</strong> · redcolumn <strong>${escape(r.valueCheck.actual ?? 'none')}</strong> (${r.valueCheck.pass ? 'match' : 'mismatch'})</p>`
      : '';
    return `<section class="${r.problems.length ? 'fail' : 'pass'}">
<h2>${r.problems.length ? 'FAIL' : 'pass'}: ${escape(r.name)} <small>${escape(r.category)} · page ${r.page}, turned ${r.rotate}°</small></h2>
${r.problems.map((p) => `<p class="problem">${escape(p)}</p>`).join('')}
${val}
${r.accepted.map((a) => `<p class="accepted">Accepted difference: ${escape(a)}</p>`).join('')}
<div class="pictures">${picture(r.chrome, 'Chrome')}${picture(r.redcolumn, 'redcolumn')}${picture(v.diff, 'difference')}</div>
<p class="numbers">missing ${(v.missing * 100).toFixed(1)}% (worst spot ${v.missingCluster} px) · extra ${(v.extra * 100).toFixed(1)}% (worst spot ${v.extraCluster} px) · ink ${v.ink >= 0 ? '+' : ''}${(v.ink * 100).toFixed(1)}%</p>
</section>`;
  };
  return `<!doctype html><meta charset="utf-8"><title>Bluebeam visual check</title>
<style>
body{font:14px/1.4 system-ui,sans-serif;margin:24px;background:#f4f4f4;color:#111}
section{background:#fff;border-left:6px solid #2a7d2a;padding:8px 16px;margin:12px 0}
section.fail{border-color:#c00}
h2{font-size:15px;margin:4px 0}h2 small{font-weight:normal;color:#666}
.pictures{display:flex;gap:12px;flex-wrap:wrap;align-items:flex-start}
figure{margin:0}img{border:1px solid #ccc;max-width:100%;height:auto;background:#fff}
figcaption,.numbers{color:#666;font-size:12px}.problem{color:#c00;margin:2px 0}.accepted{color:#8a5a00;margin:2px 0}
</style>
<h1>Bluebeam visual check: ${failed.length ? `${failed.length} of ${rows.length} markups differ` : `all ${rows.length} markups match`}</h1>
<p>${escape(source)}. Left: Chrome's PDF viewer, which draws the saved appearance as Bluebeam does. Middle: redcolumn. Right: magenta is missing from redcolumn, blue is only in redcolumn.</p>
${[...failed, ...rows.filter((r) => !r.problems.length)].map(section).join('\n')}
`;
}
