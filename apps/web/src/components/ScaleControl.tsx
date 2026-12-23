import { msg } from '@nb/i18n';
import { scaleGroupName } from '../i18n/names';
import { readableScaleEquation, SCALE_PRESETS, type Scale } from '@nb/measure';
import { SCALE_GROUPS, useSettings } from '../settings/settings';

interface Props {
  scale: Scale | null;
  disabled: boolean;
  onPreset: (scale: Scale) => void;
  /** Opens the custom scale dialog, from the Custom option at the end of the dropdown. */
  onCustom: () => void;
  /** Opens the Bulk Scales dialog. */
  onBulk?: () => void;
  /** Drops the "Scale" caption, for a narrow panel. */
  compact?: boolean;
}

const CURRENT = '__current__';

/** A calibrated (or unset) scale by what it works out to, such as 1" = 7'-2 3/8", rather than the bare word "Calibrated". */
function currentName(scale: Scale): string {
  return scale.label === 'Calibrated' || scale.label === '1:1 (not set)' ? readableScaleEquation(scale) : scale.label;
}
const CUSTOM = '__custom__';

/** Page scale picker: presets, the current (e.g. calibrated) scale, and a Custom option. */
export function ScaleControl({ scale, disabled, onPreset, onCustom, onBulk, compact }: Props) {
  const groups = SCALE_GROUPS[useSettings().unitSystem];
  // A preset from the other measurement system (e.g. 1:500 read from a title block while working in
  // imperial) has no option in the list, so it is shown like a custom scale.
  const isPreset = !!scale && SCALE_PRESETS.some((p) => p.label === scale.label && groups.includes(p.group));
  return (
    <label className="field scale" title={scale?.label === 'Calibrated' ? msg('Drawing scale for this page, calibrated: {scale}', { scale: currentName(scale) }) : msg('Drawing scale for this page')}>
      {!compact && msg('Scale')}
      <select
        aria-label={msg('Scale')}
        disabled={disabled}
        value={scale ? (isPreset ? scale.label : CURRENT) : ''}
        onChange={(e) => {
          const preset = SCALE_PRESETS.find((p) => p.label === e.target.value);
          if (e.target.value === CUSTOM) onCustom();
          else if (preset) onPreset(preset.scale);
        }}
      >
        <option value="" disabled>
          {msg('Scale Not Set')}
        </option>
        {scale && !isPreset && <option value={CURRENT}>{currentName(scale)}</option>}
        {groups.map((group) => (
          <optgroup key={group} label={scaleGroupName(group)}>
            {SCALE_PRESETS.filter((p) => p.group === group).map((p) => (
              <option key={p.label} value={p.label}>
                {p.label}
              </option>
            ))}
          </optgroup>
        ))}
        <option value={CUSTOM}>{msg('Custom…')}</option>
      </select>
      {onBulk && (
        <button type="button" className="btn small" disabled={disabled} onClick={onBulk} title={msg('Review and set the scale of many pages at once')}>
          {msg('Bulk Scales')}
        </button>
      )}
    </label>
  );
}
