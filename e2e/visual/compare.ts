// Compares two renderings of one markup. Pixel-for-pixel would fail on antialiasing and on the two
// engines' fonts, so it asks of each inked pixel: is there ink of about the same colour within a
// short distance in the other picture? What has no partner is "missing" (only Chrome drew it) or
// "extra" (only redcolumn did).

/** RGBA pixels, row by row. */
export interface Image {
  width: number;
  height: number;
  data: Uint8Array;
}

export interface Limits {
  /** How far a partner may be, in pixels. */
  radius: number;
  /** Largest share of the markup's ink that may be missing or extra. */
  share: number;
  /** Most unpartnered pixels in any one small window: a lost hook or a stray word, however big the markup. */
  cluster: number;
  /** Largest relative difference in the total amount of ink: tells a 20% dot hatch from a 30% one. */
  ink: number;
}

export interface Result {
  missing: number;
  extra: number;
  missingCluster: number;
  extraCluster: number;
  /** redcolumn's ink over Chrome's, minus 1. */
  ink: number;
  /** One line per limit broken; empty when the markup passes. */
  problems: string[];
  diff: Image;
}

/** Side of the square that `cluster` counts in, in pixels (8 pt at 2 px/pt). */
const WINDOW = 16;
/** Darkness (0-255) a pixel needs to need a partner, and to serve as one. */
const STRONG = 90;
const FAINT = 40;

const darkness = (d: Uint8Array, i: number) => 255 - Math.min(d[i]!, d[i + 1]!, d[i + 2]!);

/** Whether two inked pixels are the same colour, however pale antialiasing has made either. */
function sameHue(a: Uint8Array, i: number, b: Uint8Array, j: number): boolean {
  const u = [255 - a[i]!, 255 - a[i + 1]!, 255 - a[i + 2]!];
  const v = [255 - b[j]!, 255 - b[j + 1]!, 255 - b[j + 2]!];
  const dot = u[0]! * v[0]! + u[1]! * v[1]! + u[2]! * v[2]!;
  return dot >= 0.93 * Math.hypot(...u) * Math.hypot(...v);
}

/** A mask of the strongly inked pixels in `from` that have no partner in `to`. */
function unpartnered(from: Image, to: Image, radius: number): { mask: Uint8Array; share: number } {
  const { width, height } = from;
  const mask = new Uint8Array(width * height);
  let inked = 0;
  let alone = 0;
  const reach = Math.ceil(radius);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      if (darkness(from.data, i) < STRONG) continue;
      inked++;
      let found = false;
      for (let dy = -reach; dy <= reach && !found; dy++)
        for (let dx = -reach; dx <= reach && !found; dx++) {
          const [px, py] = [x + dx, y + dy];
          if (px < 0 || py < 0 || px >= width || py >= height || dx * dx + dy * dy > radius * radius) continue;
          const j = (py * width + px) * 4;
          found = darkness(to.data, j) >= FAINT && sameHue(from.data, i, to.data, j);
        }
      if (!found) {
        mask[y * width + x] = 1;
        alone++;
      }
    }
  // A few stray pixels of a nearly empty crop are not "100% missing".
  return { mask, share: alone / Math.max(inked, 200) };
}

/** The most set pixels in any WINDOW x WINDOW square. */
function worstWindow(mask: Uint8Array, width: number, height: number): number {
  const sum = new Int32Array((width + 1) * (height + 1));
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) sum[(y + 1) * (width + 1) + x + 1] = mask[y * width + x]! + sum[y * (width + 1) + x + 1]! + sum[(y + 1) * (width + 1) + x]! - sum[y * (width + 1) + x]!;
  const w = Math.min(WINDOW, width);
  const h = Math.min(WINDOW, height);
  let worst = 0;
  for (let y = 0; y + h <= height; y++)
    for (let x = 0; x + w <= width; x++) worst = Math.max(worst, sum[(y + h) * (width + 1) + x + w]! - sum[y * (width + 1) + x + w]! - sum[(y + h) * (width + 1) + x]! + sum[y * (width + 1) + x]!);
  return worst;
}

