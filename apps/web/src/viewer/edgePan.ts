/**
 * Calm edge auto-pan while dragging a markup or handle near (or past) the visible edge of the
 * viewer. Pure screen-space math with no DOM dependencies so it can be unit-tested directly.
 */

export interface PanBounds {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

/** Hot-zone width inside each visible edge, in CSS px. */
export const EDGE_PAN_ZONE_PX = 40;
/** Minimum drag distance (CSS px) before edge auto-pan can engage. */
export const EDGE_PAN_ARM_PX = 4;
/** Calm pan speed (CSS px/s) right at the visible edge. */
export const EDGE_PAN_EDGE_SPEED = 320;
/** Calm maximum pan speed (CSS px/s) when dragging well outside the visible edge. */
export const EDGE_PAN_MAX_SPEED = 680;
/** Cap on frame delta time (seconds) so a slow frame never jumps the view. */
export const EDGE_PAN_MAX_DT = 0.05;

/** Effective hot-zone width for an axis of length `span`, keeping a dead centre on narrow panes. */
export function effectiveZone(span: number, zone = EDGE_PAN_ZONE_PX): number {
  return span > 0 ? Math.min(zone, span * 0.25) : 0;
}

/**
 * Signed pan velocity (CSS px/s) along one axis for a pointer at `pos` over `[min, max]`.
 * Positive moves content right/down (revealing what is to the left/top); negative moves content
 * left/up (revealing what is to the right/bottom).
 */
export function edgePanAxis(pos: number, min: number, max: number, zone = EDGE_PAN_ZONE_PX): number {
  const z = effectiveZone(max - min, zone);
  if (z <= 0) return 0;
  const speed = (depth: number) => {
    if (depth <= z) {
      const t = depth / z;
      return EDGE_PAN_EDGE_SPEED * t * t;
    }
    const extra = Math.min(1, (depth - z) / z);
    return EDGE_PAN_EDGE_SPEED + (EDGE_PAN_MAX_SPEED - EDGE_PAN_EDGE_SPEED) * extra;
  };
  if (pos < min + z) return speed(min + z - pos);
  if (pos > max - z) return -speed(pos - (max - z));
  return 0;
}

/**
 * Tracks a single drag gesture so clicking or dragging inward from a handle that already sits near
 * a viewport edge never pans unexpectedly, while dragging toward or past any edge pans calmly.
 */
export class EdgePanTracker {
  private start = { x: 0, y: 0 };
  private moved = false;
  private blocked = { left: false, right: false, top: false, bottom: false };

  reset(x: number, y: number, bounds: PanBounds, zone = EDGE_PAN_ZONE_PX) {
    this.start = { x, y };
    this.moved = false;
    const zx = effectiveZone(bounds.maxX - bounds.minX, zone);
    const zy = effectiveZone(bounds.maxY - bounds.minY, zone);
    this.blocked = {
      left: zx > 0 && x < bounds.minX + zx,
      right: zx > 0 && x > bounds.maxX - zx,
      top: zy > 0 && y < bounds.minY + zy,
      bottom: zy > 0 && y > bounds.maxY - zy,
    };
  }

  update(x: number, y: number, bounds: PanBounds, zone = EDGE_PAN_ZONE_PX) {
    if (!this.moved && Math.hypot(x - this.start.x, y - this.start.y) >= EDGE_PAN_ARM_PX) {
      this.moved = true;
    }
    const zx = effectiveZone(bounds.maxX - bounds.minX, zone);
    const zy = effectiveZone(bounds.maxY - bounds.minY, zone);
    if (this.blocked.left && (x >= bounds.minX + zx || x <= this.start.x - EDGE_PAN_ARM_PX || x <= bounds.minX)) {
      this.blocked.left = false;
    }
    if (this.blocked.right && (x <= bounds.maxX - zx || x >= this.start.x + EDGE_PAN_ARM_PX || x >= bounds.maxX)) {
      this.blocked.right = false;
    }
    if (this.blocked.top && (y >= bounds.minY + zy || y <= this.start.y - EDGE_PAN_ARM_PX || y <= bounds.minY)) {
      this.blocked.top = false;
    }
    if (this.blocked.bottom && (y <= bounds.maxY - zy || y >= this.start.y + EDGE_PAN_ARM_PX || y >= bounds.maxY)) {
      this.blocked.bottom = false;
    }
  }

  velocity(x: number, y: number, bounds: PanBounds, zone = EDGE_PAN_ZONE_PX): { vx: number; vy: number } {
    if (!this.moved) return { vx: 0, vy: 0 };
    let vx = edgePanAxis(x, bounds.minX, bounds.maxX, zone);
    let vy = edgePanAxis(y, bounds.minY, bounds.maxY, zone);
    if ((vx > 0 && this.blocked.left) || (vx < 0 && this.blocked.right)) vx = 0;
    if ((vy > 0 && this.blocked.top) || (vy < 0 && this.blocked.bottom)) vy = 0;
    return { vx, vy };
  }
}

/** One frame's pan step (CSS px), clamped to the scrollable pan range so the view never drifts past the page. */
export function edgePanStep(
  pan: { x: number; y: number },
  vel: { vx: number; vy: number },
  dtSeconds: number,
  rangeX: { lo: number; hi: number },
  rangeY: { lo: number; hi: number },
): { panX: number; panY: number; changed: boolean } {
  const dt = Math.max(0, Math.min(EDGE_PAN_MAX_DT, dtSeconds));
  const panX = Math.max(rangeX.lo, Math.min(rangeX.hi, pan.x + vel.vx * dt));
  const panY = Math.max(rangeY.lo, Math.min(rangeY.hi, pan.y + vel.vy * dt));
  return { panX, panY, changed: panX !== pan.x || panY !== pan.y };
}
