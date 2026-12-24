// The side-by-side HTML report: one self-contained file, failures first.
import { PNG } from 'pngjs';
import type { Image, Result } from './compare.ts';

export interface Row {
  name: string;
  page: number;
  rotate: number;
  chrome: Image;
  redcolumn: Image;
  result: Result;
  problems: string[];
  accepted: string[];
}

const escape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function dataUri(image: Image): string {
  const png = new PNG({ width: image.width, height: image.height });
  png.data = Buffer.from(image.data);
  return `data:image/png;base64,${PNG.sync.write(png).toString('base64')}`;
}

export function report(rows: Row[], source: string): string {
  const failed = rows.filter((r) => r.problems.length);
  const section = (r: Row) => {
    const { result: v } = r;
    const picture = (image: Image, caption: string) => `<figure><img width="${image.width}" src="${dataUri(image)}" alt="${caption}"><figcaption>${caption}</figcaption></figure>`;
    return `<section class="${r.problems.length ? 'fail' : 'pass'}">
<h2>${r.problems.length ? 'FAIL' : 'pass'}: ${escape(r.name)} <small>page ${r.page}, turned ${r.rotate}°</small></h2>
${r.problems.map((p) => `<p class="problem">${escape(p)}</p>`).join('')}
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