function totalInk(img: Image): number {
  let total = 0;
  for (let i = 0; i < img.data.length; i += 4) total += darkness(img.data, i);
  return total / 255;
}

export function compare(chrome: Image, redcolumn: Image, limits: Limits): Result {
  const gone = unpartnered(chrome, redcolumn, limits.radius);
  const added = unpartnered(redcolumn, chrome, limits.radius);
  const missingCluster = worstWindow(gone.mask, chrome.width, chrome.height);
  const extraCluster = worstWindow(added.mask, chrome.width, chrome.height);
  const reference = totalInk(chrome);
  const ink = reference > 0 ? totalInk(redcolumn) / reference - 1 : 0;

  const pct = (v: number) => `${(v * 100).toFixed(1)}%`;
  const problems: string[] = [];
  if (reference < 20) problems.push('Chrome drew nothing here, so there is nothing to compare');
  if (gone.share > limits.share) problems.push(`${pct(gone.share)} of what Chrome draws is missing (limit ${pct(limits.share)})`);
  if (added.share > limits.share) problems.push(`${pct(added.share)} of what redcolumn draws is not in Chrome (limit ${pct(limits.share)})`);
  if (missingCluster > limits.cluster) problems.push(`a part is missing: ${missingCluster} px in one spot (limit ${limits.cluster})`);
  if (extraCluster > limits.cluster) problems.push(`something extra is drawn: ${extraCluster} px in one spot (limit ${limits.cluster})`);
  if (Math.abs(ink) > limits.ink) problems.push(`redcolumn draws ${pct(Math.abs(ink))} ${ink > 0 ? 'more' : 'less'} ink (limit ${pct(limits.ink)})`);

  // Chrome's picture faded, with missing pixels in magenta and extra ones in blue.
  const data = new Uint8Array(chrome.data.length);
  for (let p = 0; p < chrome.width * chrome.height; p++) {
    const i = p * 4;
    const paint = gone.mask[p] ? [220, 0, 200] : added.mask[p] ? [0, 90, 255] : [0, 1, 2].map((c) => 255 - (255 - chrome.data[i + c]!) * 0.2);
    data.set([...paint, 255], i);
  }
  return { missing: gone.share, extra: added.share, missingCluster, extraCluster, ink, problems, diff: { width: chrome.width, height: chrome.height, data } };
}

/** The `box` (in points) of a picture whose page starts at `origin` with `scale` pixels per point, resampled to `out` pixels per point. */
export function crop(src: Image, origin: [number, number], scale: [number, number], box: [number, number, number, number], out: number): Image {
  const width = Math.max(1, Math.round((box[2] - box[0]) * out));
  const height = Math.max(1, Math.round((box[3] - box[1]) * out));
  const data = new Uint8Array(width * height * 4);
  const sample = (x: number, y: number, c: number) => (x < 0 || y < 0 || x >= src.width || y >= src.height ? 255 : src.data[(y * src.width + x) * 4 + c]!);
  // Each output pixel averages a 2 x 2 spread of bilinear samples, which keeps thin lines when shrinking.
  const bilinear = (x: number, y: number, c: number) => {
    const [x0, y0] = [Math.floor(x), Math.floor(y)];
    const [fx, fy] = [x - x0, y - y0];
    return (sample(x0, y0, c) * (1 - fx) + sample(x0 + 1, y0, c) * fx) * (1 - fy) + (sample(x0, y0 + 1, c) * (1 - fx) + sample(x0 + 1, y0 + 1, c) * fx) * fy;
  };
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      for (let c = 0; c < 3; c++) {
        let total = 0;
        for (const [ox, oy] of [[0.25, 0.25], [0.75, 0.25], [0.25, 0.75], [0.75, 0.75]] as const)
          total += bilinear(origin[0] + (box[0] + (x + ox) / out) * scale[0] - 0.5, origin[1] + (box[1] + (y + oy) / out) * scale[1] - 0.5, c);
        data[i + c] = Math.round(total / 4);
      }
      data[i + 3] = 255;
    }
  return { width, height, data };
}
