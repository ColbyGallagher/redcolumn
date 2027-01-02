import { msg, msgParts, msgc } from '@nb/i18n';
import { lengthUnitName, markupName } from '../i18n/names';
import { keyed } from '../i18n/keyed';
import { AssemblyInputFields, useAssemblyChoice } from './AssemblyInputs';
import { takesAssembly } from '../assemblies/assemblyChoice';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  isAiDraft,
  isMeasureKind,
  measureKindOf,
  measureProps,
  type Assembly,
  type Markup,
  type MarkupDocument,
  type Viewport,
} from '@nb/markup';
import {
  AREA_LABELS,
  DECIMAL_PRECISIONS,
  FRACTION_PRECISIONS,
  LENGTH_UNITS,
  SCALE_PRESETS,
  VOLUME_LABELS,
  areaUnitOf,
  formatMeasure,
  formatScaleNumber,
  measureValue,
  parseScaleNumber,
  scaleEquation,
  scaleFromParts,
  scaleParts,
  volumeUnitOf,
  yScaleLabel,
  type LengthUnit,
  type MeasureKind,
  type PaperUnit,
  type Scale,
} from '@nb/measure';
import { toolLabel, type Tool } from '../markup/MarkupTools';
import { MEASURE_TOOLS } from './ToolBar';
import { panelToolIcon, type PanelMeasureTool } from './measurePanelTools';
import { shortcutLabel } from '../commands/shortcuts';
import { DEFAULT_UNIT_CHOICES, SCALE_GROUPS, systemOf, unitsFor, useSettings, type UnitSystem } from '../settings/settings';
import { scaleWithPageUnits } from '../measure/measureUnits';
import { formatNumber } from '../columns/listColumns';
import type { RollupRow } from '../assemblies/quantities';
import { PAPER_UNITS, closeScale, loadPresets, committedFormat, matchPreset, pagesOf, precisionText, precisionValue, writePresets, type SavedPreset } from '../measure/scalePresets';
import { usePersistedState } from '../workspace/layoutPrefs';

export interface MeasureDefaults {
  subject: string;
  label: string;
  /** The assembly the next measurement is taken off as. */
  assemblyId?: string;
  /** And its inputs (variable name to value), where they differ from the variables' defaults. */
  assemblyInputs?: Record<string, number>;
}

/** The document's assemblies, for picking one for measurements. */
export interface TakeoffProps {
  assemblies: readonly Assembly[];
  /** The selected measurements' assembly quantities, added up by item. */
  totals: (markups: Markup[]) => RollupRow[];
  /** Opens Tools › Takeoff › Assemblies. */
  onManage: () => void;
}

function tip(tool: Tool, label = toolLabel(tool)): string {
  const key = shortcutLabel(`tool.${tool}`);
  return key ? `${label} (${key})` : label;
}

function CopyIcon() {
  return (
    <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.3">
      <rect x="5.5" y="5.5" width="7" height="7" rx="0.5" />
      <path d="M10.5 5.5V3.5h-7v7H5.5" />
    </svg>
  );
}

function TrashIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round">
      <path d="M3 4.5h10" />
      <path d="M6.2 4.5V3h3.6v1.5" />
      <path d="M4.3 4.5 5 13h6l.7-8.5" />
    </svg>
  );
}

function Chevron() {
  return (
    <svg viewBox="0 0 8 6" width="8" height="6" aria-hidden="true">
      <polyline points="1,1.2 4,4.2 7,1.2" fill="none" stroke="currentColor" strokeWidth="1.3" />
    </svg>
  );
}

/** The ribbon's own icon table: a panel button shows exactly the icon its ribbon button does. */
const RIBBON_ICONS = new Map<string, ReactNode>(MEASURE_TOOLS.map((t) => [t.tool, t.icon]));

const TOOLS: { tool: PanelMeasureTool; menu?: { tool: Tool; label: string }[] }[] = [
  { tool: 'length' },
  { tool: 'area', menu: [{ tool: 'area', get label() { return msgc('tool', 'Area'); } }, { tool: 'cutout', get label() { return msgc('tool', 'Polygon Cutout'); } }] },
  { tool: 'perimeter', menu: [{ tool: 'perimeter', get label() { return msgc('tool', 'Perimeter'); } }, { tool: 'polylength', get label() { return msgc('tool', 'Polylength'); } }] },
  { tool: 'diameter' },
  { tool: 'angle' },
  { tool: 'radius', menu: [{ tool: 'radius', get label() { return msgc('tool', 'Radius'); } }, { tool: 'arcLength', get label() { return msgc('tool', 'Arc Length'); } }] },
  { tool: 'volume' },
  { tool: 'elevation' },
  { tool: 'count' },
];

function useDismiss(open: boolean, close: () => void) {
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target instanceof Element ? e.target : null;
      if (!t?.closest('[data-ms-pop]')) close();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open, close]);
}

