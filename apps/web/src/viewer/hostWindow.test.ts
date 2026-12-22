import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { hostWindowOf, pixelRatioOf } from './hostWindow.ts';

describe('hostWindowOf', () => {
  const main = { name: 'main' };
  const popup = { name: 'popup' };

  it("is the window of the element's own document", () => {
    assert.equal(hostWindowOf({ ownerDocument: { defaultView: popup } }, main), popup);
  });

  it('falls back to the app window for a detached element or none', () => {
    assert.equal(hostWindowOf({ ownerDocument: { defaultView: null } }, main), main);
    assert.equal(hostWindowOf({ ownerDocument: null }, main), main);
    assert.equal(hostWindowOf(null, main), main);
  });
});

describe('pixelRatioOf', () => {
  it("reads the window's own ratio, so a window on a 2x screen draws at 2x", () => {
    assert.equal(pixelRatioOf({ devicePixelRatio: 2 }), 2);
    assert.equal(pixelRatioOf({ devicePixelRatio: 1.25 }), 1.25);
  });

  it('is 1 when the window reports none, zero or a non-number', () => {
    assert.equal(pixelRatioOf({}), 1);
    assert.equal(pixelRatioOf(null), 1);
    assert.equal(pixelRatioOf({ devicePixelRatio: 0 }), 1);
    assert.equal(pixelRatioOf({ devicePixelRatio: Number.NaN }), 1);
  });
});
