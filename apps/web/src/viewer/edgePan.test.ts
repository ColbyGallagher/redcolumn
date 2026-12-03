import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  EDGE_PAN_EDGE_SPEED,
  EDGE_PAN_MAX_DT,
  EDGE_PAN_MAX_SPEED,
  EDGE_PAN_ZONE_PX,
  EdgePanTracker,
  edgePanAxis,
  edgePanStep,
  type PanBounds,
} from './edgePan.ts';

const BOUNDS: PanBounds = { minX: 0, maxX: 800, minY: 0, maxY: 600 };

describe('edgePanAxis', () => {
  it('returns zero inside the safe interior', () => {
    assert.equal(edgePanAxis(400, 0, 800), 0);
    assert.equal(edgePanAxis(EDGE_PAN_ZONE_PX, 0, 800), 0);
    assert.equal(edgePanAxis(800 - EDGE_PAN_ZONE_PX, 0, 800), 0);
  });

  it('eases in quadratically near either edge and ramps calmly past the edge', () => {
    // Halfway into the left zone -> t = 0.5 -> 0.25 * edge speed, positive panX.
    assert.equal(edgePanAxis(EDGE_PAN_ZONE_PX / 2, 0, 800), EDGE_PAN_EDGE_SPEED * 0.25);
    // Right at the right edge -> t = 1 -> -edge speed.
    assert.equal(edgePanAxis(800, 0, 800), -EDGE_PAN_EDGE_SPEED);
    // Half a zone past the right edge -> midpoint between edge speed and max speed.
    assert.equal(edgePanAxis(800 + EDGE_PAN_ZONE_PX / 2, 0, 800), -(EDGE_PAN_EDGE_SPEED + EDGE_PAN_MAX_SPEED) / 2);
    // Far outside the left edge -> capped at +max speed.
    assert.equal(edgePanAxis(-500, 0, 800), EDGE_PAN_MAX_SPEED);
    // Far outside the right edge -> capped at -max speed.
    assert.equal(edgePanAxis(1500, 0, 800), -EDGE_PAN_MAX_SPEED);
  });

  it('shrinks the hot zone on narrow panes so the centre stays calm', () => {
    // 100 px wide pane -> effective zone is 25 px, so 30..70 is dead centre.
    assert.equal(edgePanAxis(50, 0, 100), 0);
    assert.equal(edgePanAxis(25, 0, 100), 0);
    assert.equal(edgePanAxis(75, 0, 100), 0);
    assert.ok(edgePanAxis(10, 0, 100) > 0);
    assert.ok(edgePanAxis(90, 0, 100) < 0);
  });
});

describe('EdgePanTracker', () => {
  it('does not pan on a stationary press inside an edge zone', () => {
    const t = new EdgePanTracker();
    t.reset(10, 300, BOUNDS);
    assert.deepEqual(t.velocity(10, 300, BOUNDS), { vx: 0, vy: 0 });
    // Tiny jitter under arm threshold still does not pan.
    t.update(12, 300, BOUNDS);
    assert.deepEqual(t.velocity(12, 300, BOUNDS), { vx: 0, vy: 0 });
  });

  it('does not pan when starting near an edge and dragging inward', () => {
    const t = new EdgePanTracker();
    t.reset(790, 300, BOUNDS);
    t.update(775, 300, BOUNDS);
    assert.deepEqual(t.velocity(775, 300, BOUNDS), { vx: 0, vy: 0 });
  });

  it('arms when starting near an edge and dragging further toward or past it', () => {
    const t = new EdgePanTracker();
    t.reset(785, 300, BOUNDS);
    t.update(792, 300, BOUNDS);
    const v = t.velocity(792, 300, BOUNDS);
    assert.ok(v.vx < 0, 'should pan right when dragging further toward the right edge');
    assert.equal(v.vy, 0);
  });

  it('re-arms an edge after leaving its hot zone and coming back', () => {
    const t = new EdgePanTracker();
    t.reset(785, 300, BOUNDS);
    t.update(700, 300, BOUNDS);
    assert.deepEqual(t.velocity(700, 300, BOUNDS), { vx: 0, vy: 0 });
    t.update(790, 300, BOUNDS);
    assert.ok(t.velocity(790, 300, BOUNDS).vx < 0);
  });

  it('pans diagonally when dragging from the interior into a corner', () => {
    const t = new EdgePanTracker();
    t.reset(400, 300, BOUNDS);
    t.update(795, 595, BOUNDS);
    const v = t.velocity(795, 595, BOUNDS);
    assert.ok(v.vx < 0);
    assert.ok(v.vy < 0);
  });

  it('respects ruler insets on top and left', () => {
    const withRulers: PanBounds = { minX: 18, maxX: 800, minY: 18, maxY: 600 };
    const t = new EdgePanTracker();
    t.reset(400, 300, withRulers);
    // 25 px from canvas left is only 7 px from the ruler edge -> inside left hot zone.
    t.update(25, 300, withRulers);
    assert.ok(t.velocity(25, 300, withRulers).vx > 0);
  });
});

describe('edgePanStep', () => {
  it('caps dt and clamps pan to the scrollable range', () => {
    const step = edgePanStep(
      { x: -100, y: -50 },
      { vx: -400, vy: 400 },
      1.0, // huge pause -> capped to EDGE_PAN_MAX_DT (0.05s) -> dx = -20, dy = +20
      { lo: -115, hi: 24 },
      { lo: -500, hi: 24 },
    );
    assert.equal(step.panX, -115); // clamped at lo (-100 - 20 = -120 -> -115)
    assert.equal(step.panY, -50 + 400 * EDGE_PAN_MAX_DT);
    assert.equal(step.changed, true);
  });

  it('reports changed=false when already at the scrollable edge', () => {
    const step = edgePanStep({ x: -115, y: 24 }, { vx: -400, vy: 400 }, 0.016, { lo: -115, hi: 24 }, { lo: -500, hi: 24 });
    assert.equal(step.changed, false);
    assert.equal(step.panX, -115);
    assert.equal(step.panY, 24);
  });
});
