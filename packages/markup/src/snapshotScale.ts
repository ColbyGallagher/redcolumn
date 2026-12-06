import { imageFrame } from './imageCrop';
import type { Markup, Point } from './model';

/**
 * A Snapshot's scale: its picture's size now against the size it was taken at
 * (`Markup.snapshotSize`). A pasted Snapshot is at 1 (100%). The whole picture is measured, so a
 * crop or a rotation does not change it.
 */

/** Smallest and largest scale the Scale field takes: 1% to 1000%. */
export const SNAPSHOT_SCALE_MIN = 0.01;
export const SNAPSHOT_SCALE_MAX = 10;

type Scalable = Pick<Markup, 'image' | 'points' | 'crop' | 'snapshotSize'>;

const usableSize = (m: Scalable) => {
  const s = m.snapshotSize;
  return m.image && s && s.width > 0 && s.height > 0 && Number.isFinite(s.width) && Number.isFinite(s.height) ? s : null;
};

/** The Snapshot's scale across (1 = the size it was taken at), or null for a markup that is not a Snapshot. */
export function snapshotScale(m: Scalable): number | null {
  const s = usableSize(m);
  if (!s) return null;
  const { full } = imageFrame(m);
  return full.w > 0 ? full.w / s.width : null;
}

/**
 * The change that sizes a Snapshot to `scale` times the size it was taken at, both ways (so a
 * stretched one gets its proportions back), about the middle of its box. A rotated or cropped
 * Snapshot keeps its rotation, its crop and its middle. Null when it is not a Snapshot or the
 * scale is outside 1% to 1000%.
 */
export function scaleSnapshot(m: Scalable, scale: number): Pick<Markup, 'points'> | null {
  const s = usableSize(m);
  if (!s || !(scale >= SNAPSHOT_SCALE_MIN && scale <= SNAPSHOT_SCALE_MAX)) return null;
  const { clip, full } = imageFrame(m);
  if (!(full.w > 0 && full.h > 0)) return null;
  // The box is the shown part of the picture, so it changes in the same proportion as the whole.
  const w = (clip.w * s.width * scale) / full.w;
  const h = (clip.h * s.height * scale) / full.h;
  const cx = clip.x + clip.w / 2;
  const cy = clip.y + clip.h / 2;
  const points: Point[] = [
    [cx - w / 2, cy - h / 2],
    [cx + w / 2, cy + h / 2],
  ];
  return { points };
}
