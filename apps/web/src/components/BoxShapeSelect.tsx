import { msg } from '@nb/i18n';
import { BOX_SHAPES, type BoxShape } from '@nb/markup';

const LABELS: Record<BoxShape, () => string> = {
  ellipse: () => msg('Circle'),
  triangle: () => msg('Triangle'),
  hexagon: () => msg('Hexagon'),
};

interface Props {
  value: BoxShape | undefined;
  mixed?: boolean;
  disabled?: boolean;
  /** Undefined for a rectangle. */
  onChange: (shape: BoxShape | undefined) => void;
}

/** The outline of a text box or callout. */
export function BoxShapeSelect({ value, mixed, disabled, onChange }: Props) {
  return (
    <select
      aria-label={msg('Box shape')}
      value={mixed ? '' : (value ?? 'rectangle')}
      disabled={disabled}
      onChange={(e) => {
        onChange(BOX_SHAPES.find((s) => s === e.target.value));
        e.currentTarget.blur();
      }}
    >
      {mixed && (
        <option value="" disabled>
          {msg('Mixed')}
        </option>
      )}
      <option value="rectangle">{msg('Rectangle')}</option>
      {BOX_SHAPES.map((s) => (
        <option key={s} value={s}>
          {LABELS[s]()}
        </option>
      ))}
    </select>
  );
}