function ToolStrip({ tool, onTool }: { tool: Tool; onTool: ((tool: Tool) => void) | null }) {
  const [menu, setMenu] = useState<Tool | null>(null);
  const close = () => setMenu(null);
  useDismiss(menu !== null, close);
  const armed = (id: Tool, extra?: { tool: Tool }[]) => tool === id || !!extra?.some((item) => item.tool === tool);
  const button = (id: PanelMeasureTool, extra?: { tool: Tool; label: string }[]) => (
    <div key={id} className="ms-split" data-ms-pop={extra ? '' : undefined}>
      <button type="button" className={`ms-tool${armed(id, extra) ? ' on' : ''}`} data-measure-tool={id} title={tip(id)} disabled={!onTool} aria-pressed={armed(id, extra)} onClick={() => onTool?.(id)}>
        {panelToolIcon(id, RIBBON_ICONS)}
      </button>
      {extra && (
        <>
          <button type="button" className="ms-drop" title={msg('{toolLabel} tools', { toolLabel: toolLabel(id) })} disabled={!onTool} aria-expanded={menu === id} aria-label={msg('{toolLabel} tools', { toolLabel: toolLabel(id) })} onClick={() => setMenu(menu === id ? null : id)}>
            <Chevron />
          </button>
          {menu === id && (
            <div className="ms-menu" role="menu">
              {extra.map((item) => (
                <button key={item.tool} type="button" role="menuitem" className={tool === item.tool ? 'on' : ''} onClick={() => { onTool?.(item.tool); close(); }}>
                  {item.label}
                </button>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
  return (
    <div className="ms-tools">
      {TOOLS.map((t) => button(t.tool, t.menu))}
      <span className="ms-sep" />
      {button('dynamicFill')}
    </div>
  );
}

function PageScale({
  scale,
  pageIndex,
  pageCount,
  pageName,
  onScale,
  onApplyScale,
  onCalibrate,
}: {
  scale: Scale | null;
  pageIndex: number;
  pageCount: number;
  pageName: string;
  onScale: ((scale: Scale) => void) | null;
  onApplyScale: ((pages: number[]) => void) | null;
  onCalibrate: (() => void) | null;
}) {
  const prefs = useSettings();
  const system = prefs.unitSystem;
  const pageSystem: UnitSystem = scale ? systemOf(scale.unit) : system;
  const pageLengthUnit: LengthUnit = scale ? scale.unit : prefs.lengthUnit;
  const pageAreaUnit: LengthUnit = scale ? areaUnitOf(scale) : prefs.areaUnit;
  const pageVolumeUnit: LengthUnit = scale ? volumeUnitOf(scale) : prefs.volumeUnit;
  const groups = SCALE_GROUPS[system];
  const [saved, setSaved] = useState<SavedPreset[]>(loadPresets);
  const [mode, setMode] = useState<'preset' | 'custom'>(scale && matchPreset(scale, saved) ? 'preset' : 'custom');
  const [separateY, setSeparateY] = useState(scale?.yMetersPerPoint != null);
  const [paper, setPaper] = useState('');
  const [paperUnit, setPaperUnit] = useState<PaperUnit | ''>('');
  const [real, setReal] = useState('');
  const [realUnit, setRealUnit] = useState<LengthUnit | ''>('');
  const [yPaper, setYPaper] = useState('');
  const [yPaperUnit, setYPaperUnit] = useState<PaperUnit | ''>('');
  const [yReal, setYReal] = useState('');
  const [yRealUnit, setYRealUnit] = useState<LengthUnit | ''>('');
  const [pendingPrec, setPendingPrec] = useState('d2');
  const [applyOpen, setApplyOpen] = useState(false);
  const [applyMode, setApplyMode] = useState<'all' | 'range'>('all');
  const [applyText, setApplyText] = useState('');
  const [applyError, setApplyError] = useState(false);
  const skip = useRef(false);
  const scaleKey = scale ? `${scale.label}|${scale.metersPerPoint}|${scale.unit}|${scale.yMetersPerPoint ?? ''}` : '';

  const fill = (next: Scale | null, presets = saved) => {
    setMode(next && matchPreset(next, presets) ? 'preset' : 'custom');
    setSeparateY(next?.yMetersPerPoint != null);
    if (!next) {
      setPaper('');
      setPaperUnit('');
      setReal('');
      setRealUnit('');
      setYPaper('');
      setYPaperUnit('');
      setYReal('');
      setYRealUnit('');
      return;
    }
    const parts = scaleParts(next);
    setPaper(formatScaleNumber(parts.paper, true));
    setPaperUnit(parts.paperUnit);
    setReal(formatScaleNumber(parts.real, true));
    setRealUnit(parts.realUnit);
    const yScale = next.yMetersPerPoint != null ? scaleParts({ ...next, metersPerPoint: next.yMetersPerPoint }) : parts;
    setYPaper(formatScaleNumber(yScale.paper, true));
    setYPaperUnit(yScale.paperUnit);
    setYReal(formatScaleNumber(yScale.real, true));
    setYRealUnit(yScale.realUnit);
  };

  useEffect(() => {
    if (skip.current) {
      skip.current = false;
      return;
    }
    fill(scale);
    // The page or an outside edit (calibration, another control) replaces what was typed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pageIndex, scaleKey]);

  const closeApply = () => setApplyOpen(false);
  useDismiss(applyOpen, closeApply);

  const prec = precisionValue(scale, pendingPrec);
  const fracOk = (realUnit || scale?.unit) === 'ft' || (realUnit || scale?.unit) === 'in' || (!scale && !realUnit && system === 'imperial');

  const keep = (base: Scale, y?: number): Scale => {
    const next: Scale = {
      ...base,
      ...(scale?.areaUnit ? { areaUnit: scale.areaUnit } : {}),
      ...(scale?.volumeUnit ? { volumeUnit: scale.volumeUnit } : {}),
      ...(scale?.areaLabel ? { areaLabel: scale.areaLabel } : {}),
      ...(scale?.volumeLabel ? { volumeLabel: scale.volumeLabel } : {}),
      ...(scale?.anglePrecision != null ? { anglePrecision: scale.anglePrecision } : {}),
    };
    if (separateY) next.yMetersPerPoint = y ?? scale?.yMetersPerPoint ?? next.metersPerPoint;
    return next;
  };

  const commitBuilt = (built: Scale | null, y?: number) => {
    if (!built || !onScale) return;
    const builtin = SCALE_PRESETS.find((p) => closeScale(p.scale, built));
    const base = builtin ? { ...builtin.scale, feetInches: built.feetInches, precision: built.precision } : built;
    skip.current = true;
    onScale(keep(base, y));
  };

  const commitFields = (
    patch: Partial<{ paper: string; paperUnit: PaperUnit | ''; real: string; realUnit: LengthUnit | ''; yPaper: string; yPaperUnit: PaperUnit | ''; yReal: string; yRealUnit: LengthUnit | '' }> = {},
  ) => {
    const paperN = parseScaleNumber(patch.paper ?? paper);
    const realN = parseScaleNumber(patch.real ?? real);
    const pu = patch.paperUnit ?? paperUnit;
    const ru = patch.realUnit ?? realUnit;
    if (!paperN || !realN || !pu || !ru) return;
    const { feetInches, precision } = committedFormat(prec, ru, scale);
    let y: number | undefined;
    if (separateY) {
      const yPaperN = parseScaleNumber(patch.yPaper ?? yPaper);
      const yPu = patch.yPaperUnit ?? yPaperUnit;
      const yRealN = parseScaleNumber(patch.yReal ?? yReal);
      const yRu = patch.yRealUnit ?? yRealUnit;
      y = yPaperN && yPu && yRealN && yRu ? scaleFromParts(yPaperN, yPu, yRealN, yRu)?.metersPerPoint : scale?.yMetersPerPoint;
    }
    commitBuilt(scaleFromParts(paperN, pu, realN, ru, { feetInches, precision }), y);
  };

  const onPageUnits = (patch: { unitSystem?: UnitSystem; lengthUnit?: LengthUnit; areaUnit?: LengthUnit; volumeUnit?: LengthUnit }) => {
    if (!scale || !onScale) return;
    onScale(scaleWithPageUnits(scale, patch));
  };

  const onPrecision = (value: string) => {
    const feetInches = value[0] === 'f';
    const precision = Number(value.slice(1));
    if (!scale || !onScale) {
      setPendingPrec(value);
      return;
    }
    const fi = feetInches && (scale.unit === 'ft' || scale.unit === 'in');
    skip.current = true;
    onScale({ ...scale, feetInches: fi, precision });
  };

  const choosePreset = (value: string, axis: 'x' | 'y') => {
    const savedHit = value.startsWith('saved:') ? saved.find((s) => `saved:${s.label}` === value) : undefined;
    const builtin = SCALE_PRESETS.find((p) => p.label === value);
    const chosen = savedHit?.scale ?? builtin?.scale;
    if (!chosen || !onScale) return;
    skip.current = true;
    if (axis === 'y' && scale) onScale({ ...scale, yMetersPerPoint: chosen.metersPerPoint });
    else onScale(keep(chosen, separateY ? (scale?.yMetersPerPoint ?? chosen.metersPerPoint) : undefined));
  };

  const presetValue = (axis: 'x' | 'y') => {
    const target = !scale ? null : axis === 'y' && scale.yMetersPerPoint != null ? { ...scale, metersPerPoint: scale.yMetersPerPoint, label: '' } : scale;
    if (!target) return '';
    const savedHit = saved.find((s) => closeScale(s.scale, target));
    if (savedHit) return `saved:${savedHit.label}`;
    return SCALE_PRESETS.find((p) => closeScale(p.scale, target))?.label ?? '';
  };

  const realUnits = unitsFor(system, LENGTH_UNITS, (realUnit || scale?.unit || undefined) as LengthUnit | undefined);
  const yUnits = unitsFor(system, LENGTH_UNITS, (yRealUnit || undefined) as LengthUnit | undefined);
  const matched = scale ? matchPreset(scale, saved) : null;
  const canSave = !!scale && !!onScale && !SCALE_PRESETS.some((p) => closeScale(p.scale, scale));

  const presetSelect = (axis: 'x' | 'y', value: string) => {
    const current = value.startsWith('saved:') ? undefined : SCALE_PRESETS.find((p) => p.label === value);
    // A scale from the other measurement system (a metric ratio while working in imperial) still has to appear.
    const outside = current && !groups.includes(current.group);
    return (
    <select aria-label={axis === 'y' ? msg('Y scale preset') : msg('Scale preset')} value={value} disabled={!onScale || (axis === 'y' && !scale)} onChange={(e) => choosePreset(e.target.value, axis)}>
      <option value="" disabled>
        {scale && !value ? scale.label : msg('Preset')}
      </option>
      {outside && <option value={current.label}>{current.label}</option>}
      {saved.length > 0 && (
        <optgroup label={msg('Saved')}>
          {saved.map((s) => (
            <option key={s.label} value={`saved:${s.label}`}>
              {s.label}
            </option>
          ))}
        </optgroup>
      )}
      {groups.map((group) => (
        <optgroup key={group} label={group}>
          {SCALE_PRESETS.filter((p) => p.group === group).map((p) => (
            <option key={p.label} value={p.label}>
              {p.label}
            </option>
          ))}
        </optgroup>
      ))}
    </select>
    );
  };

  const equation = (
    axis: string,
    paperValue: string,
    setPaperValue: (v: string) => void,
    pu: PaperUnit | '',
    setPu: (v: PaperUnit) => void,
    realValue: string,
    setRealValue: (v: string) => void,
    ru: LengthUnit | '',
    setRu: (v: LengthUnit) => void,
    units: readonly LengthUnit[],
    onCommit: () => void,
  ) => (
    <div className="ms-eq">
      <input aria-label={msg('{axis} paper length', { axis })} value={paperValue} disabled={!onScale} onChange={(e) => setPaperValue(e.target.value)} onBlur={onCommit} onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()} />
      <select aria-label={msg('{axis} paper unit', { axis })} value={pu} disabled={!onScale} onChange={(e) => { setPu(e.target.value as PaperUnit); }}>
        <option value="" disabled hidden />
        {PAPER_UNITS.map((u) => (
          <option key={u} value={u}>
            {u}
          </option>
        ))}
      </select>
      <span className="ms-eq-sign">=</span>
      <input aria-label={msg('{axis} real length', { axis })} value={realValue} disabled={!onScale} onChange={(e) => setRealValue(e.target.value)} onBlur={onCommit} onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()} />
      <select aria-label={msg('{axis} real unit', { axis })} value={ru} disabled={!onScale} onChange={(e) => setRu(e.target.value as LengthUnit)}>
        <option value="" disabled hidden />
        {units.map((u) => (
          <option key={u} value={u}>
            {u}
          </option>
        ))}
      </select>
    </div>
  );

  const applyPages = () => {
    const pages = pagesOf(applyMode, applyText, pageCount);
    if (!pages || !onApplyScale) {
      setApplyError(true);
      return;
    }
    onApplyScale(pages);
    setApplyOpen(false);
    setApplyError(false);
  };

  return (
    <div className="ms-block">
      <div className="ms-line">
        <span className="ms-k">{msg('Page:')}</span>
        <div className="ms-v ms-page">
          <span className="ms-name" title={pageName}>{pageName || '—'}</span>
          <div className="ms-pop-wrap" data-ms-pop>
            <button type="button" className="ms-btn" disabled={!onApplyScale} title={onApplyScale ? msg('Use this page’s scale on other pages') : msg('Set a scale on this page first')} onClick={() => { setApplyError(false); setApplyOpen((v) => !v); }}>
              {keyed(msgParts('{copyicon} Add Scale to More Pages', { copyicon: <CopyIcon /> }))}
            </button>
            {applyOpen && (
              <div className="ms-menu ms-apply" role="dialog" aria-label={msg('Add scale to more pages')}>
                <label className="ms-check">
                  {keyed(msgParts('{input} All pages', { input: <input type="radio" name="ms-apply" checked={applyMode === 'all'} onChange={() => setApplyMode('all')} /> }))}
                </label>
                <label className="ms-check">
                  {keyed(msgParts('{input} Pages', { input: <input type="radio" name="ms-apply" checked={applyMode === 'range'} onChange={() => setApplyMode('range')} /> }))}
                </label>
                <input aria-label={msg('Page range')} placeholder="1-3, 5" value={applyText} disabled={applyMode !== 'range'} aria-invalid={applyError} onChange={(e) => { setApplyText(e.target.value); setApplyError(false); }} onKeyDown={(e) => e.key === 'Enter' && applyPages()} />
                <div className="ms-apply-actions">
                  <button type="button" className="ms-btn" onClick={closeApply}>{msg('Cancel')}</button>
                  <button type="button" className="ms-btn" onClick={applyPages}>{msg('Apply')}</button>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
      <div className="ms-line">
        <span className="ms-k">{msg('Scale:')}</span>
        <button type="button" className="ms-btn" disabled={!onCalibrate} title={tip('calibrate')} onClick={() => onCalibrate?.()}>
          {msg('Calibrate')}
        </button>
      </div>
      <div className="ms-line">
        <span className="ms-k" />
        <div className="ms-radios">
          <label className="ms-check">
            {keyed(msgParts('{input} Preset', { input: <input type="radio" name="ms-scale-mode" checked={mode === 'preset'} disabled={!onScale} onChange={() => setMode('preset')} /> }))}
          </label>
          <label className="ms-check">
            {keyed(msgParts('{input} Custom', { input: <input type="radio" name="ms-scale-mode" checked={mode === 'custom'} disabled={!onScale} onChange={() => setMode('custom')} /> }))}
          </label>
        </div>
      </div>
      <div className="ms-line">
        <span className="ms-k">{separateY ? 'X' : ''}</span>
        <div className="ms-v">
          {mode === 'preset'
            ? presetSelect('x', presetValue('x'))
            : equation('X', paper, setPaper, paperUnit, (u) => { setPaperUnit(u); commitFields({ paperUnit: u }); }, real, setReal, realUnit, (u) => { setRealUnit(u); commitFields({ realUnit: u }); }, realUnits, () => commitFields())}
        </div>
      </div>
      {separateY && (
        <div className="ms-line">
          <span className="ms-k">Y</span>
          <div className="ms-v">
            {mode === 'preset'
              ? presetSelect('y', presetValue('y'))
              : equation(
                'Y',
                yPaper,
                setYPaper,
                yPaperUnit,
                (u) => {
                  setYPaperUnit(u);
                  commitFields({ yPaperUnit: u });
                },
                yReal,
                setYReal,
                yRealUnit,
                (u) => {
                  setYRealUnit(u);
                  commitFields({ yRealUnit: u });
                },
                yUnits,
                () => commitFields(),
              )}
          </div>
        </div>
      )}
      <div className="ms-line">
        <span className="ms-k" />
        <div className="ms-preset-actions">
          <button
            type="button"
            className="ms-btn"
            disabled={!canSave}
            title={canSave ? msg('Save this scale in the preset list') : msg('Set a custom scale first')}
            onClick={() => {
              if (!scale) return;
              const label = scale.label === 'Calibrated' || scale.label === '1:1 (not set)' ? scaleEquation(scale) : scale.label;
              const next = [{ label, scale: { ...scale, label } }, ...saved.filter((s) => s.label !== label)];
              writePresets(next);
              setSaved(next);
            }}
          >
            {msg('+ Add Preset')}
          </button>
          {matched?.kind === 'saved' && (
            <button
              type="button"
              className="ms-btn"
              onClick={() => {
                const next = saved.filter((s) => s.label !== matched.label);
                writePresets(next);
                setSaved(next);
              }}
            >
              {msg('Remove')}
            </button>
          )}
        </div>
      </div>
      <div className="ms-line">
        <span className="ms-k" />
        <label className="ms-check">
          {keyed(msgParts('{input}Separate Y Scale', { input: <input type="checkbox" checked={separateY} disabled={!onScale} onChange={(e) => { const on = e.target.checked; setSeparateY(on); if (!scale || !onScale) return; skip.current = true; if (on) onScale({ ...scale, yMetersPerPoint: scale.yMetersPerPoint ?? scale.metersPerPoint }); else { const next = { ...scale }; delete next.yMetersPerPoint; onScale(next); } }} /> }))}
        </label>
      </div>
      <div className="ms-line">
        <span className="ms-k">{msg('Units:')}</span>
        <select
          className="ms-precision"
          aria-label={msg('Page default units')}
          value={pageSystem}
          disabled={!onScale || !scale}
          title={!scale ? msg('Set a scale on this page first') : msg('Default measurement unit system for this page')}
          onChange={(e) => onPageUnits({ unitSystem: e.target.value as UnitSystem })}
        >
          <option value="metric">{msg('Metric')}</option>
          <option value="imperial">{msg('Imperial')}</option>
        </select>
      </div>
      <div className="ms-line">
        <span className="ms-k">{msg('Length:')}</span>
        <select
          className="ms-precision"
          aria-label={msg('Page default length unit')}
          value={pageLengthUnit}
          disabled={!onScale || !scale}
          title={!scale ? msg('Set a scale on this page first') : msg('Default length unit for measurements on this page')}
          onChange={(e) => onPageUnits({ lengthUnit: e.target.value as LengthUnit })}
        >
          {DEFAULT_UNIT_CHOICES[pageSystem].length.map((u) => (
            <option key={u} value={u}>
              {lengthUnitName(u)}
            </option>
          ))}
        </select>
      </div>
      <div className="ms-line">
        <span className="ms-k">{msg('Area:')}</span>
        <select
          className="ms-precision"
          aria-label={msg('Page default area unit')}
          value={pageAreaUnit}
          disabled={!onScale || !scale}
          title={!scale ? msg('Set a scale on this page first') : msg('Default area unit for measurements on this page')}
          onChange={(e) => onPageUnits({ areaUnit: e.target.value as LengthUnit })}
        >
          {DEFAULT_UNIT_CHOICES[pageSystem].area.map((u) => (
            <option key={u} value={u}>
              {AREA_LABELS[u]}
            </option>
          ))}
        </select>
      </div>
      <div className="ms-line">
        <span className="ms-k">{msg('Volume:')}</span>
        <select
          className="ms-precision"
          aria-label={msg('Page default volume unit')}
          value={pageVolumeUnit}
          disabled={!onScale || !scale}
          title={!scale ? msg('Set a scale on this page first') : msg('Default volume unit for measurements on this page')}
          onChange={(e) => onPageUnits({ volumeUnit: e.target.value as LengthUnit })}
        >
          {DEFAULT_UNIT_CHOICES[pageSystem].volume.map((u) => (
            <option key={u} value={u}>
              {VOLUME_LABELS[u]}
            </option>
          ))}
        </select>
      </div>
      <div className="ms-line">
        <span className="ms-k">{msg('Precision:')}</span>
        <select className="ms-precision" aria-label={msg('Precision')} value={prec} disabled={!onScale} onChange={(e) => onPrecision(e.target.value)}>
          {DECIMAL_PRECISIONS.map((p) => (
            <option key={`d${p}`} value={`d${p}`}>
              {precisionText(`d${p}`)}
            </option>
          ))}
          {fracOk &&
            FRACTION_PRECISIONS.map((p) => (
              <option key={`f${p}`} value={`f${p}`}>
                {precisionText(`f${p}`)}
              </option>
            ))}
        </select>
      </div>
    </div>
  );
}

function Properties({
  markups,
  selected,
  store,
  defaults,
  onDefaults,
  editable,
  takeoff,
}: {
  markups: Markup[];
  selected: ReadonlySet<string>;
  store: MarkupDocument | null;
  defaults: MeasureDefaults;
  onDefaults: (next: MeasureDefaults) => void;
  editable: boolean;
  takeoff: TakeoffProps | null;
}) {
  const chosen = markups.filter((m) => selected.has(m.id) && isMeasureKind(m.type));
  const canEdit = chosen.length ? !!store && chosen.every((m) => store.mayEdit(m)) : editable;
  const key = chosen.length ? chosen.map((m) => `${m.id}:${m.subject ?? ''}:${m.text ?? ''}`).join('|') : `d:${defaults.subject}:${defaults.label}`;
  const [subject, setSubject] = useState('');
  const [label, setLabel] = useState('');
  useEffect(() => {
    if (chosen.length) {
      setSubject(chosen[0]!.subject ?? '');
      setLabel(chosen[0]!.text ?? '');
    } else {
      setSubject(defaults.subject);
      setLabel(defaults.label);
    }
    // key already covers the markup fields and the defaults.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  const commit = () => {
    if (!chosen.length || !store) {
      if (!chosen.length) onDefaults({ ...defaults, subject, label });
      return;
    }
    if (!canEdit) return;
    const subjectValue = subject.trim();
    const labelValue = label.trim();
    const subjectSame = chosen.every((m) => (m.subject ?? '') === subjectValue);
    const labelSame = chosen.every((m) => (m.text ?? '') === labelValue);
    if (subjectSame && labelSame) return;
    store.checkpoint();
    store.batch(() =>
      chosen.forEach((m) =>
        store.update(m.id, {
          ...(subjectSame ? {} : { subject: subjectValue || undefined }),
          ...(labelSame ? {} : { text: labelValue || undefined }),
        }),
      ),
    );
  };

  return (
    <div className="ms-block">
      <label className="ms-line">
        <span className="ms-k">{msg('Subject:')}</span>
        <input
          value={subject}
          disabled={!canEdit}
          onChange={(e) => {
            setSubject(e.target.value);
            if (!chosen.length) onDefaults({ ...defaults, subject: e.target.value, label });
          }}
          onBlur={commit}
        />
      </label>
      <label className="ms-line">
        <span className="ms-k">{msg('Label:')}</span>
        <input
          value={label}
          disabled={!canEdit}
          onChange={(e) => {
            setLabel(e.target.value);
            if (!chosen.length) onDefaults({ ...defaults, subject, label: e.target.value });
          }}
          onBlur={commit}
        />
      </label>
      {takeoff && <AssemblyPicker chosen={chosen.filter(takesAssembly)} selected={markups.filter((m) => selected.has(m.id)).length} store={store} canEdit={canEdit} defaults={defaults} onDefaults={onDefaults} takeoff={takeoff} />}
    </div>
  );
}

/**
 * Which assembly the selected measurements (or, with none selected, the next one) are taken off
 * as, and what that comes to. Picking one also names a measurement after it while its subject is
 * empty or still the old assembly's name.
 */
function AssemblyPicker({
  chosen,
  selected,
  store,
  canEdit,
  defaults,
  onDefaults,
  takeoff,
}: {
  /** The selected markups that can take an assembly (see takesAssembly). */
  chosen: Markup[];
  /** How many markups are selected in all. */
  selected: number;
  store: MarkupDocument | null;
  canEdit: boolean;
  defaults: MeasureDefaults;
  onDefaults: (next: MeasureDefaults) => void;
  takeoff: TakeoffProps;
}) {
  const { assemblies } = takeoff;
  const { choice, pick: choose, setInput, dialog } = useAssemblyChoice({ chosen, selected, store, canEdit, defaults, onDefaults, assemblies });
  const { value, assembly: shared } = choice;
  const pick = (id: string) => (id === '__manage' ? takeoff.onManage() : choose(id));
  const rows = chosen.length ? takeoff.totals(chosen) : [];
  return (
    <>
      <label className="ms-line">
        <span className="ms-k">{msg('Assembly:')}</span>
        <select aria-label={msg('Assembly')} value={value} disabled={!canEdit || choice.target === 'none'} title={choice.target === 'none' ? msg('No measurements selected') : undefined} onChange={(e) => pick(e.target.value)}>
          {value === '*' && <option value="*">{msg('(several)')}</option>}
          <option value="">{msg('None')}</option>
          {assemblies.map((a) => (
            <option key={a.id} value={a.id}>
              {a.name}
            </option>
          ))}
          {value && value !== '*' && !assemblies.some((a) => a.id === value) && <option value={value}>{msg('(deleted assembly)')}</option>}
          <option value="__manage">{msg('Manage assemblies…')}</option>
        </select>
      </label>
      {shared && shared.variables.length > 0 && choice.varies.size === 0 && (
        <div className="ms-asm-inputs" role="group" aria-label={msg('Assembly inputs')}>
          <span className="ms-k">{msg('Inputs:')}</span>
          <AssemblyInputFields key={`${chosen.map((m) => m.id).join(',')}:${shared.id}`} assembly={shared} values={choice.values} disabled={!canEdit} commitOnBlur onChange={setInput} />
        </div>
      )}
      {dialog}
      {rows.length > 0 && (
        <ul className="ms-asm-items" aria-label={msg('Assembly quantities')}>
          {rows.map((r) => (
            <li key={r.key}>
              <span>
                {r.item}
                {r.setByHand > 0 && (
                  <span className="set-by-hand" title={msg('Set by hand when the takeoff was approved: it does not follow changes to the measurement')}>
                    {' '}
                    ✎
                  </span>
                )}
              </span>
              <span className={r.errors ? 'qty err' : 'qty'} title={r.errors ? msg('The formula could not be worked out') : r.setByHand ? msg('Set by hand') : undefined}>
                {r.errors ? '⚠' : `${formatNumber(r.total, r.total % 1 ? 2 : 0)} ${r.unit}`}
              </span>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

/** A scale picked from the saved ones and the presets, shown by the one it matches. */
function ScaleSelect({
  scale,
  ariaLabel,
  disabled,
  saved,
  system,
  onPick,
}: {
  scale: Scale;
  ariaLabel: string;
  disabled: boolean;
  saved: readonly { label: string; scale: Scale }[];
  system: UnitSystem;
  onPick: (scale: Scale) => void;
}) {
  // Saved options carry a `saved:` value, so a saved scale and a preset of the same name stay two choices.
  const savedHit = saved.find((s) => closeScale(s.scale, scale));
  const presetHit = SCALE_PRESETS.find((p) => closeScale(p.scale, scale));
  const value = savedHit ? `saved:${savedHit.label}` : (presetHit?.label ?? '');
  return (
    <select
      value={value}
      aria-label={ariaLabel}
      disabled={disabled}
      onChange={(e) => {
        const v = e.target.value;
        const next = v.startsWith('saved:') ? saved.find((s) => `saved:${s.label}` === v)?.scale : SCALE_PRESETS.find((p) => p.label === v)?.scale;
        if (next) onPick(next);
      }}
    >
      {!value && <option value="">{scale.label}</option>}
      {saved.length > 0 && (
        <optgroup label={msg('Saved')}>
          {saved.map((s) => (
            <option key={s.label} value={`saved:${s.label}`}>
              {s.label}
            </option>
          ))}
        </optgroup>
      )}
      {/* A preset a saved scale of the same name and ratio already stands for is listed once. */}
      {SCALE_PRESETS.filter((p) => (SCALE_GROUPS[system].includes(p.group) || p === presetHit) && !saved.some((s) => s.label === p.label && closeScale(s.scale, p.scale))).map((p) => (
        <option key={p.label} value={p.label}>
          {p.label}
        </option>
      ))}
    </select>
  );
}

function Viewports({
  viewports,
  allViewports,
  actions,
  adding,
}: {
  viewports: readonly Viewport[];
  allViewports: readonly Viewport[];
  actions: { add: () => void; update: (v: Viewport) => void; remove: (id: string) => void } | null;
  adding: boolean;
}) {
  const system = useSettings().unitSystem;
  const [saved] = useState(loadPresets);
  const [picked, setPicked] = useState<string | null>(null);
  const [menu, setMenu] = useState(false);
  const close = () => setMenu(false);
  useDismiss(menu, close);
  useEffect(() => {
    if (picked && !viewports.some((v) => v.id === picked)) setPicked(null);
  }, [viewports, picked]);

  const removeMany = (list: readonly Viewport[], ask: string) => {
    if (!actions || !list.length || !confirm(ask)) return;
    list.forEach((v) => actions.remove(v.id));
    setPicked(null);
    setMenu(false);
  };

  return (
    <div className="viewports">
      <div className="ms-vp-box" role="listbox" aria-label={msg('Viewports')}>
        {viewports.map((v) => (
          <div key={v.id} className={`ms-vp-row${picked === v.id ? ' on' : ''}`} role="option" aria-selected={picked === v.id} onMouseDown={() => setPicked(v.id)}>
            <input
              key={`${v.id}:${v.name}`}
              defaultValue={v.name}
              aria-label={msg('Viewport name')}
              disabled={!actions}
              onBlur={(e) => {
                const name = e.target.value.trim();
                if (name && name !== v.name) actions?.update({ ...v, name });
              }}
              onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
            />
            <ScaleSelect
              scale={v.scale}
              ariaLabel={v.scale.yMetersPerPoint != null ? msg('Viewport X scale') : msg('Viewport scale')}
              disabled={!actions}
              saved={saved}
              system={system}
              // A separate Y scale stays when X is changed.
              onPick={(next) => actions?.update({ ...v, scale: v.scale.yMetersPerPoint != null ? { ...next, yMetersPerPoint: v.scale.yMetersPerPoint } : next })}
            />
            <label className="ms-vp-sepy" title={msg('Scale the viewport differently up and down than across')}>
              {keyed(msgParts('{input}Separate Y scale', { input: <input type="checkbox" checked={v.scale.yMetersPerPoint != null} disabled={!actions} onChange={(e) => { const { yMetersPerPoint: _y, ...x } = v.scale; actions?.update({ ...v, scale: e.target.checked ? { ...x, yMetersPerPoint: x.metersPerPoint } : x }); }} /> }))}
            </label>
            {v.scale.yMetersPerPoint != null && (
              <ScaleSelect
                scale={{ ...v.scale, metersPerPoint: v.scale.yMetersPerPoint, label: yScaleLabel(v.scale) ?? v.scale.label }}
                ariaLabel={msg('Viewport Y scale')}
                disabled={!actions}
                saved={saved}
                system={system}
                onPick={(next) => actions?.update({ ...v, scale: { ...v.scale, yMetersPerPoint: next.metersPerPoint } })}
              />
            )}
          </div>
        ))}
      </div>
      <div className="viewports-head">
        <button type="button" className={`ms-glyph${adding ? ' on' : ''}`} title={msg('Drag a box around a detail drawn at another scale')} disabled={!actions} onClick={() => actions?.add()}>
          +
        </button>
        <button type="button" className="ms-glyph" title={msg('Delete the selected viewport')} disabled={!actions || !picked} onClick={() => picked && actions?.remove(picked)}>
          ×
        </button>
        <span className="ms-grow" />
        <div className="ms-pop-wrap" data-ms-pop>
          <button type="button" className="ms-glyph" title={msg('Delete viewports')} disabled={!actions || !allViewports.length} aria-expanded={menu} aria-label={msg('Delete viewports')} onClick={() => setMenu((v) => !v)}>
            <TrashIcon />
            <Chevron />
          </button>
          {menu && (
            <div className="ms-menu up" role="menu">
              <button type="button" role="menuitem" disabled={!viewports.length} onClick={() => removeMany(viewports, msg('Delete the viewports on this page?'))}>
                {msg('Delete on this page')}
              </button>
              <button type="button" role="menuitem" onClick={() => removeMany(allViewports, msg('Delete every viewport in this document?'))}>
                {msg('Delete in the document')}
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export function MeasurementsPanel({
  markups,
  scales,
  selected,
  onSelect,
  pageIndex,
  pageCount,
  pageName,
  onScale,
  onApplyScale,
  scaleOf,
  viewports,
  allViewports,
  onViewports,
  tool,
  onTool,
  store,
  defaults,
  onDefaults,
  takeoff = null,
}: {
  markups: Markup[];
  scales: Readonly<Record<number, Scale>>;
  selected: ReadonlySet<string>;
  onSelect: (m: Markup) => void;
  pageIndex: number;
  pageCount: number;
  pageName: string;
  onScale: ((scale: Scale) => void) | null;
  /** Applies the current page's scale to these pages. Null until the page has a scale. */
  onApplyScale: ((pages: number[]) => void) | null;
  scaleOf: (m: Markup) => Scale;
  viewports: readonly Viewport[];
  allViewports: readonly Viewport[];
  onViewports: { add: () => void; update: (v: Viewport) => void; remove: (id: string) => void } | null;
  tool: Tool;
  onTool: ((tool: Tool) => void) | null;
  store: MarkupDocument | null;
  defaults: MeasureDefaults;
  onDefaults: (next: MeasureDefaults) => void;
  takeoff?: TakeoffProps | null;
}) {
  const scale = scales[pageIndex] ?? null;
  const [open, setOpen] = usePersistedState('nb.measure.sections', { scale: true, props: true, view: true, list: true }, (v): v is { scale: boolean; props: boolean; view: boolean; list: boolean } => {
    const o = v as Record<string, unknown> | null;
    return !!o && typeof o === 'object' && (['scale', 'props', 'view', 'list'] as const).every((k) => typeof o[k] === 'boolean');
  });
  const rows = markups.filter((m) => isMeasureKind(m.type));
  const toggle = (key: keyof typeof open) => setOpen((s) => ({ ...s, [key]: !s[key] }));
  const totals = new Map<MeasureKind, { value: number; scale: Scale; n: number }>();
  for (const m of rows) {
    // AI drafts wait for review: left out of totals, as in reports.
    if (!isMeasureKind(m.type) || m.type === 'angle' || isAiDraft(m)) continue;
    const rowScale = scaleOf(m);
    const value = measureValue(m.type, m.points, rowScale.metersPerPoint, measureProps(m), rowScale.yMetersPerPoint);
    const kind = measureKindOf(m);
    const t = totals.get(kind) ?? { value: 0, scale: rowScale, n: 0 };
    t.value += value;
    t.n++;
    totals.set(kind, t);
  }

  const section = (key: keyof typeof open, title: string, body: ReactNode, className?: string) => (
    <section className={className}>
      <button type="button" className="ms-twist" aria-expanded={open[key]} onClick={() => toggle(key)}>
        <svg viewBox="0 0 8 6" width="8" height="6" className={open[key] ? '' : 'shut'} aria-hidden="true">
          <polyline points="1,1.2 4,4.2 7,1.2" fill="none" stroke="currentColor" strokeWidth="1.4" />
        </svg>
        {title}
      </button>
      {open[key] && body}
    </section>
  );

  return (
    <div className="measure-panel">
      <ToolStrip tool={tool} onTool={onTool} />
      {section(
        'scale',
        msg('Page Scale'),
        <PageScale scale={scale} pageIndex={pageIndex} pageCount={pageCount} pageName={pageName} onScale={onScale} onApplyScale={onApplyScale} onCalibrate={onTool ? () => onTool('calibrate') : null} />,
        'scale-settings',
      )}
      {section('props', msg('Measurement Properties'), <Properties markups={markups} selected={selected} store={store} defaults={defaults} onDefaults={onDefaults} editable={!!onTool || !!store} takeoff={takeoff} />)}
      {section('view', msg('Viewports'), <Viewports viewports={viewports} allViewports={allViewports} actions={onViewports} adding={tool === 'viewport'} />)}
      {rows.length > 0 &&
        section(
          'list',
          msg('On the drawing'),
          <>
            <ul className="bookmark-list">
              {rows.map((m) => {
                const rowScale = scaleOf(m);
                const value = isMeasureKind(m.type) ? measureValue(m.type, m.points, rowScale.metersPerPoint, measureProps(m), rowScale.yMetersPerPoint) : null;
                return (
                  <li key={m.id}>
                    <button type="button" className={`bookmark${selected.has(m.id) ? ' active' : ''}`} onClick={() => onSelect(m)}>
                      <span className="num">{m.subject || markupName(m.type)}</span>
                      <span className="name">
                        {msg('p. {page}', { page: m.pageIndex + 1 })}
                        {value !== null && isMeasureKind(m.type) ? ` · ${formatMeasure(m.type, value, rowScale, measureProps(m))}` : ''}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
            {totals.size > 0 && (
              <ul className="measure-totals">
                {[...totals].map(([kind, t]) => (
                  <li key={kind}>
                    {msg('Total {kind} ({count}): {measure}', { kind: markupName(kind), count: t.n, measure: formatMeasure(kind, t.value, t.scale) })}
                  </li>
                ))}
              </ul>
            )}
          </>,
        )}
    </div>
  );
}
