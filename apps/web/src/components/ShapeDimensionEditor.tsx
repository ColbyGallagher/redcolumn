import { msg } from '@nb/i18n';
import { useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { DIMENSION_FONT_PX, shapeDimensions, withShapeDimension, type Markup, type MarkupDocument } from '@nb/markup';
import { METERS_PER_UNIT, parseLength } from '@nb/measure';
import type { TileViewer } from '../viewer/TileViewer';
import { useViewChange } from '../viewer/useViewChange';
import { useCommitOnRequest } from './openEditors';

interface Props {
  markup: Markup;
  /** The dimension's key from `shapeDimensions`. */
  dimension: string;
  store: MarkupDocument;
  viewer: TileViewer;
  onDone: () => void;
}

/**
 * In-place editor over a selected shape's on-screen dimension. Enter commits (staying open with an
 * error outline if invalid), Escape cancels, and blur commits when valid or closes.
 */
export function ShapeDimensionEditor({ markup, dimension, store, viewer, onDone }: Props) {
  useViewChange(viewer);
  const scale = store.scaleOf(markup);
  const zoom = viewer.zoomFor(markup.pageIndex);
  const dim = shapeDimensions(markup, scale, zoom).find((d) => d.key === dimension);
  const shown = dim?.value ?? '';
  const ref = useRef<HTMLInputElement>(null);
  const [value, setValue] = useState(shown);
  const [invalid, setInvalid] = useState(false);
  const done = useRef(false);

  useLayoutEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);

  const close = () => {
    if (done.current) return;
    done.current = true;
    onDone();
  };

  /** Applies the typed text. False only when it stays open because the text is invalid. */
  const commit = (keepOpenOnInvalid: boolean): boolean => {
    if (done.current) return true;
    const typed = (ref.current?.value ?? value).trim();
    const live = store.get(markup.id);
    if (!dim || !live || !typed || typed === shown) {
      close();
      return true;
    }
    let next: number | null;
    if (dim.kind === 'angle') {
      const degrees = Number(typed.replace(/°$/, ''));
      next = Number.isFinite(degrees) ? degrees : null;
    } else {
      const length = parseLength(typed, scale.unit);
      next = length === null ? null : length * METERS_PER_UNIT[scale.unit];
    }
    const patch = next === null ? null : withShapeDimension(live, dim, next, store.scaleOf(live));
    if (!patch) {
      if (keepOpenOnInvalid) {
        setInvalid(true);
        return false;
      }
      close();
      return true;
    }
    done.current = true;
    store.checkpoint();
    store.update(live.id, patch);
    onDone();
    return true;
  };

  useCommitOnRequest(() => commit(false));

  if (!dim) return null;
  const [x, y] = viewer.pageToClient([dim.at[0], dim.at[1]], markup.pageIndex);
  const isAngle = dim.kind === 'angle';

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    e.stopPropagation();
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      close();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (!commit(true)) ref.current?.select();
    }
  };

  const label = { length: msg('Set Length'), angle: msg('Set Angle'), width: msg('Set Width'), height: msg('Set Height'), radius: msg('Set Radius') }[dim.kind];
  return (
    <input
      ref={ref}
      type="text"
      className={`text-editor measure-length-editor shape-dimension-editor${invalid ? ' invalid' : ''}`}
      aria-label={label}
      aria-invalid={invalid ? true : undefined}
      title={
        isAngle
          ? msg('Type an angle in degrees, counter-clockwise from pointing right. Enter applies, Esc cancels.')
          : msg('Type a length (e.g. 12.5, 450mm, or 25\'-6"). Enter applies, Esc cancels.')
      }
      value={value}
      onChange={(e) => {
        setValue(e.target.value);
        setInvalid(false);
      }}
      onBlur={() => commit(false)}
      onKeyDown={onKeyDown}
      onMouseDown={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      style={{ left: x, top: y, width: `${Math.max(value.length + 2, 6)}ch`, fontSize: DIMENSION_FONT_PX + 1, transform: 'translate(-50%, -50%)', color: invalid ? undefined : '#dc2626' }}
    />
  );
}
