import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { FieldWidget, FormField, FormModel } from '../documents/forms';
import { runFormScripts, toRuntimeFields } from '../documents/formScriptRunner';
import { keyAction, settleTyped } from '../documents/fieldEditCommit';
import { KeystrokeFilter } from '../documents/keystrokeFilter';
import type { TileViewer } from '../viewer/TileViewer';
import { useViewChange } from '../viewer/useViewChange';
import { useCommitOnRequest } from './openEditors';

interface Props {
  field: FormField;
  /** The whole form, for the field's keystroke script (which may read other fields). */
  form: FormModel;
  widget: FieldWidget;
  viewer: TileViewer;
  onCommit: (value: string) => void;
  onCancel: () => void;
}

/**
 * Fills in a text or choice field in place, over its widget on the page. Enter (or leaving the
 * field) keeps the value; Escape cancels. Tab keeps it too and moves on (handled by the caller).
 */
export function FieldEditor({ field, form, widget, viewer, onCommit, onCancel }: Props) {
  // Placed over the drawing in screen pixels: follow the view as it pans and zooms.
  useViewChange(viewer);
  const [value, setValue] = useState(field.value);
  // The field's keystroke script (AFNumber_Keystroke and the like) decides what may be typed.
  // The script runs in the script worker, so a keystroke is shown at once and taken back if the script refuses it.
  const hasKeystroke = !!field.scripts?.keystroke;
  const filter = useRef<KeystrokeFilter | null>(null);
  filter.current ??= new KeystrokeFilter(
    field.value,
    async (before, after) => (await runFormScripts({ op: 'keystroke', fields: toRuntimeFields(form.fields), calcOrder: form.calcOrder, skip: [], name: field.name, before, after })).ok,
    (text, caret) => {
      // An input composing text (an IME) is left alone: the filter keeps the text it settles on, and settles
      // again when the composition ends (onCompositionEnd types what the box then holds).
      if (composing.current) return false;
      const el = ref.current;
      // The caret goes where it was in the text, less what was taken out in front of it.
      if (el && el.selectionStart != null && el.selectionEnd != null) restore.current = [caret(el.selectionStart), caret(el.selectionEnd)];
      setValue(text);
      return true;
    },
  );
  const done = useRef(false);
  const ref = useRef<HTMLInputElement & HTMLTextAreaElement & HTMLSelectElement>(null);
  /** Whether an IME is composing text in the box. */
  const composing = useRef(false);
  /** The selection to put back once the box shows the text the keystroke script accepted. */
  const restore = useRef<[number, number] | null>(null);
  useLayoutEffect(() => {
    const sel = restore.current;
    restore.current = null;
    if (sel && ref.current && ref.current.value === value) ref.current.setSelectionRange(sel[0], sel[1]);
  }, [value]);
  useEffect(() => {
    ref.current?.focus();
    if (ref.current && 'select' in ref.current && field.type === 'text') ref.current.select();
  }, [field.type]);

  const r = widget.rect;
  const a = viewer.pageToClient([r.x, r.y], widget.pageIndex);
  const b = viewer.pageToClient([r.x + r.w, r.y + r.h], widget.pageIndex);
  const style = {
    left: Math.min(a[0], b[0]),
    top: Math.min(a[1], b[1]),
    width: Math.max(60, Math.abs(b[0] - a[0])),
    height: Math.max(20, Math.abs(b[1] - a[1])),
    fontSize: Math.max(12, Math.min(28, Math.abs(b[1] - a[1]) * (field.multiline || field.type === 'list' ? 0.25 : 0.6))),
  };
  const finish = (v: string, keep = true) => {
    if (done.current) return;
    done.current = true;
    if (keep && v !== field.value) onCommit(v);
    else onCancel();
  };
  /** Done with typed text: once the keystroke script has answered for all of it, what it accepted. */
  const finishTyped = () => {
    if (!hasKeystroke) finish(value);
    // Composed text still in the box counts as typed (settleTyped), so Enter or leaving the field never drops it.
    else void settleTyped(filter.current!, composing, ref.current?.value).then((text) => finish(text));
  };
  useCommitOnRequest(() => (field.type === 'dropdown' || field.type === 'list' ? finish(value) : finishTyped()));
  const keys = (e: React.KeyboardEvent) => {
    e.stopPropagation();
    // While an IME composes, its own Enter/Escape/Tab belong to it: Enter confirms the composition and nothing is committed.
    const action = keyAction({ key: e.key, ctrlKey: e.ctrlKey, isComposing: e.nativeEvent.isComposing, keyCode: e.keyCode }, composing.current, !!field.multiline);
    if (action === 'cancel') finish(field.value, false);
    else if (action === 'commit') {
      e.preventDefault();
      finishTyped();
    }
  };

  if (field.type === 'dropdown' || field.type === 'list') {
    const multiple = field.type === 'list';
    return (
      <select
        ref={ref}
        className="field-editor"
        style={style}
        multiple={multiple}
        size={multiple ? Math.max(2, Math.min(field.options.length, 8)) : undefined}
        value={multiple ? value.split('\n').filter(Boolean) : value}
        onChange={(e) => {
          const v = multiple ? [...e.target.selectedOptions].map((o) => o.value).join('\n') : e.target.value;
          setValue(v);
          // A drop-down is done once something is picked.
          if (!multiple) finish(v);
        }}
        onBlur={() => finish(value)}
        onKeyDown={keys}
      >
        {!multiple && <option value="">—</option>}
        {field.options.map((o) => (
          <option key={o} value={o}>
            {o}
          </option>
        ))}
      </select>
    );
  }
  const common = {
    className: 'field-editor',
    style,
    value,
    maxLength: field.maxLength ?? undefined,
    placeholder: field.tooltip || undefined,
    onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
      const next = e.target.value;
      setValue(next);
      if (!hasKeystroke) return;
      // While an IME composes, nothing is sent to the script and nothing is taken out of the box.
      if ((e.nativeEvent as InputEvent).isComposing || composing.current) return;
      // A change the script refuses is taken out of the box once it has answered; what was typed after it stays.
      filter.current!.type(next);
    },
    onCompositionStart: () => {
      composing.current = true;
    },
    onCompositionEnd: (e: React.CompositionEvent<HTMLInputElement | HTMLTextAreaElement>) => {
      composing.current = false;
      // What was composed is one change, now that it is done. A refusal that arrived during the composition is
      // applied now too, and the composed text is replayed on top of it, so refused letters go and valid ones stay.
      if (hasKeystroke) filter.current!.type(e.currentTarget.value);
    },
    onBlur: finishTyped,
    onKeyDown: keys,
  };
  return field.multiline ? <textarea ref={ref} {...common} /> : <input ref={ref} {...common} />;
}
