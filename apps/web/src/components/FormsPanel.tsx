import { msg, msgParts } from '@nb/i18n';
import { lazy } from '../i18n/lazy';
import { keyed } from '../i18n/keyed';
import { useEffect, useRef, useState } from 'react';
import type { FieldChanges, FieldType, FieldVisibility, FormField, FormModel } from '../documents/forms';
import { CALC_LABELS, type CalcOp, type FieldFormat } from '../documents/formScripts';
import type { ScriptEvent } from '../documents/formRuntime';
import { useSettings } from '../settings/settings';

export type NewFieldType = Exclude<FieldType, 'button'> | 'button';

const TYPE_LABELS = lazy((): Record<FieldType, string> => ({
  text: msg('Text'),
  checkbox: msg('Check Box'),
  radio: msg('Radio Button'),
  dropdown: msg('Drop-down'),
  list: msg('List Box'),
  button: msg('Button'),
  signature: msg('Signature'),
}));

/** Preferences › Forms › Enable Single Key Shortcuts: a letter picks a field type to draw. */
const SINGLE_KEYS: Record<string, FieldType> = { t: 'text', c: 'checkbox', r: 'radio', d: 'dropdown', l: 'list', b: 'button', s: 'signature' };

interface Props {
  model: FormModel | null;
  /** The form can be changed (not a shared collaboration document, not busy). */
  editable: boolean;
  selected: string | null;
  onSelect: (name: string | null) => void;
  newType: NewFieldType;
  onNewType: (t: NewFieldType) => void;
  /** Turns on the tool for drawing new fields of `newType`. */
  onDraw: () => void;
  drawing: boolean;
  onGo: (f: FormField) => void;
  onFill: (name: string, value: string) => void;
  onUpdate: (name: string, changes: FieldChanges) => Promise<void>;
  onDelete: (name: string) => void;
  onReorder: (names: string[]) => void;
  onReset: () => void;
  onExport: (format: 'xfdf' | 'csv') => void;
  onImport: (file: File) => void;
  /** A dynamic XFA form: lay its template out as ordinary pages and fields. */
  onXfaToPages: () => void;
}

const EVENT_LABELS = lazy((): Record<ScriptEvent, string> => ({
  keystroke: msg('Keystroke'),
  validate: msg('Validate'),
  calculate: msg('Calculate'),
  format: msg('Format'),
}));

/** A field's value, edited in the list. */
function ValueEditor({ f, disabled, onFill }: { f: FormField; disabled: boolean; onFill: (v: string) => void }) {
  const [draft, setDraft] = useState(f.value);
  useEffect(() => setDraft(f.value), [f.value]);
  const off = disabled || f.readOnly || !!f.calculation || !!f.scripts.calculate;
  if (f.type === 'checkbox') return <input type="checkbox" checked={f.value !== 'Off' && f.value !== ''} disabled={off} onChange={(e) => onFill(e.target.checked ? (f.widgets[0]?.onValue ?? 'Yes') : 'Off')} />;
  if (f.type === 'radio' || f.type === 'dropdown')
    return (
      <select value={f.value === 'Off' ? '' : f.value} disabled={off} onChange={(e) => onFill(e.target.value || (f.type === 'radio' ? 'Off' : ''))}>
        <option value="">—</option>
        {f.options.map((o) => (
          <option key={o} value={o}>
            {o}
          </option>
        ))}
      </select>
    );
  if (f.type === 'list')
    return (
      <select multiple size={Math.min(4, Math.max(2, f.options.length))} value={f.value.split('\n').filter(Boolean)} disabled={off} onChange={(e) => onFill([...e.target.selectedOptions].map((o) => o.value).join('\n'))}>
        {f.options.map((o) => (
          <option key={o} value={o}>
            {o}
          </option>
        ))}
      </select>
    );
  if (f.type === 'text')
    return (
      <input
        type="text"
        value={draft}
        disabled={off}
        maxLength={f.maxLength ?? undefined}
        title={f.calculation ? msg('Calculated') : undefined}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => draft !== f.value && onFill(draft)}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === 'Enter') e.currentTarget.blur();
          if (e.key === 'Escape') setDraft(f.value);
        }}
      />
    );
  return <span className="muted">{f.type === 'signature' ? (f.value ? msg('Signed') : msg('Not signed')) : ''}</span>;
}

