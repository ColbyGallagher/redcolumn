import { msg } from '@nb/i18n';
import { useState } from 'react';
import { unitsFor, useSettings } from '../settings/settings';
import {
  elevationDatumFromLine,
  formatElevation,
  METERS_PER_UNIT,
  parseSignedLength,
  typedSignedLengthUnit,
  type ElevationDatum,
  type LengthUnit,
  type Scale,
} from '@nb/measure';
import type { Point } from '@nb/markup';

const UNITS: LengthUnit[] = ['ft', 'in', 'yd', 'mi', 'm', 'cm', 'mm', 'km'];

interface Props {
  /** Endpoints of the reference line in page space. */
  line: readonly [Point, Point];
  /** The page's active scale (used for unit defaults and live formatted preview). */
  scale: Scale;
  /** Existing datum elevation (in meters) on this page, if recalibrating. */
  initialElevation?: number;
  onApply: (datum: ElevationDatum) => void;
  onCancel: () => void;
}

/**
 * Asks for the known elevation (e.g. 0.00 or +5.00) along a selected or drawn reference line
 * and builds the page's elevation datum.
 */
export function ElevationDatumDialog({ line, scale, initialElevation, onApply, onCancel }: Props) {
  const { unitSystem: system, lengthUnit } = useSettings();
  const initialUnit: LengthUnit = scale.unit ?? lengthUnit;
  const [unit, setUnit] = useState<LengthUnit>(initialUnit);
  const [text, setText] = useState(() => {
    const val = (initialElevation ?? 0) / METERS_PER_UNIT[initialUnit];
    return val === 0 ? '0.00' : String(Number(val.toFixed(4)));
  });

  const parsed = parseSignedLength(text, unit);
  const meters = parsed !== null ? parsed * METERS_PER_UNIT[unit] : null;
  const preview = meters !== null ? formatElevation(meters, { ...scale, unit }) : null;

  const submit = () => {
    if (meters === null) return;
    onApply(elevationDatumFromLine(line[0], line[1], meters));
  };

  return (
    <div className="modal-backdrop" onMouseDown={onCancel}>
      <form
        className="modal"
        onMouseDown={(e) => e.stopPropagation()}
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === 'Escape') onCancel();
        }}
      >
        <h3>{msg('Set elevation reference level')}</h3>
        <p>{msg('Enter the elevation at the reference line. Measurements above and below this line will show relative height.')}</p>
        <div className="row">
          <input
            aria-label={msg('Reference elevation')}
            autoFocus
            onFocus={(e) => e.currentTarget.select()}
            value={text}
            placeholder={unit === 'ft' || unit === 'in' ? msg('e.g. 0.00, +10\'-0", or -4\'-6"') : msg('e.g. 0.00, +5.00, or -2.50')}
            onChange={(e) => {
              setText(e.target.value);
              const typed = typedSignedLengthUnit(e.target.value);
              if (typed) setUnit(typed);
            }}
            aria-invalid={text !== '' && parsed === null}
          />
          <select aria-label={msg('Unit')} value={unit} onChange={(e) => setUnit(e.target.value as LengthUnit)}>
            {[...unitsFor(system, UNITS, unit), ...UNITS.filter((u) => !unitsFor(system, UNITS, unit).includes(u))].map((u) => (
              <option key={u} value={u}>
                {u}
              </option>
            ))}
          </select>
        </div>
        <p className="calibrate-result" aria-live="polite">
          {preview ? msg('Reference level: {elevation}', { elevation: preview }) : msg('Enter a valid elevation (e.g. 0.00, +5.00, -2.50).')}
        </p>
        <div className="actions">
          <button type="button" className="btn" onClick={onCancel}>
            {msg('Cancel')}
          </button>
          <button type="submit" className="btn primary" disabled={meters === null}>
            {msg('Set reference level')}
          </button>
        </div>
      </form>
    </div>
  );
}
