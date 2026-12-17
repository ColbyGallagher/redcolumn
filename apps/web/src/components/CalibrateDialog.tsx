import { formatTrimmed, msg, msgParts } from '@nb/i18n';
import { keyed } from '../i18n/keyed';
import { useState } from 'react';
import { unitsFor, useSettings } from '../settings/settings';
import { formatFractionalInches, parseLength, readableScaleEquation, typedLengthUnit, type LengthUnit, type Scale } from '@nb/measure';
import { calibrateFromLine, calibrationLength, hasSeparateY, scaleOnAxis } from '../measure/axisScale';

const UNITS: LengthUnit[] = ['ft', 'in', 'yd', 'mi', 'm', 'cm', 'mm', 'km'];

interface Props {
  /** The line the user drew, as its page-point offset (dx, dy). */
  delta: readonly [number, number];
  /** The scale being calibrated (the page's, or its viewport's), if any. */
  current: Scale | null;
  pageCount: number;
  /** Default for "apply to all pages": true when the document has no scales yet. */
  defaultAllPages: boolean;
  onApply: (scale: Scale, allPages: boolean) => void;
  /** The line was drawn in this viewport: the scale is for it alone. */
  viewportName?: string;
  onCancel: () => void;
}

/** Asks for the real length of a calibration line and turns it into a page scale. */
export function CalibrateDialog({ delta, current, pageCount, defaultAllPages, viewportName, onApply, onCancel }: Props) {
  const [text, setText] = useState('');
  const { unitSystem: system, lengthUnit } = useSettings();
  const [unit, setUnit] = useState<LengthUnit>(lengthUnit);
  const [allPages, setAllPages] = useState(defaultAllPages);
  const value = parseLength(text, unit);
  // With a separate Y scale the line calibrates one axis (the one it runs along, to start with).
  const separate = hasSeparateY(current);
  const [axis, setAxis] = useState<'x' | 'y'>(Math.abs(delta[1]) > Math.abs(delta[0]) ? 'y' : 'x');
  const outcome = value === null ? null : calibrateFromLine(current, separate ? axis : 'both', delta, value, unit);
  const lineError = separate && 'error' in calibrationLength(delta, axis) ? (calibrationLength(delta, axis) as { error: string }).error : null;
  // What was drawn and what it will make, so the scale can be checked before it is set.
  const drawn = calibrationLength(delta, separate ? axis : 'both');
  const paperLength = 'error' in drawn ? null : system === 'metric' ? `${formatTrimmed((drawn.points / 72) * 25.4, 1)} mm` : formatFractionalInches(drawn.points / 72);

  const submit = () => {
    if (!outcome || 'error' in outcome) return;
    onApply(outcome.scale, allPages);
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
        <h3>{viewportName ? msg('Calibrate viewport “{viewportName}”', { viewportName }) : msg('Calibrate scale')}</h3>
        {separate && (
          <fieldset className="row" aria-label={msg('Axis to calibrate')}>
            <label className="check">
              {keyed(msgParts('{input}Horizontal (X)', { input: <input type="radio" name="calibrate-axis" checked={axis === 'x'} onChange={() => setAxis('x')} /> }))}
            </label>
            <label className="check">
              {keyed(msgParts('{input}Vertical (Y)', { input: <input type="radio" name="calibrate-axis" checked={axis === 'y'} onChange={() => setAxis('y')} /> }))}
            </label>
          </fieldset>
        )}
        <p>{separate ? msg('How long is the {value} extent of the line you drew in reality?', { value: axis === 'x' ? msg('horizontal') : msg('vertical') }) : msg('How long is the line you drew in reality?')}</p>
        {lineError && (
          <p role="alert" className="error">
            {lineError}
          </p>
        )}
        <div className="row">
          <input
            aria-label={msg('Real length')}
            autoFocus
            value={text}
            placeholder={unit === 'ft' || unit === 'in' ? msg('e.g. 25 or 25\'-6"') : msg('e.g. 12.5, 300mm or 25\'-6"')}
            onChange={(e) => {
              setText(e.target.value);
              // A length typed with its unit (10'-0" in a metric profile) is taken in that unit.
              const typed = typedLengthUnit(e.target.value);
              if (typed) setUnit(typed);
            }}
            aria-invalid={text !== '' && value === null}
          />
          <select aria-label={msg('Unit')} value={unit} onChange={(e) => setUnit(e.target.value as LengthUnit)}>
            {/* The unit system's units first, then the others: a drawing in feet can be calibrated in a metric profile. */}
            {[...unitsFor(system, UNITS, unit), ...UNITS.filter((u) => !unitsFor(system, UNITS, unit).includes(u))].map((u) => (
              <option key={u} value={u}>
                {u}
              </option>
            ))}
          </select>
        </div>
        <p className="calibrate-result" aria-live="polite">
          {outcome && !('error' in outcome)
            ? msg('Scale: {scale}', { scale: readableScaleEquation(scaleOnAxis(outcome.scale, separate ? axis : 'both')) })
            : paperLength && msg('The line is {length} long on the sheet.', { length: paperLength })}
        </p>
        {pageCount > 1 && !viewportName && (
          <label className="check">
            {keyed(msgParts('{input}Apply to all {pageCount} pages', { input: <input type="checkbox" checked={allPages} onChange={(e) => setAllPages(e.target.checked)} />, pageCount }))}
          </label>
        )}
        <div className="actions">
          <button type="button" className="btn" onClick={onCancel}>
            {msg('Cancel')}
          </button>
          <button type="submit" className="btn primary" disabled={!outcome || 'error' in outcome}>
            {msg('Set scale')}
          </button>
        </div>
      </form>
    </div>
  );
}