/** Name, tooltip, flags, options, calculation and format of one field. */
function Properties({ f, all, onUpdate, onDelete }: { f: FormField; all: readonly FormField[]; onUpdate: (c: FieldChanges) => Promise<void>; onDelete: () => void }) {
  const [error, setError] = useState<string | null>(null);
  const run = (c: FieldChanges) => {
    setError(null);
    onUpdate(c).catch((err) => setError(err instanceof Error ? err.message : String(err)));
  };
  const numeric = all.filter((x) => x.name !== f.name && (x.type === 'text' || x.type === 'dropdown'));
  const fmt = f.format;
  const setFormat = (next: FieldFormat | null) => run({ format: next });
  return (
    <div className="field-props" onKeyDown={(e) => e.stopPropagation()}>
      <label className="row">
        {keyed(msgParts('Name{input}', { input: <input key={`n${f.name}`} defaultValue={f.name} onBlur={(e) => e.target.value.trim() && e.target.value.trim() !== f.name && run({ name: e.target.value.trim() })} /> }))}
      </label>
      <label className="row">
        {keyed(msgParts('Tooltip{input}', { input: <input key={`t${f.name}`} defaultValue={f.tooltip} onBlur={(e) => e.target.value !== f.tooltip && run({ tooltip: e.target.value })} /> }))}
      </label>
      <div className="row wrap">
        <label className="check">
          {keyed(msgParts('{input}Required', { input: <input type="checkbox" checked={f.required} onChange={(e) => run({ required: e.target.checked })} /> }))}
        </label>
        <label className="check">
          {keyed(msgParts('{input}Read-only', { input: <input type="checkbox" checked={f.readOnly} onChange={(e) => run({ readOnly: e.target.checked })} /> }))}
        </label>
        {f.type === 'text' && (
          <label className="check">
            {keyed(msgParts('{input}Multi-line', { input: <input type="checkbox" checked={f.multiline} onChange={(e) => run({ multiline: e.target.checked })} /> }))}
          </label>
        )}
      </div>
      {f.type === 'text' && (
        <label className="row">
          {keyed(msgParts('Max length{input}', { input: <input key={`m${f.name}`} type="number" min={0} style={{ width: 70 }} defaultValue={f.maxLength ?? ''} onBlur={(e) => run({ maxLength: Number(e.target.value) > 0 ? Math.round(Number(e.target.value)) : null })} /> }))}
        </label>
      )}
      <fieldset>
        <legend>{msg('Appearance')}</legend>
        <div className="row wrap">
          {f.type !== 'checkbox' && f.type !== 'radio' && f.type !== 'signature' && (
            <label className="row" title={msg('Text size (0 fits the text to the box)')}>
              {keyed(msgParts('Size{input}', { input: <input key={`fs${f.name}`} type="number" min={0} max={72} style={{ width: 52 }} defaultValue={f.fontSize} onBlur={(e) => Number(e.target.value) !== f.fontSize && run({ fontSize: Math.max(0, Number(e.target.value) || 0) })} /> }))}
            </label>
          )}
          <label className="row" title={msg('Text colour')}>
            {keyed(msgParts('Text{input}', { input: <input type="color" value={f.textColor} onChange={(e) => run({ textColor: e.target.value })} /> }))}
          </label>
          <label className="row" title={msg('Border colour (untick for none)')}>
            <input type="checkbox" checked={!!f.borderColor} onChange={(e) => run({ borderColor: e.target.checked ? '#000000' : null })} />
            {msg('Border')}
            {f.borderColor && <input type="color" value={f.borderColor} onChange={(e) => run({ borderColor: e.target.value })} />}
          </label>
          <label className="row" title={msg('Background colour (untick for none)')}>
            <input type="checkbox" checked={!!f.backgroundColor} onChange={(e) => run({ backgroundColor: e.target.checked ? '#ffffff' : null })} />
            {msg('Fill')}
            {f.backgroundColor && <input type="color" value={f.backgroundColor} onChange={(e) => run({ backgroundColor: e.target.value })} />}
          </label>
        </div>
        <label className="row">
          {keyed(msgParts('Shown{select}', { select: <select value={f.visibility} onChange={(e) => run({ visibility: e.target.value as FieldVisibility })}> <option value="visible">{msg('Visible and printed')}</option> <option value="noPrint">{msg('Visible, not printed')}</option> <option value="printOnly">{msg('Printed only')}</option> <option value="hidden">{msg('Hidden')}</option> </select> }))}
        </label>
      </fieldset>
      {f.type !== 'signature' && f.type !== 'button' && (
        <label className="row" title={msg('The value Reset Form puts back')}>
          {msg('Default')}
          {f.type === 'dropdown' || f.type === 'radio' ? (
            <select value={f.defaultValue} onChange={(e) => run({ defaultValue: e.target.value })}>
              <option value="">{msg('(none)')}</option>
              {f.options.map((o) => (
                <option key={o}>{o}</option>
              ))}
            </select>
          ) : f.type === 'checkbox' ? (
            <input type="checkbox" checked={!!f.defaultValue && f.defaultValue !== 'Off'} onChange={(e) => run({ defaultValue: e.target.checked ? (f.widgets[0]?.onValue ?? 'Yes') : '' })} />
          ) : (
            <input key={`dv${f.name}`} defaultValue={f.defaultValue} onBlur={(e) => e.target.value !== f.defaultValue && run({ defaultValue: e.target.value })} />
          )}
        </label>
      )}
      {f.type === 'text' && (
        <fieldset>
          <legend>{msg('Validate')}</legend>
          <label className="row">
            <select
              value={f.validation?.kind ?? ''}
              onChange={(e) => run({ validation: e.target.value === 'range' ? { kind: 'range', min: null, max: null } : e.target.value === 'pattern' ? { kind: 'pattern', pattern: '.*', message: 'That value is not accepted.' } : null })}
            >
              <option value="">{msg('Any value')}</option>
              <option value="range">{msg('A number in a range')}</option>
              <option value="pattern">{msg('Text matching a pattern')}</option>
            </select>
          </label>
          {f.validation?.kind === 'range' && (
            <div className="row wrap">
              <label className="row">
                {keyed(msgParts('From{input}', { input: <input key={`vmin${f.name}`} type="number" style={{ width: 70 }} defaultValue={f.validation.min ?? ''} onBlur={(e) => run({ validation: { ...(f.validation as { kind: 'range'; min: number | null; max: number | null }), min: e.target.value === '' ? null : Number(e.target.value) } })} /> }))}
              </label>
              <label className="row">
                {keyed(msgParts('to{input}', { input: <input key={`vmax${f.name}`} type="number" style={{ width: 70 }} defaultValue={f.validation.max ?? ''} onBlur={(e) => run({ validation: { ...(f.validation as { kind: 'range'; min: number | null; max: number | null }), max: e.target.value === '' ? null : Number(e.target.value) } })} /> }))}
              </label>
            </div>
          )}
          {f.validation?.kind === 'pattern' && (
            <>
              <label className="row" title={msg('A regular expression, e.g. ^[A-Z]-\\d\'{\'3\'}\'$')}>
                {keyed(msgParts('Pattern{input}', { input: <input key={`vp${f.name}`} defaultValue={f.validation.pattern} onBlur={(e) => run({ validation: { kind: 'pattern', pattern: e.target.value, message: (f.validation as { message: string }).message } })} /> }))}
              </label>
              <label className="row">
                {keyed(msgParts('Message{input}', { input: <input key={`vm${f.name}`} defaultValue={f.validation.message} onBlur={(e) => run({ validation: { kind: 'pattern', pattern: (f.validation as { pattern: string }).pattern, message: e.target.value } })} /> }))}
              </label>
            </>
          )}
        </fieldset>
      )}
      {f.type === 'button' && (
        <fieldset>
          <legend>{msg('When clicked')}</legend>
          <label className="row">
            <select
              value={f.action?.kind ?? ''}
              aria-label={msg('Button action')}
              onChange={(e) => {
                const k = e.target.value;
                run({
                  action:
                    k === 'url' ? { kind: 'url', url: 'https://' } : k === 'page' ? { kind: 'page', pageIndex: 0 } : k === 'reset' ? { kind: 'reset' } : k === 'print' ? { kind: 'print' } : k === 'submit' ? { kind: 'submit', url: 'mailto:' } : null,
                });
              }}
            >
              <option value="">{msg('Nothing')}</option>
              <option value="url">{msg('Open a web page')}</option>
              <option value="page">{msg('Go to a page')}</option>
              <option value="reset">{msg('Reset the form')}</option>
              <option value="print">{msg('Print')}</option>
              <option value="submit">{msg('Submit the form data')}</option>
            </select>
          </label>
          {(f.action?.kind === 'url' || f.action?.kind === 'submit') && (
            <label className="row" title={f.action.kind === 'submit' ? msg('A mailto: address, or a web address that accepts XFDF') : undefined}>
              {keyed(msgParts('Address{input}', { input: <input key={`act${f.name}${f.action.kind}`} defaultValue={f.action.url} aria-label={msg('Action address')} onBlur={(e) => { const url = e.target.value.trim(); if (url !== (f.action as { url: string }).url) run({ action: { kind: (f.action as { kind: 'url' | 'submit' }).kind, url } }); }} /> }))}
            </label>
          )}
          {f.action?.kind === 'page' && (
            <label className="row">
              {keyed(msgParts('Page{input}', { input: <input key={`actp${f.name}`} type="number" min={1} style={{ width: 70 }} defaultValue={f.action.pageIndex + 1} onBlur={(e) => run({ action: { kind: 'page', pageIndex: Math.max(0, Math.round(Number(e.target.value)) - 1 || 0) } })} /> }))}
            </label>
          )}
        </fieldset>
      )}
      {(f.type === 'dropdown' || f.type === 'list') && (
        <label className="col">
          {keyed(msgParts('Options (one per line){textarea}', { textarea: <textarea key={`o${f.name}`} rows={4} defaultValue={f.options.join('\n')} onBlur={(e) => { const options = e.target.value.split('\n').map((s) => s.trim()).filter(Boolean); if (options.join('\n') !== f.options.join('\n')) run({ options }); }} /> }))}
        </label>
      )}
      {f.type === 'text' && (
        <>
          <fieldset>
            <legend>{msg('Calculate')}</legend>
            <label className="row">
              <select value={f.calculation?.op ?? ''} onChange={(e) => run({ calculation: e.target.value ? { op: e.target.value as CalcOp, fields: f.calculation?.fields ?? [] } : null })}>
                <option value="">{msg('Not calculated')}</option>
                {(Object.keys(CALC_LABELS) as CalcOp[]).map((op) => (
                  <option key={op} value={op}>
                    {CALC_LABELS[op]}
                  </option>
                ))}
              </select>
            </label>
            {f.calculation && (
              <div className="calc-fields">
                {numeric.map((x) => (
                  <label key={x.name} className="check">
                    <input
                      type="checkbox"
                      checked={f.calculation!.fields.includes(x.name)}
                      onChange={(e) => run({ calculation: { op: f.calculation!.op, fields: e.target.checked ? [...f.calculation!.fields, x.name] : f.calculation!.fields.filter((n) => n !== x.name) } })}
                    />
                    {x.name}
                  </label>
                ))}
                {!numeric.length && <span className="muted">{msg('Add other text fields to calculate from.')}</span>}
              </div>
            )}
          </fieldset>
          <fieldset>
            <legend>{msg('Format')}</legend>
            <label className="row">
              <select
                value={fmt?.kind ?? ''}
                onChange={(e) => {
                  const k = e.target.value;
                  setFormat(
                    k === 'number'
                      ? { kind: 'number', decimals: 2, separator: true, currency: '', currencyFirst: true, negativeParens: false }
                      : k === 'percent'
                        ? { kind: 'percent', decimals: 0 }
                        : k === 'date'
                          ? { kind: 'date', pattern: 'dd/mm/yyyy' }
                          : k === 'time'
                            ? { kind: 'time', pattern: 'h:MM tt' }
                            : k === 'special'
                              ? { kind: 'special', psf: 0 }
                              : null,
                  );
                }}
              >
                <option value="">{msg('None')}</option>
                <option value="number">{msg('Number')}</option>
                <option value="percent">{msg('Percent')}</option>
                <option value="date">{msg('Date')}</option>
                <option value="time">{msg('Time')}</option>
                <option value="special">{msg('Special (zip code, phone, SSN)')}</option>
              </select>
              {fmt && (fmt.kind === 'number' || fmt.kind === 'percent') && (
                <>
                  {keyed(msgParts('{input}dp', { input: <input type="number" min={0} max={6} style={{ width: 48 }} value={fmt.decimals} title={msg('Decimal places')} onChange={(e) => setFormat({ ...fmt, decimals: Math.max(0, Math.min(6, Math.round(Number(e.target.value)) || 0)) })} /> }))}
                </>
              )}
            </label>
            {fmt?.kind === 'number' && (
              <div className="row wrap">
                <label className="row">
                  {keyed(msgParts('Currency{input}', { input: <input style={{ width: 40 }} value={fmt.currency} onChange={(e) => setFormat({ ...fmt, currency: e.target.value.slice(0, 4) })} /> }))}
                </label>
                <label className="check">
                  <input type="checkbox" checked={fmt.separator} onChange={(e) => setFormat({ ...fmt, separator: e.target.checked })} />
                  {/* translators: a tick box: show a thousands separator, as in 1,000 */}
                  {msg('1,000s')}
                </label>
                <label className="check">
                  {keyed(msgParts('{input}(negative)', { input: <input type="checkbox" checked={fmt.negativeParens} onChange={(e) => setFormat({ ...fmt, negativeParens: e.target.checked })} /> }))}
                </label>
              </div>
            )}
            {fmt?.kind === 'time' && (
              <label className="row">
                {keyed(msgParts('Pattern{select}', { select: <select value={fmt.pattern} onChange={(e) => setFormat({ kind: 'time', pattern: e.target.value })}> {['HH:MM', 'h:MM tt', 'HH:MM:ss', 'h:MM:ss tt'].concat(fmt.pattern).filter((p, i, a) => a.indexOf(p) === i).map((p) => ( <option key={p} value={p}> {p} </option> ))} </select> }))}
              </label>
            )}
            {fmt?.kind === 'special' && (
              <label className="row">
                <select value={fmt.psf} onChange={(e) => setFormat({ kind: 'special', psf: Number(e.target.value) })}>
                  <option value={0}>{msg('Zip code')}</option>
                  <option value={1}>{msg('Zip code + 4')}</option>
                  <option value={2}>{msg('Phone number')}</option>
                  <option value={3}>{msg('Social security number')}</option>
                </select>
              </label>
            )}
            {fmt?.kind === 'date' && (
              <label className="row">
                {keyed(msgParts('Pattern{select}', { select: <select value={fmt.pattern} onChange={(e) => setFormat({ kind: 'date', pattern: e.target.value })}> {['dd/mm/yyyy', 'mm/dd/yyyy', 'yyyy-mm-dd', 'd mmm yyyy', 'mmm d, yyyy', 'dd-mmm-yy'].concat(fmt.pattern).filter((p, i, a) => a.indexOf(p) === i).map((p) => ( <option key={p} value={p}> {p} </option> ))} </select> }))}
              </label>
            )}
          </fieldset>
        </>
      )}
      {error && <p className="print-error">{error}</p>}
      <button className="btn small flat" onClick={onDelete}>
        {msg('Delete field')}
      </button>
    </div>
  );
}

