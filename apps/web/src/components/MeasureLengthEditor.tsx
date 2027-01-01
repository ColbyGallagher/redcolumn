import { msg } from '@nb/i18n';
import { useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { cssFont, isMeasureKind, measurementLabel, measureProps, resizedAngle, resizedMeasurement, resizedSegment, segmentLabels, textColor, type Markup, type MarkupDocument } from '@nb/markup';
import { formatLength, formatMeasure, measureValue, METERS_PER_UNIT, parseAngle, parseLength } from '@nb/measure';
import type { TileViewer } from '../viewer/TileViewer';
import { useViewChange } from '../viewer/useViewChange';
import { useCommitOnRequest } from './openEditors';

const MIN_EDIT_FONT_PX = 13;

interface Props {
  markup: Markup;
  /** When set, edits this segment's length on a polylength or perimeter instead of the total. */
  segment?: number;
  store: MarkupDocument;
  viewer: TileViewer;
  onDone: () => void;
}

/**
 * In-place editor positioned right over a measurement's label (a length's total, a single segment
 * of a polylength or perimeter, or an angle's readout). Opens selected so the user can type a new
 * value immediately. Enter commits (staying open with an error outline if invalid), Escape cancels,
 * and blur commits when valid or closes without changing the measurement.
 */
export function MeasureLengthEditor({ markup, segment, store, viewer, onDone }: Props) {
  // Placed over the drawing in screen pixels: follow the view as it pans and zooms.
  useViewChange(viewer);
  const scale = store.scaleOf(markup);
  const isAngle = markup.type === 'angle';
  const segLabel = segment !== undefined ? segmentLabels(markup, scale)[segment] : undefined;
  const shown = !isMeasureKind(markup.type)
    ? ''
    : isAngle
      ? formatMeasure('angle', measureValue(markup.type, markup.points, scale.metersPerPoint, measureProps(markup), scale.yMetersPerPoint), scale)
      : segLabel
        ? segLabel.text
        : formatLength(measureValue(markup.type, markup.points, scale.metersPerPoint, measureProps(markup), scale.yMetersPerPoint), scale);
  const ref = useRef<HTMLInputElement>(null);
  const [value, setValue] = useState(shown);
  const [invalid, setInvalid] = useState<string | null>(null);
  const done = useRef(false);

  // Focus and select before the browser handles the next keystroke.
  useLayoutEffect(() => {
    const el = ref.current;
    el?.focus();
    el?.select();
  }, []);

  const close = () => {
    if (done.current) return;
    done.current = true;
    onDone();
  };

  /** Applies the typed text. Returns true when closed (saved or unchanged), false when invalid. */
  const commit = (keepOpenOnInvalid: boolean): boolean => {
    if (done.current) return true;
    const trimmed = (ref.current?.value ?? value).trim();
    if (!trimmed || trimmed === shown.trim()) {
      close();
      return true;
    }
    const live = store.get(markup.id);
    if (!live) {
      close();
      return true;
    }
    const liveScale = store.scaleOf(live);
    let patch;
    if (isAngle) {
      const deg = parseAngle(trimmed);
      if (deg === null) {
        if (keepOpenOnInvalid) {
          setInvalid(msg('Enter an angle between 0° and 180°.'));
          return false;
        }
        close();
        return true;
      }
      patch = resizedAngle(live, deg, liveScale);
    } else {
      const parsed = parseLength(trimmed, scale.unit);
      if (parsed === null) {
        if (keepOpenOnInvalid) {
          setInvalid(msg('Enter a positive length (e.g. 12.5, 450mm, or 25\'-6").'));
          return false;
        }
        close();
        return true;
      }
      const targetMeters = parsed * METERS_PER_UNIT[scale.unit];
      patch = segment !== undefined ? resizedSegment(live, segment, targetMeters, liveScale) : resizedMeasurement(live, targetMeters, liveScale);
    }
    if (!patch) {
      if (keepOpenOnInvalid) {
        setInvalid(isAngle ? msg('That angle cannot be set for this measurement.') : msg('That length cannot be set for this measurement (check its slope or elevation rise).'));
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

  const label = segLabel ?? measurementLabel(markup, scale);
  const a = markup.points[segment ?? 0]!;
  const b = markup.points[((segment ?? 0) + 1) % markup.points.length] ?? a;
  const at = label ? label.at : ([(a[0] + b[0]) / 2, (a[1] + b[1]) / 2] as const);
  const angle = label?.angle ?? 0;
  const [x, y] = viewer.pageToClient([at[0], at[1]], markup.pageIndex);
  const baseFontSize = markup.style.fontSize ?? 10;
  // When zoomed out, enlarge the editor so the typed text stays readable.
  const zoom = viewer.zoomFor(markup.pageIndex);
  const fontPx = Math.max(baseFontSize * zoom, MIN_EDIT_FONT_PX);
  const labelStyle = { ...markup.style, bold: markup.style.bold ?? true };

  const onKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    e.stopPropagation();
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      close();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (!commit(true)) {
        ref.current?.focus();
        ref.current?.select();
      }
    }
  };

  return (
    <input
      ref={ref}
      type="text"
      className={`text-editor measure-length-editor${invalid ? ' invalid' : ''}`}
      aria-label={isAngle ? msg('Set Angle') : msg('Set Length')}
      aria-invalid={invalid ? true : undefined}
      title={
        invalid ??
        (isAngle
          ? msg('Type an angle between 0° and 180°. Enter applies, Esc cancels.')
          : msg('Type a length (e.g. 12.5, 450mm, or 25\'-6"). Enter applies, Esc cancels.'))
      }
      value={value}
      onChange={(e) => {
        setValue(e.target.value);
        if (invalid) setInvalid(null);
      }}
      onBlur={() => commit(false)}
      onKeyDown={onKeyDown}
      onMouseDown={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      style={{
        left: x,
        top: y,
        width: `${Math.max(value.length + 2, 6)}ch`,
        font: cssFont(labelStyle, fontPx),
        color: invalid ? undefined : textColor(labelStyle),
        background: invalid ? undefined : (markup.style.labelBackground ?? '#fff'),
        transform: Math.abs(angle) > 0.001 ? `translate(-50%, -50%) rotate(${angle}rad)` : undefined,
      }}
    />
  );
}
