import { formatTrimmed, msg, parseNumber } from '@nb/i18n';
import { SNAPSHOT_SCALE_MAX, SNAPSHOT_SCALE_MIN, scaleSnapshot, snapshotScale, type Markup, type MarkupDocument } from '@nb/markup';

/** The Snapshots among `markups`: the markups the Scale field applies to. */
export function snapshotsOf(markups: readonly Markup[]): Markup[] {
  return markups.filter((m) => snapshotScale(m) !== null);
}

/** A scale as the field shows it: a percentage to one decimal place (100, 50, 33.3). */
const percentText = (scale: number) => formatTrimmed(scale * 100, 1);

/**
 * The Scale of selected Snapshots, as a percentage of the size they were taken at. A typed value
 * applies on Enter or when the field is left, as one undo step; Escape, or text that is not a
 * percentage from 1 to 1000, puts the value back. Shown only while every selected markup is a Snapshot.
 */
export function SnapshotScaleInput({ markups, store, disabled, className }: { markups: readonly Markup[]; store: MarkupDocument | null; disabled?: boolean; className?: string }) {
  const snaps = snapshotsOf(markups);
  const texts = [...new Set(snaps.map((m) => percentText(snapshotScale(m)!)))];
  const shown = texts.length === 1 ? texts[0]! : '';
  const targets = store ? snaps.map((m) => store.get(m.id) ?? m).filter((m) => !m.locked && store.mayEdit(m)) : [];
  const commit = (input: HTMLInputElement) => {
    const typed = input.value.trim().replace(/%$/, '').trim();
    // Untouched text is left alone: it is rounded for display, and a blank "Mixed" field must not change anything.
    if (disabled || !store || typed === shown || typed === '') {
      input.value = shown;
      return;
    }
    const percent = parseNumber(typed);
    const scale = percent === null ? null : percent / 100;
    const changes = scale === null || !(scale >= SNAPSHOT_SCALE_MIN && scale <= SNAPSHOT_SCALE_MAX) ? [] : targets.flatMap((m) => {
      const change = scaleSnapshot(m, scale);
      return change ? [{ id: m.id, change }] : [];
    });
    if (!changes.length) {
      input.value = shown;
      return;
    }
    store.checkpoint();
    store.batch(() => changes.forEach(({ id, change }) => store.update(id, change)));
  };
  return (
    <>
      <input
        key={`${snaps.map((m) => m.id).join(',')}:${shown}`}
        className={className}
        type="text"
        inputMode="decimal"
        aria-label={msg('Snapshot scale')}
        defaultValue={shown}
        placeholder={texts.length > 1 ? msg('Mixed') : undefined}
        disabled={disabled || !targets.length}
        onBlur={(e) => commit(e.currentTarget)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') e.currentTarget.value = shown;
          if (e.key === 'Enter' || e.key === 'Escape') e.currentTarget.blur();
        }}
      />
      <span className="unit">%</span>
    </>
  );
}