/**
 * Forms panel: every field of the document in tab order, filled in right here or on the page,
 * with their properties; new fields are drawn on the page. Reset, and form data in and out.
 */
export function FormsPanel(p: Props) {
  const importRef = useRef<HTMLInputElement>(null);
  const fields = p.model?.fields ?? [];
  const selected = fields.find((f) => f.name === p.selected) ?? null;
  const move = (name: string, by: -1 | 1) => {
    const names = fields.map((f) => f.name);
    const i = names.indexOf(name);
    const j = i + by;
    if (i < 0 || j < 0 || j >= names.length) return;
    [names[i], names[j]] = [names[j]!, names[i]!];
    p.onReorder(names);
  };
  const required = fields.filter((f) => f.required && (!f.value || f.value === 'Off'));
  const { formSingleKeys } = useSettings();
  const { editable, drawing, onNewType, onDraw } = p;
  useEffect(() => {
    if (!formSingleKeys || !editable) return;
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (e.ctrlKey || e.metaKey || e.altKey || t?.closest('input, textarea, select, [contenteditable="true"]')) return;
      const type = SINGLE_KEYS[e.key.toLowerCase()];
      if (!type) return;
      e.preventDefault();
      e.stopPropagation();
      onNewType(type);
      if (!drawing) onDraw();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [formSingleKeys, editable, drawing, onNewType, onDraw]);

  return (
    <div className="forms-panel">
      <div className="sheet-actions wrap">
        <select value={p.newType} disabled={!p.editable} aria-label={msg('New field type')} onChange={(e) => p.onNewType(e.target.value as NewFieldType)}>
          {(Object.keys(TYPE_LABELS()) as FieldType[]).map((t) => (
            <option key={t} value={t}>
              {TYPE_LABELS()[t]}
            </option>
          ))}
        </select>
        <button className={`btn small${p.drawing ? ' primary' : ''}`} disabled={!p.editable} onClick={p.onDraw} title={msg('Draw the new field\'s box on the page')}>
          {p.drawing ? msg('Drawing…') : msg('Draw field')}
        </button>
      </div>
      <div className="sheet-actions wrap">
        <button className="btn small" disabled={!p.editable || !fields.length} onClick={p.onReset}>
          {msg('Reset')}
        </button>
        <button className="btn small" disabled={!fields.length} onClick={() => p.onExport('xfdf')} title={msg('Save the values as XFDF, which most PDF apps import')}>
          {msg('Export XFDF')}
        </button>
        <button className="btn small" disabled={!fields.length} onClick={() => p.onExport('csv')}>
          {msg('Export CSV')}
        </button>
        <button className="btn small" disabled={!p.editable || !fields.length} onClick={() => importRef.current?.click()} title={msg('Fill the form from XFDF, CSV or JSON data')}>
          {msg('Import…')}
        </button>
        <input
          ref={importRef}
          type="file"
          accept=".xfdf,.xml,.csv,.json,text/csv,application/json"
          hidden
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) p.onImport(f);
            e.target.value = '';
          }}
        />
      </div>
      {p.model?.xfa?.kind === 'static' && (
        <p className="print-hint xfa-note">{msg('This is an XFA form. Its standard fields are filled in here, as in most PDF apps. A change removes the XFA part when saved, so every app shows the same values.')}</p>
      )}
      {p.model?.xfa?.kind === 'dynamic' && (
        <div className="xfa-note">
          <p className="print-error">{msg('This is a dynamic XFA form, which only Adobe Acrobat lays out: its pages here are placeholders. Convert it to pages with ordinary fields, laid out from the form\'s design and filled in with its data. Its scripts run as it is converted, and its totals keep calculating afterwards.')}</p>
          <button className="btn small" disabled={!p.editable} onClick={p.onXfaToPages}>
            {msg('Convert XFA Form to Pages')}
          </button>
        </div>
      )}
      {!!p.model?.scriptNotes?.length && (
        <details className="script-notes">
          <summary>{msg('{count, plural, one {# part of the form\'s scripts is not run} other {# parts of the form\'s scripts are not run}}', { count: p.model.scriptNotes.length })}</summary>
          <ul>
            {p.model.scriptNotes.map((n, i) => (
              <li key={i}>
                <b>{n.field}</b> · {EVENT_LABELS()[n.event]}: <code>{n.text}</code>
              </li>
            ))}
          </ul>
        </details>
      )}
      {!fields.length && <p className="empty">{p.model ? msg('This document has no form fields. Choose a type and draw a field on the page.') : msg('Reading the form…')}</p>}
      {required.length > 0 && (
        <p className="print-hint">
          {msg('{count, plural, one {# required field} other {# required fields}} still empty: {names}', { count: required.length, names: required.slice(0, 4).map((f) => f.name).join(', ') })}
          {required.length > 4 ? '…' : ''}
        </p>
      )}
      <ul className="form-fields">
        {fields.map((f, i) => (
          <li key={f.name} className={f.name === p.selected ? 'active' : ''}>
            <div className="field-row">
              <button className="field-name" onClick={() => {
                p.onSelect(f.name === p.selected ? null : f.name);
                p.onGo(f);
              }} title={`${TYPE_LABELS()[f.type]}${f.tooltip ? ` — ${f.tooltip}` : ''}`}>
                <span className="field-type">{TYPE_LABELS()[f.type]}</span> {f.name}
                {f.required && <span className="required">*</span>}
              </button>
              <ValueEditor f={f} disabled={!p.editable} onFill={(v) => p.onFill(f.name, v)} />
              {p.editable && (
                <span className="field-order">
                  <button className="btn small flat" disabled={i === 0} title={msg('Earlier in the tab order')} onClick={() => move(f.name, -1)}>
                    ↑
                  </button>
                  <button className="btn small flat" disabled={i === fields.length - 1} title={msg('Later in the tab order')} onClick={() => move(f.name, 1)}>
                    ↓
                  </button>
                </span>
              )}
            </div>
            {selected === f && p.editable && <Properties f={f} all={fields} onUpdate={(c) => p.onUpdate(f.name, c)} onDelete={() => p.onDelete(f.name)} />}
          </li>
        ))}
      </ul>
    </div>
  );
}
