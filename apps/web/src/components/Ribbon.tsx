import { msg } from '@nb/i18n';
import { lazy } from '../i18n/lazy';
import { Children, createContext, Fragment, isValidElement, useCallback, useContext, useEffect, useLayoutEffect, useReducer, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import { clampFlyoutPosition, computeCollapsedGroups, DEFAULT_COLLAPSED_GROUP_WIDTH, type GroupMetric } from './ribbonCollapse';
import type { ModelAction, ModelViewEntry, ViewDirection } from '@nb/model3d';
import { DIRECTIONS as MODEL_DIRECTIONS } from '../commands/model3dCommands';
import { createPortal } from 'react-dom';
import type { Command } from '../commands/appCommands';
import { AREA_LABELS, VOLUME_LABELS, DECIMAL_PRECISIONS, FRACTION_PRECISIONS, UNIT_PRECISION, type LengthUnit } from '@nb/measure';
import { precisionText, precisionValue } from '../measure/scalePresets';
import { DEFAULT_UNIT_CHOICES, settings, switchUnitSystem, useSettings, type Settings, type UnitSystem } from '../settings/settings';
import { ScaleControl } from './ScaleControl';
import { shortcutLabel } from '../commands/shortcuts';
import { isMarkupTool, toolLabel, type Tool } from '../markup/MarkupTools';
import { FOLLOW_START, followFormat } from '../markup/selectionFormat';
import { pickedSlopePatch, pickedSpec, setSlopePick, useSlopePick, type SlopePick } from '../markup/slopePicker';
import { FLOW_SHAPES, isMeasureKind, type FlowShapeKind, type TakeoffTemplate } from '@nb/markup';
import { MENU_ICONS } from './menuIcons';
import { SEARCH_SLOT_ID, useMenubarSlot } from './menubarSlot';
import { ContextMenu, SEP, type ContextMenuState, type MenuEntry } from './ContextMenu';
import { loadEstimatingLibrary } from '../assemblies/estimatingLibrary';
import { StampMenu } from './StampsDialog';
import { RibbonAssembly } from './RibbonAssembly';
import { MARKUP_GROUPS, MARKUP_TOOLS, MarkupFields, MEASURE_GROUPS, MEASURE_TOOLS, StyleControls, toolTitle, type ToolBarProps, type UnitsScaleProps } from './ToolBar';
import { SnapshotScaleInput, snapshotsOf } from './SnapshotScaleField';
import { flowShapeName, lengthUnitName } from '../i18n/names';
import { addCommand, arrangeSlots, emptyRibbon, groupKey, MY_COMMANDS_GROUP, removeCommand, setTabCommands, type RibbonLayout } from '../workspace/toolbarLayout';
import type { RibbonTabGroups } from './CustomizeToolbarsDialog';

/** A 16 × 16 line icon for a ribbon button, drawn in the text colour. */
function ic(d: string, extra?: ReactNode): ReactNode {
  return (
    <svg className="tool-svg" viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={d} />
      {extra}
    </svg>
  );
}

/** Storey plans and elevations made from the model in front: picking one opens it. */
function ModelViewPicker({ model }: { model: RibbonProps['model3d'] }) {
  const { done } = useContext(Ctx);
  const views = model?.views ?? [];
  return (
    <label className="rb-select">
    <select
      aria-label={msg('Storey plans and elevations')}
      title={views.length ? msg('Open a storey plan or elevation') : msg('This model has no storeys or elevations to open')}
      disabled={!views.length}
      value={model?.openView ?? ''}
      onChange={(e) => {
        model?.run({ type: 'openView', id: e.target.value || null });
        done();
      }}
    >
      <option value="">{views.length ? msg('3D view') : msg('No plans')}</option>
      {views.some((v) => v.kind === 'storey') && (
        <optgroup label={msg('Storey plans')}>
          {views.filter((v) => v.kind === 'storey').map((v) => <option key={v.id} value={v.id}>{v.label}</option>)}
        </optgroup>
      )}
      {views.some((v) => v.kind === 'elevation') && (
        <optgroup label={msg('Elevations')}>
          {views.filter((v) => v.kind === 'elevation').map((v) => <option key={v.id} value={v.id}>{v.label}</option>)}
        </optgroup>
      )}
    </select>
    </label>
  );
}

const BOX_ICON = 'M3 5l5-2.5L13 5v6l-5 2.5L3 11zM3 5l5 2.5L13 5M8 7.5v6';

/** Icons for the commands the ribbon shows (tools use their toolbar icons). */
export const RIBBON_ICONS: Record<string, ReactNode> = {
  'model3d.orbit': ic('M8 2.5a5.5 5.5 0 1 1-5.4 4.4M2.6 6.9 1.5 4.5M2.6 6.9l2.5-.6', <circle cx="8" cy="8" r="1.6" />),
  'model3d.firstPerson': ic('M8 2a1.6 1.6 0 1 0 0 3.2A1.6 1.6 0 1 0 8 2zM5 14.5l1-6h4l1 6M5.5 9.5 3.5 7.5M10.5 9.5l2-2'),
  'model3d.plan': ic('M2 2.5h12v11H2zM2 8h6V2.5M8 8v5.5'),
  'model3d.walk': ic('M8.5 1.5a1.4 1.4 0 1 0 0 2.8 1.4 1.4 0 1 0 0-2.8zM7 14.5l1.5-5 2 2v3M8.5 9.5 9 6l2.5 2.5M9 6 6 7.5 5 10'),
  'model3d.miniMap': ic('M2 2.5h12v11H2z', <><rect x="8.5" y="8" width="4" height="4" /><path d="M10.5 9l.8 2h-1.6z" /></>),
  'model3d.perspective': ic('M2 4l5-2 7 2v8l-7 2-5-2zM7 2v12'),
  'model3d.orthographic': ic('M2 3h12v10H2zM8 3v10'),
  'model3d.fitAll': ic('M2 6V2h4M10 2h4v4M14 10v4h-4M6 14H2v-4', <rect x="5" y="5" width="6" height="6" />),
  'model3d.fitSelection': ic('M2 6V2h4M10 2h4v4M14 10v4h-4M6 14H2v-4', <circle cx="8" cy="8" r="2.5" />),
  'model3d.sectionBox': ic(BOX_ICON, <path d="M1.5 8h13" strokeDasharray="1.5 1.3" />),
  'model3d.clip': ic('M2 11l6-8 6 8zM1.5 8.5h13'),
  'model3d.clearClips': ic('M2 11l6-8 6 8zM3 3l10 10'),
  'model3d.select': ic('M3 2l9 5.5-4 1 2.5 5-1.8.8-2.4-5-3.3 3z'),
  'model3d.isolate': ic('M5 5h6v6H5z', <path d="M1.5 3V1.5H3M13 1.5h1.5V3M14.5 13v1.5H13M3 14.5H1.5V13" />),
  'model3d.hide': ic('M1.5 8s2.5-4.5 6.5-4.5S14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8zM2.5 2.5l11 11'),
  'model3d.showAll': ic('M1.5 8s2.5-4.5 6.5-4.5S14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8z', <circle cx="8" cy="8" r="2" />),
  'model3d.clearSelection': ic('M3 3l10 10M13 3 3 13'),
  'model3d.ghost': ic('M4 14V7a4 4 0 0 1 8 0v7l-2-1.5L8 14l-2-1.5z', <><circle cx="6.5" cy="7" r=".6" /><circle cx="9.5" cy="7" r=".6" /></>),
  'model3d.grid': ic('M2 2h12v12H2zM6 2v12M10 2v12M2 6h12M2 10h12'),
  'model3d.measureLength': ic('M2 11l9-9 3 3-9 9zM4.5 8.5l1.5 1.5M6.5 6.5l1 1M8.5 4.5l1.5 1.5'),
  'model3d.measureArea': ic('M2.5 3.5h11v9h-11z', <path d="M2.5 12.5 13.5 3.5" strokeDasharray="1.5 1.3" />),
  'model3d.measureAngle': ic('M2 13.5h12M2 13.5 11 3M6.5 13.5a4.5 4.5 0 0 0-1.3-3.2'),
  'model3d.measureVolume': ic(BOX_ICON),
  'model3d.view.iso': ic(BOX_ICON, <path d="M8 7.5 13 5" strokeDasharray="1.2 1.2" />),
  'model3d.clearMeasurements': ic('M3 4.5h10M6 4.5V3h4v1.5M4.5 4.5l.7 9h5.6l.7-9'),
  'model3d.closeView': ic(BOX_ICON),
  'edit.paste': MENU_ICONS.paste,
  'edit.pasteInPlace': ic('M5 3H3v11h10V3h-2M6 2h4v2.5H6z', <circle cx="8" cy="9.5" r="1.6" />),
  'edit.cut': MENU_ICONS.cut,
  'edit.copy': MENU_ICONS.copy,
  'edit.formatPainter': MENU_ICONS.painter,
  'edit.multiply': MENU_ICONS.multiply,
  'edit.undo': ic('M5.5 3 2.5 6l3 3M2.5 6h7a4 4 0 0 1 0 8H7'),
  'edit.redo': ic('M10.5 3l3 3-3 3M13.5 6h-7a4 4 0 0 0 0 8H9'),
  'edit.undoHistory': ic('M2.5 8a5.5 5.5 0 1 0 1.6-3.9M2.5 2.5v2.8h2.8M8 5v3.2l2 1.3'),
  'edit.selectAll': ic('M2 2h3M7 2h2M11 2h3v3M14 7v2M14 11v3h-3M9 14H7M5 14H2v-3M2 9V7M2 5V2M5 5h6v6H5z'),
  'edit.selectSimilar': ic('M2 2.5h5v5H2zM9 8.5h5v5H9zM9 2.5h5v5H9z', <path d="M2 8.5h5v5H2z" strokeDasharray="1.5 1.2" />),
  'edit.selectText': ic('M5 2.5h6M8 2.5v11M5 13.5h6'),
  'tool.pan': ic('M8 1.5v13M1.5 8h13M8 1.5 6 3.5M8 1.5l2 2M8 14.5l-2-2M8 14.5l2-2M1.5 8l2-2M1.5 8l2 2M14.5 8l-2-2M14.5 8l-2 2'),
  'tool.zoomBox': ic('M2 2h7v7H2zM8 8l5.5 5.5'),
  'edit.delete': MENU_ICONS.delete,
  'edit.hide': MENU_ICONS.hide,
  'edit.showHidden': ic('M1.5 8s2.5-4.5 6.5-4.5S14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8z', <circle cx="8" cy="8" r="1.8" />),
  'edit.find': ic('M10 10l4 4', <circle cx="6.5" cy="6.5" r="4.5" />),
  'edit.checkSpelling': ic('M2 11l2.5-7L7 11M3 8.5h3M9 9.5l2 2 4-5'),
  // Modify.
  'edit.move': ic('M8 1.5v13M1.5 8h13M8 1.5 6.2 3.3M8 1.5l1.8 1.8M8 14.5l-1.8-1.8M8 14.5l1.8-1.8M1.5 8l1.8-1.8M1.5 8l1.8 1.8M14.5 8l-1.8-1.8M14.5 8l-1.8 1.8'),
  'edit.copyBase': ic('M2 6h7v7.5H2zM6 2.5h8V10', <circle cx="2" cy="13.5" r="1.2" fill="currentColor" />),
  'edit.rotate': ic('M13 8a5 5 0 1 1-1.5-3.6M13 2v3h-3'),
  'edit.scale': ic('M2 14V8h6v6zM8 8l6-6M10 2h4v4'),
  'edit.mirror': ic('M8 1.5v13', <path d="M6 3.5 2 12h4zM10 3.5l4 8.5h-4z" />),
  'edit.alignPoints': ic('M2 13l5-5M9 6l5-5', <><circle cx="2" cy="13" r="1.2" /><circle cx="14" cy="1" r="1.2" /></>),
  'edit.stretch': ic('M2 4h6v8H2zM8 8h6M12 6l2 2-2 2'),
  'edit.scaleToLength': MENU_ICONS.scale,
  'edit.cropImage': ic('M4 1.5v10.5h10.5M1.5 4h10.5v10.5'),
  'edit.adjustImage': ic('M2 2h12v12H2z', <path d="M8 2v12M8 4.5h4M8 8h4M8 11.5h4" />),
  'edit.pictureColours': ic('M8 2c3 3.5 4.5 5.5 4.5 7.5a4.5 4.5 0 0 1-9 0C3.5 7.5 5 5.5 8 2z'),
  'edit.resetCrop': ic('M2 2h12v12H2z', <path d="M5 5h6v6H5z" strokeDasharray="2 1.5" />),
  'edit.createViewport': ic('M2 3h12v10H2z', <path d="M5 6h6v4H5z" strokeDasharray="2 1.5" />),
  'edit.offset': ic('M2 12.5 6 3.5h8M5 14.5l4-9h5'),
  'edit.trim': ic('M2 8h12M8 2v12', <path d="M10.5 6.5l2 2M12.5 6.5l-2 2" />),
  'edit.extend': ic('M2 8h8M10 8h3', <path d="M14 2v12M10 8h3.5" strokeDasharray="1.5 1.2" />),
  'edit.break': ic('M2 8h4.5M9.5 8H14M6.5 5.5v5M9.5 5.5v5'),
  'edit.lengthen': ic('M2 8h8M10 8l-2-2M10 8l-2 2M12 5v6'),
  'edit.fillet': ic('M2.5 14V8a5.5 5.5 0 0 1 5.5-5.5h6'),
  'edit.chamfer': ic('M2.5 14V6.5l4-4h7.5'),
  'edit.join': ic('M2 12l4-6h4l4-4', <><circle cx="6" cy="6" r="1.2" fill="currentColor" /><circle cx="10" cy="6" r="1.2" fill="currentColor" /></>),
  'edit.explode': ic('M2 13l3-5M7 5h3M12 4l2-2M6 9l1.5 1.5M10 9.5l1 2'),
  'edit.reverse': ic('M2 5h11M10 2l3 3-3 3M14 11H3M6 8l-3 3 3 3'),
  'edit.toCloud': ic('M4.5 12.5a2.5 2.5 0 0 1-.4-5 3.5 3.5 0 0 1 6.8-1A2.8 2.8 0 1 1 11.5 12.5z'),
  'edit.autoSize': ic('M2 4h12v8H2zM5 8h6M4 6.5 2.5 8 4 9.5M12 6.5l1.5 1.5-1.5 1.5'),
  'edit.arrayPolar': ic('M8 8', <><circle cx="8" cy="8" r="1" fill="currentColor" /><circle cx="8" cy="2.5" r="1.4" /><circle cx="13.2" cy="9.5" r="1.4" /><circle cx="2.8" cy="9.5" r="1.4" /><circle cx="8" cy="13.5" r="1.4" /></>),
  'edit.arrayPath': ic('M1.5 13c3-1 4-9 13-10', <><circle cx="3.5" cy="12" r="1.2" /><circle cx="7.3" cy="7.5" r="1.2" /><circle cx="12" cy="4" r="1.2" /></>),
  'edit.divide': ic('M2 8h12M2 6v4M6 6.5v3M10 6.5v3M14 6v4'),
  'edit.bringToFront': ic('M6 6h8v8H6z', <path d="M2 2h8v8H2z" fill="currentColor" fillOpacity="0.35" />),
  'edit.bringForward': ic('M2 2h8v8H2zM6 6h8v8H6z'),
  'edit.sendBackward': ic('M6 6h8v8H6zM2 2h8v8H2z'),
  'edit.sendToBack': ic('M2 2h8v8H2z', <path d="M6 6h8v8H6z" fill="currentColor" fillOpacity="0.35" />),
  'edit.flipHorizontal': ic('M8 1.5v13M6 4 2 8l4 4zM10 4l4 4-4 4z'),
  'edit.flipVertical': ic('M1.5 8h13M4 6l4-4 4 4zM4 10l4 4 4-4z'),
  'edit.alignLeft': ic('M2 1.5v13M4 4h9M4 10h6'),
  'edit.alignCenter': ic('M8 1.5v13M3 4h10M5 10h6'),
  'edit.alignRight': ic('M14 1.5v13M3 4h9M6 10h6'),
  'edit.alignTop': ic('M1.5 2h13M4 4v9M10 4v6'),
  'edit.alignMiddle': ic('M1.5 8h13M4 3v10M10 5v6'),
  'edit.alignBottom': ic('M1.5 14h13M4 3v9M10 6v6'),
  'edit.centerInDocument': ic('M1.5 1.5h13v13h-13z', <path d="M5 5h6v6H5zM8 1.5v3M8 11.5v3" />),
  'edit.sameWidth': ic('M2 5h12M2 11h12M2 3v4M14 3v4M2 9v4M14 9v4'),
  'edit.sameHeight': ic('M5 2v12M11 2v12M3 2h4M3 14h4M9 2h4M9 14h4'),
  'edit.sameSize': ic('M2 2h5v5H2zM9 9h5v5H9z'),
  'edit.distributeHorizontal': ic('M1.5 1.5v13M14.5 1.5v13M6 5h4v6H6z'),
  'edit.distributeVertical': ic('M1.5 1.5h13M1.5 14.5h13M5 6h6v4H5z'),
  'edit.group': ic('M1.5 1.5h13v13h-13z', <path d="M4 4h4v4H4zM8 8h4v4H8z" />),
  'edit.ungroup': ic('M2 2h5v5H2zM9 9h5v5H9z'),
  'edit.lock': ic('M4 7.5h8v6.5H4zM5.5 7.5V5a2.5 2.5 0 0 1 5 0v2.5'),
  'edit.editAction': ic('M5 11 11 5M7 5h4v4'),
  'edit.eraseContent': ic('M9.5 2.5 13.5 6.5 7 13H3.5L2 11.5z', <path d="M6 6l4 4M3.5 13h10" />),
  'edit.cutContent': ic('M2 2h12v8H2z', <><path d="M5 10l6 4.5M11 10l-6 4.5" /></>),
  'edit.editText': ic('M3 3h7M6.5 3v9M9 13l5-5-1.5-1.5-5 5V13z'),
  // Document.
  'document.insertPages': MENU_ICONS.pageInsert,
  'document.insertBlank': MENU_ICONS.pageBlank,
  'document.extractPages': MENU_ICONS.pageExtract,
  'document.replacePages': MENU_ICONS.pageReplace,
  'document.deletePages': MENU_ICONS.pageDelete,
  'document.rotatePages': MENU_ICONS.pageRotate,
  'document.cropPages': ic('M4 1.5v10.5h10.5M1.5 4h10.5v10.5'),
  'document.pageSetup': MENU_ICONS.pageSetup,
  'document.splitDocument': ic('M3.5 1.5h9v5h-9zM3.5 9.5h9v5h-9z'),
  'document.numberPages': MENU_ICONS.pageNumber,
  'document.headerFooter': ic('M3 1.5h10v13H3zM5 4h6M5 12h6'),
  'document.labelRegions': ic('M2 5.5 6.5 1.5H14v8l-4 4.5H2z', <circle cx="10.5" cy="4.8" r="1" />),
  // A sheet with its title block, where a standard's boxes read the number and title.
  'document.drawingStandards': ic('M1.5 2.5h13v11h-13zM8.5 9h6M8.5 9v4.5M8.5 11.25h6M10.5 9v2.25'),
  'document.addBookmark': ic('M4 1.5h8v13L8 11l-4 3.5z'),
  'document.ocr': ic('M2 5V2h3M11 2h3v3M14 11v3h-3M5 14H2v-3M5 6h6M5 8.5h6M5 11h4'),
  'document.flatten': MENU_ICONS.flatten,
  'document.unflatten': ic('M5.5 9 3 2.5h10L10.5 9M6.5 9a1.5 1.5 0 0 0 3 0M8 11v3.5'),
  'document.reduceSize': ic('M3.5 1.5h9v13h-9zM8 4v7M5.5 8.5 8 11l2.5-2.5'),
  'document.repair': ic('M10.5 2a3 3 0 0 0-3.7 3.7L2 10.5 4.5 13l4.8-4.8A3 3 0 0 0 13 4.5l-2 2-1.5-1.5 2-2z'),
  'document.colour': ic('M8 2c3 3.5 4.5 5.5 4.5 7.5a4.5 4.5 0 0 1-9 0C3.5 7.5 5 5.5 8 2z'),
  'document.compare': ic('M1.5 2.5h5.5v11H1.5zM9 2.5h5.5v11H9zM3 6h2.5M10.5 6H13M3 9h2.5M10.5 9H13'),
  // Two sheets with a spark between them: the comparison an AI judges by meaning.
  'document.semanticCompare': ic('M1.5 2.5h4.5v11H1.5zM10 2.5h4.5v11H10zM8 4.5v2M7 5.5h2M8 9.5v2M7 10.5h2'),
  'document.overlay': ic('M2 2h8v8H2z', <path d="M6 6h8v8H6z" strokeDasharray="1.5 1.2" />),
  'document.slipSheet': ic('M3.5 3.5h9v11h-9zM5.5 1.5h9v11'),
  'document.revisions': ic('M3 1.5h10v13H3zM5.5 5h5M5.5 8h5M5.5 11h3'),
  'document.security': ic('M8 1.5 13.5 3.5V8c0 3.5-2.5 5.5-5.5 6.5C5 13.5 2.5 11.5 2.5 8V3.5z'),
  'tools.sign': ic('M2 13c2-4 3-7 4-7s0 6 1.5 6 2-3 3-3 1 2 3 2M2 15h12'),
  'tools.digitalIds': ic('M1.5 3.5h13v9h-13zM4 6.5h3M4 9.5h5', <circle cx="11.5" cy="7.5" r="1.5" />),
  'tools.applyRedactions': ic('M2 4h12v3H2zM2 9h8v3H2z', <path d="M12 9.5l2 2M14 9.5l-2 2" />),
  'tools.bulkRedact': ic('M4.5 1.5h9v10M2.5 3.5h9v11h-9zM4 5h6v2H4zM4 10h6v2H4z'),
  'document.pdfa': ic('M3 1.5h10v13H3zM5.5 11 8 4.5l2.5 6.5M6.3 9h3.4'),
  'tools.formField': ic('M1.5 5h13v6h-13zM4 7v2'),
  'tools.autoFields': ic('M1.5 2.5h13v4h-13zM1.5 9.5h13v4h-13zM4 4.5h1M4 11.5h1'),
  'tools.forms': ic('M3 1.5h10v13H3zM5 5h6M5 8h6M5 11h3'),
  'document.scaleRegions': MENU_ICONS.scale,
  'document.scaleReview': MENU_ICONS.scale,
  'draw.arc': ic('M2 13.5C3 6 9 3 14 3.5', <><circle cx="2" cy="13.5" r="1.3" /><circle cx="6" cy="6.3" r="1.3" /><circle cx="14" cy="3.5" r="1.3" /></>),
  'tool.cutout': ic('M2 2.5h12v11H2z', <path d="M6 6h4v4H6z" strokeDasharray="1.6 1.2" />),
  'takeoff.manual': ic('M2 3.5h12v9H2z', <path d="M4.5 8h7M8 4.8v6.4" />),
  'takeoff.syncExcel': ic('M2 3.5h12v9H2zM2 7h12M6.5 3.5v9M12 1.5l1.5 1.5L12 4.5'),
  'takeoff.quantityLink': ic('M2 3.5h8v9H2zM2 7h8M5.5 3.5v9M11 8h3M12.5 6.5v3'),
  'takeoff.updateQuantityLinks': ic('M2 3.5h8v9H2zM2 7h8M5.5 3.5v9M14 6a2.5 2.5 0 1 0-1 3.5M14 4v2h-2'),
  'takeoff.reports': ic('M3 1.5h8l2.5 2.5v10.5H3zM5.5 7h5M5.5 9.5h5M5.5 12h3'),
  'takeoff.items': ic('M3 2.5h10v11H3zM5.5 5h5M5.5 8h5M5.5 11h3'),
  'takeoff.productLists': ic('M2 3h12v10H2zM2 6h12M2 9.5h12M6 3v10'),
  'takeoff.templates': ic('M2.5 2.5h7v4h-7zM2.5 9.5h7v4h-7zM12 4.5v7M10.5 10l1.5 1.5 1.5-1.5'),
  'takeoff.saveTemplate': ic('M3 2.5h8l2 2v9H3zM5.5 2.5v3.5h4.5V2.5M5.5 13.5v-4h5v4'),
  // Hip: two roof planes meeting along a ridge-to-corner line; Valley: the inside corner.
  'takeoff.hip': ic('M1.5 13.5L8 4l6.5 9.5M8 4v9.5', <path d="M1.5 13.5h13" strokeDasharray="1.4 1.2" />),
  'takeoff.valley': ic('M1.5 4L8 13.5 14.5 4M8 13.5V4', <path d="M1.5 4h13" strokeDasharray="1.4 1.2" />),
  'tools.assemblies': ic('M2 2h5v5H2zM9 2h5v5H9zM2 9h5v5H2zM9 9h5v5H9z'),
  'tools.library': ic('M2 3h3v10H2zM6 3h3v10H6zM10.2 3.6l2.8-.8 2.2 9.6-2.8.8z'),
  'tools.quantities': MENU_ICONS.summary,
  'tools.sketchToScale': ic('M2 14 14 2M2 14h4M2 14v-4M10 2h4v4'),
  'tools.columns': ic('M1.5 2.5h13v11h-13zM6 2.5v11M10.5 2.5v11'),
  // View.
  'view.fitPage': ic('M3.5 1.5h9v13h-9zM1.5 4V1.5H4M12 1.5h2.5V4M14.5 12v2.5H12M4 14.5H1.5V12'),
  'view.fitWidth': ic('M3.5 2.5h9v11h-9zM1 8h3M15 8h-3M2.5 6.5 1 8l1.5 1.5M13.5 6.5 15 8l-1.5 1.5'),
  'view.actualSize': ic('M2.5 2.5h11v11h-11zM6 6v4.5M10 6v4.5M8 7v.1M8 9.5v.1'),
  'view.zoomIn': ic('M10 10l4 4M4.5 6.5h4M6.5 4.5v4', <circle cx="6.5" cy="6.5" r="4.5" />),
  'view.zoomOut': ic('M10 10l4 4M4.5 6.5h4', <circle cx="6.5" cy="6.5" r="4.5" />),
  'view.magnifier': ic('M10.5 10.5l3.5 3.5', <><circle cx="6.5" cy="6.5" r="5" /><circle cx="6.5" cy="6.5" r="2.2" /></>),
  'view.singlePage': ic('M4 1.5h8v13H4z'),
  'view.continuous': ic('M4 1h8v6H4zM4 9h8v6H4z'),
  'view.sideBySide': ic('M1.5 2.5h6v11h-6zM8.5 2.5h6v11h-6z'),
  'view.continuousSideBySide': ic('M1.5 1h6v6h-6zM8.5 1h6v6h-6zM1.5 9h6v6h-6zM8.5 9h6v6h-6z'),
  'view.coverPage': ic('M5 2.5h6v11H5z', <path d="M5 2.5h6v11H5z" fill="currentColor" fillOpacity="0.3" />),
  'view.rotateClockwise': ic('M13 8a5 5 0 1 1-1.5-3.6M13 2v3h-3'),
  'view.rotateCounterclockwise': ic('M3 8a5 5 0 1 0 1.5-3.6M3 2v3h3'),
  'view.split': ic('M1.5 2.5h13v11h-13zM8 2.5v11'),
  'view.splitHorizontal': ic('M1.5 2.5h13v11h-13zM1.5 8h13'),
  'view.syncDocument': ic('M3 6a5 5 0 0 1 9-1.5M13 10a5 5 0 0 1-9 1.5M12 1.5v3h-3M4 14.5v-3h3'),
  'view.syncPage': ic('M5 3h6v10H5zM2 8h1.5M12.5 8H14'),
  'view.unsplit': ic('M1.5 2.5h13v11h-13z'),
  'view.modelOnDrawings': ic('M1.5 4.5h9v9h-9z', <path d="M8 2.5 11.5 1l3 1.5v4L11.5 8 8 6.5z" />),
  'view.syncModel': ic('M1.5 2.5h5v11h-5zM9.5 2.5h5v11h-5z', <path d="M5 8h6M9.5 6.5 11 8 9.5 9.5M6.5 6.5 5 8l1.5 1.5" />),
  'view.stitched': ic('M1.5 3.5h6v9h-6zM8.5 3.5h6v9h-6zM7 6h2M7 8h2M7 10h2'),
  'view.rulers': ic('M1.5 1.5h13v3h-10v10h-3zM6 1.5v1.5M9 1.5v1.5M12 1.5v1.5M1.5 7.5H3M1.5 10.5H3'),
  'view.grid': ic('M1.5 1.5h13v13h-13zM6 1.5v13M10.5 1.5v13M1.5 6h13M1.5 10.5h13'),
  'view.snapGrid': ic('M1.5 5.5h13M1.5 10.5h13M5.5 1.5v13M10.5 1.5v13', <circle cx="10.5" cy="5.5" r="1.6" fill="currentColor" />),
  'view.snapContent': ic('M2 13 7 3l5 10', <circle cx="7" cy="3" r="1.8" />),
  'view.snapMarkup': ic('M2 12h12', <rect x="6" y="10" width="4" height="4" />),
  'view.polarTracking': ic('M2 14h12M2 14 12 4', <path d="M8 14a6 6 0 0 0-1.7-4.2" />),
  'view.objectSnapTracking': ic('M2 13h12M10 3v10', <><path d="M2 13h12M10 3v10" strokeDasharray="1.5 1.2" /><circle cx="10" cy="3" r="1.5" /></>),
  'view.crosshair': ic('M8 1v14M1 8h14'),
  'view.showLinks': ic('M6.5 9.5l3-3M7 4.5l1.5-1.5a2.5 2.5 0 0 1 3.5 3.5L10.5 8M9 11.5 7.5 13a2.5 2.5 0 0 1-3.5-3.5L5.5 8'),
  'view.darkPages': ic('M12.5 10A5.5 5.5 0 0 1 6 3.5a5.5 5.5 0 1 0 6.5 6.5z'),
  'view.dimmer': ic('M8 4.5a3.5 3.5 0 1 0 0 7z', <circle cx="8" cy="8" r="3.5" />),
  'view.thinLines': ic('M2 4h12M2 8h12M2 12h12'),
  'view.keepView': ic('M3 3h10v10H3zM6 6h4v4H6z'),
  'view.fullScreen': ic('M1.5 5.5v-4h4M10.5 1.5h4v4M14.5 10.5v4h-4M5.5 14.5h-4v-4'),
  'window.leftPanel': ic('M1.5 2.5h13v11h-13zM5.5 2.5v11'),
  'window.rightPanel': ic('M1.5 2.5h13v11h-13zM10.5 2.5v11'),
  'window.bottomPanel': ic('M1.5 2.5h13v11h-13zM1.5 9.5h13'),
  'window.panels': ic('M1.5 2.5h13v11h-13zM5.5 2.5v7M1.5 9.5h13'),
  // Help: each link drawn for what it opens.
  'help.docs': ic('M8 14.5a6.5 6.5 0 1 0 0-13 6.5 6.5 0 0 0 0 13z', <path d="M6 6.2a2 2 0 1 1 3 1.7c-.7.4-1 .8-1 1.6M8 11.6v.4" />),
  'help.commands': ic('M6.5 11a4.5 4.5 0 1 0 0-9 4.5 4.5 0 0 0 0 9zM10 10l4.5 4.5'),
  'help.whatsNew': ic('M8 1.5l1.8 4 4.2.4-3.2 2.8 1 4.3L8 11l-3.8 2 1-4.3L2 6l4.2-.4z'),
  'help.support': ic('M5 5.5a3 3 0 0 1 6 0v1H5zM3 8.5h10M8 8.5v5M4.5 10.5 2 12M11.5 10.5 14 12'),
  'help.suggest': ic('M8 1.5a4.5 4.5 0 0 0-2.5 8.2V11h5V9.7A4.5 4.5 0 0 0 8 1.5zM6 13.5h4'),
  'help.community': ic('M1.5 3.5h9v6h-4l-3 2.5V9.5h-2zM11 6.5h3.5v6H13v1.5l-2.5-1.5H7.5V10'),
  'help.logs': ic('M3 1.5h7l3 3v10H3zM6 8h4M6 11h4'),
  'help.home': ic('M2 8 8 2.5 14 8M3.5 7v7h3.5v-4h2v4h3.5V7'),
  'help.downloads': ic('M8 2v8M4.5 7 8 10.5 11.5 7M2.5 13.5h11'),
  'help.updates': ic('M13 8a5 5 0 1 1-1.5-3.5M13 2v3h-3'),
  'help.install': ic('M2.5 3.5h11v7h-11zM6 13.5h4M8 10.5v3'),
  'help.sponsor': ic('M8 13.5S2 10 2 6a3 3 0 0 1 6-.8A3 3 0 0 1 14 6c0 4-6 7.5-6 7.5z'),
  // Diagram: each flowchart shape drawn as itself.
  'diagram.process': ic('M1.5 4h13v8h-13z'),
  'diagram.decision': ic('M8 1.5 14.5 8 8 14.5 1.5 8z'),
  'diagram.terminator': ic('M5 4.5h6a3.5 3.5 0 0 1 0 7H5a3.5 3.5 0 0 1 0-7z'),
  'diagram.data': ic('M4.5 4h10l-3 8h-10z'),
  'diagram.document': ic('M2 2.5h12v9.5c-3-2-5.5 2.5-12 .5z'),
  'diagram.predefined': ic('M1.5 4h13v8h-13zM3.5 4v8M12.5 4v8'),
  'diagram.preparation': ic('M4.5 4h7l3 4-3 4h-7l-3-4z'),
  'diagram.manualInput': ic('M1.5 6.5l13-3v9h-13z'),
  'diagram.database': ic('M2.5 4v8c0 2 11 2 11 0V4', <ellipse cx="8" cy="4" rx="5.5" ry="1.8" />),
  'diagram.circle': ic('', <circle cx="8" cy="8" r="5" />),
  'tool.connector': ic('M5 5.5h3v5h3', <><rect x="1" y="3.5" width="4" height="4" rx="0.6" /><rect x="11" y="8.5" width="4" height="4" rx="0.6" /></>),
  'diagram.connect': ic('M4 6v4M12 6v4', <><rect x="1.5" y="1.5" width="5" height="4.5" rx="0.6" /><rect x="9.5" y="10" width="5" height="4.5" rx="0.6" /><path d="M4 10h8" /></>),
  'diagram.elbow': ic('M2.5 3v5.5h11V13M11.5 11l2 2 2-2'),
  'diagram.straight': ic('M2.5 3 13 13M9.5 13H13V9.5'),
  'diagram.addBelow': ic('M4 1.5h8v4.5H4zM8 6v4M6.3 8.5 8 10.2l1.7-1.7', <rect x="4" y="11" width="8" height="3.5" rx="0.6" strokeDasharray="1.5 1.2" />),
  'diagram.addRight': ic('M1.5 5h4.5v6H1.5zM6 8h4M8.5 6.3 10.2 8l-1.7 1.7', <rect x="11" y="5" width="3.5" height="6" rx="0.6" strokeDasharray="1.5 1.2" />),
  'diagram.addAbove': ic('M4 10h8v4.5H4zM8 10V6M6.3 7.5 8 5.8l1.7 1.7', <rect x="4" y="1.5" width="8" height="3.5" rx="0.6" strokeDasharray="1.5 1.2" />),
  'diagram.addLeft': ic('M10 5h4.5v6H10zM10 8H6M7.5 6.3 5.8 8l1.7 1.7', <rect x="1.5" y="5" width="3.5" height="6" rx="0.6" strokeDasharray="1.5 1.2" />),
};

const ICONS = RIBBON_ICONS;

// Bulk jobs share their single-document command's icon.
Object.assign(ICONS, {
  'document.bulkInsertPages': MENU_ICONS.pageInsert,
  'file.combine': ic('M2 2h5v6H2zM9 2h5v6H9zM4.5 8v2.5h7V8M8 10.5V14M6 12l2 2 2-2'),
  'batch.link': ICONS['view.showLinks'],
  // Three steps in a row, one after another.
  'batch.sequences': ic('M1.5 5.5h3.5v5H1.5zM6.25 5.5h3.5v5h-3.5zM11 5.5h3.5v5H11z'),
  // A page with a down arrow: each file saved as a copy.
  'batch.download': ic('M3 1.5h7l3 3v10H3zM8 5.5v6M5.5 9L8 11.5 10.5 9'),
  // A script page: lines of code with a run arrow.
  'batch.script': ic('M3 1.5h7l3 3v10H3zM5 6h4M5 8.5h3', <path d="M8 10.5l3 1.75L8 14z" />),
  'batch.flatten': ICONS['document.flatten'],
  'batch.unflatten': ICONS['document.unflatten'],
  'batch.ocr': ICONS['document.ocr'],
  'batch.reduce': ICONS['document.reduceSize'],
  'batch.repair': ICONS['document.repair'],
  'batch.colour': ICONS['document.colour'],
  'batch.headerFooter': ICONS['document.headerFooter'],
  'batch.removeHeaderFooter': ic('M3 1.5h10v13H3zM5 4h6', <path d="M9 10l3 3M12 10l-3 3" />),
  'batch.stamp': MENU_ICONS.stamp,
  'batch.crop': ICONS['document.cropPages'],
  'batch.pageSetup': ICONS['document.pageSetup'],
  'batch.split': ICONS['document.splitDocument'],
  'batch.pageLabels': ICONS['document.labelRegions'],
  'batch.sign': ICONS['tools.sign'],
  'batch.summary': MENU_ICONS.summary,
  'batch.print': MENU_ICONS.print,
});

/** Each tool's toolbar icon. */
const TOOL_ICON = new Map<Tool, ReactNode>([...MARKUP_TOOLS, ...MEASURE_TOOLS].map((t) => [t.tool, t.icon]));

type TabId = 'home' | 'markup' | 'measure' | 'takeoff' | 'diagram' | 'modify' | 'document' | 'bulk' | 'view' | 'help' | 'format' | 'markupModify' | '3d';

/**
 * The contextual tabs, as Excel's Table Design: Markup Format appears while a styled tool or
 * selection has style controls to show; Markup Modify appears alongside it while markups are
 * selected and have applicable Modify commands.
 */
const FORMAT_TAB: { id: TabId; label: string } = { id: 'format', get label() { return msg('Markup Format'); } };
const MARKUP_MODIFY_TAB: { id: TabId; label: string } = { id: 'markupModify', get label() { return msg('Markup Modify'); } };

/** The 3D view's tab (issue #191): there while a 3D model is the tab in front, and brought forward when one comes to the front. */
const MODEL_TAB: { id: TabId; label: string } = { id: '3d', get label() { return msg('3D'); } };

const TABS: { id: TabId; label: string }[] = [
  { id: 'home', get label() { return msg('Home'); } },
  { id: 'markup', get label() { return msg('Markup'); } },
  { id: 'measure', get label() { return msg('Measure'); } },
  { id: 'takeoff', get label() { return msg('Takeoff'); } },
  { id: 'diagram', get label() { return msg('Diagram'); } },
  { id: 'modify', get label() { return msg('Modify'); } },
  { id: 'document', get label() { return msg('Document'); } },
  { id: 'bulk', get label() { return msg('Bulk'); } },
  { id: 'view', get label() { return msg('View'); } },
  { id: 'help', get label() { return msg('Help'); } },
];

const TAB_KEY = 'rc.ribbonTab';
/** The tab strip's spacing, roomiest first (data-fit on .rb-tabs, styles.css). */
const TAB_FIT_LEVELS = ['roomy', 'compact', 'tight'] as const;

function savedTab(): TabId {
  try {
    const t = localStorage.getItem(TAB_KEY);
    if (t && TABS.some((x) => x.id === t)) return t as TabId;
  } catch {
    /* storage off limits: start on Home */
  }
  return 'home';
}

interface FormatModifyItem {
  id: string;
  label?: string;
  size?: Size;
}

interface FormatModifyGroup {
  /** The English name: the key Customize Ribbon stores. */
  id: string;
  /** The name shown, in the interface language. */
  readonly label: string;
  items: readonly FormatModifyItem[];
  /** Use the compact 3-row icon grid when more than 3 commands are available. */
  iconGrid?: boolean;
}

/** Modify tab tools that operate on selected markups, shown (collapsible) on the Markup Format tab. */
const FORMAT_MODIFY_GROUPS: readonly FormatModifyGroup[] = [
  {
    id: 'Transform',
    get label() { return msg('Transform'); },
    items: [
      { id: 'edit.move', size: 'large' },
      { id: 'edit.copyBase', get label() { return msg('Copy'); } },
      { id: 'edit.rotate' },
      { id: 'edit.scale' },
      { id: 'edit.mirror' },
      { id: 'edit.stretch' },
      { id: 'edit.alignPoints' },
      { id: 'edit.scaleToLength' },
      { id: 'edit.flipHorizontal' },
      { id: 'edit.flipVertical' },
      { id: 'edit.cropImage' },
      { id: 'edit.resetCrop' },
    ],
  },
  {
    id: 'Picture',
    get label() { return msg('Picture'); },
    items: [
      { id: 'edit.adjustImage', get label() { return msg('Adjust Image'); }, size: 'large' },
      { id: 'edit.pictureColours', get label() { return msg('Colours'); } },
    ],
  },
  {
    id: 'Edit Geometry',
    get label() { return msg('Edit Geometry'); },
    items: [
      { id: 'edit.offset', size: 'large' },
      { id: 'tool.cutout' },
      { id: 'edit.trim' },
      { id: 'edit.extend' },
      { id: 'edit.break' },
      { id: 'edit.lengthen' },
      { id: 'edit.fillet' },
      { id: 'edit.chamfer' },
    ],
  },
  {
    id: 'Convert',
    get label() { return msg('Convert'); },
    items: [
      { id: 'edit.join' },
      { id: 'edit.explode' },
      { id: 'edit.reverse' },
      { id: 'edit.toCloud' },
      { id: 'edit.autoSize', get label() { return msg('Auto-size Text'); } },
    ],
  },
  {
    id: 'Pattern',
    get label() { return msg('Pattern'); },
    items: [
      { id: 'edit.arrayPolar' },
      { id: 'edit.arrayPath' },
      { id: 'edit.divide' },
      { id: 'edit.multiply' },
    ],
  },
  {
    id: 'Arrange',
    get label() { return msg('Arrange'); },
    items: [
      { id: 'edit.bringToFront' },
      { id: 'edit.bringForward' },
      { id: 'edit.sendBackward' },
      { id: 'edit.sendToBack' },
    ],
  },
  {
    id: 'Align',
    get label() { return msg('Align'); },
    iconGrid: true,
    items: [
      { id: 'edit.alignLeft' },
      { id: 'edit.alignCenter' },
      { id: 'edit.alignRight' },
      { id: 'edit.alignTop' },
      { id: 'edit.alignMiddle' },
      { id: 'edit.alignBottom' },
      { id: 'edit.distributeHorizontal' },
      { id: 'edit.distributeVertical' },
      { id: 'edit.centerInDocument' },
      { id: 'edit.sameWidth' },
      { id: 'edit.sameHeight' },
      { id: 'edit.sameSize' },
    ],
  },
  {
    id: 'Group',
    get label() { return msg('Group'); },
    items: [
      { id: 'edit.group' },
      { id: 'edit.ungroup' },
      { id: 'edit.lock' },
    ],
  },
  {
    id: 'Remove',
    get label() { return msg('Remove'); },
    items: [
      { id: 'edit.delete', size: 'large' },
      { id: 'edit.hide' },
      { id: 'edit.editAction' },
    ],
  },
];

/** Commands that still make sense when every selected markup is locked. */
const LOCKED_MODIFY_COMMANDS = new Set(['edit.lock', 'edit.copyBase', 'edit.hide', 'edit.editAction']);

/** Fallback icon for a collapsed ribbon group that does not specify one. */
const DEFAULT_GROUP_ICON = ic('M2 2h5v5H2zM9 2h5v5H9zM2 9h5v5H2zM9 9h5v5H9z');

/** Representative icon for each ribbon group when collapsed into a dropdown button. */
const GROUP_ICONS: Record<string, ReactNode> = {
  Navigate: ICONS['model3d.orbit'],
  Views: ICONS['model3d.view.iso'],
  Section: ICONS['model3d.sectionBox'],
  Select: ICONS['edit.selectAll'],
  Show: ICONS['model3d.ghost'],
  Measure: ICONS['model3d.measureLength'],
  Clipboard: ICONS['edit.paste'],
  History: ICONS['edit.undo'],
  'Quick Tools': TOOL_ICON.get('pen'),
  Edit: ICONS['edit.delete'],
  Markup: ICONS['edit.editText'],
  'Units & Scale': ICONS['document.scaleRegions'],
  Cutout: ICONS['tool.cutout'],
  Properties: MENU_ICONS.properties,
  'Smart Fill': TOOL_ICON.get('dynamicFill'),
  'Pick Line': TOOL_ICON.get('pickLine'),
  Geometry: ICONS['edit.scale'],
  Line: TOOL_ICON.get('line'),
  Fill: TOOL_ICON.get('rect'),
  Snapshot: TOOL_ICON.get('snapshot'),
  Hatch: ICONS['view.grid'],
  Arrows: TOOL_ICON.get('arrow'),
  Cloud: TOOL_ICON.get('cloud'),
  Count: TOOL_ICON.get('count'),
  Polylength: TOOL_ICON.get('polylength'),
  Text: TOOL_ICON.get('text'),
  Scale: TOOL_ICON.get('calibrate'),
  Setup: TOOL_ICON.get('calibrate'),
  Assembly: ICONS['tools.assemblies'],
  Manual: ICONS['takeoff.manual'],
  Slope: ICONS['takeoff.hip'],
  Estimating: ICONS['tools.quantities'],
  'Auto Count': TOOL_ICON.get('visualSearch'),
  Output: ICONS['takeoff.syncExcel'],
  Shapes: ICONS['diagram.process'],
  Connect: ICONS['tool.connector'],
  'Add Step': ICONS['diagram.addBelow'],
  Page: ICONS['document.insertBlank'],
  Transform: ICONS['edit.move'],
  'Edit Geometry': ICONS['edit.offset'],
  Picture: ICONS['edit.adjustImage'],
  Convert: ICONS['edit.join'],
  Pattern: ICONS['edit.arrayPolar'],
  Arrange: ICONS['edit.bringToFront'],
  Align: ICONS['edit.alignLeft'],
  Group: ICONS['edit.group'],
  'PDF Content': ICONS['edit.editText'],
  Remove: ICONS['edit.delete'],
  Pages: ICONS['document.insertPages'],
  Labels: ICONS['document.numberPages'],
  Standards: ICONS['document.drawingStandards'],
  Process: ICONS['document.ocr'],
  Compare: ICONS['document.compare'],
  Protect: ICONS['document.security'],
  Forms: ICONS['tools.formField'],
  'Combine & Compare': ICONS['file.combine'],
  Sequences: ICONS['batch.sequences'],
  'Headers & Stamps': ICONS['batch.headerFooter'],
  Redact: ICONS['tools.bulkRedact'],
  Sign: ICONS['batch.sign'],
  Zoom: ICONS['view.fitPage'],
  'Page Layout': ICONS['view.singlePage'],
  Split: ICONS['view.split'],
  'Snap & Grid': ICONS['view.grid'],
  Display: ICONS['view.darkPages'],
  Panels: ICONS['window.panels'],
};

export interface RibbonProps {
  /** Every command by id: the ribbon's buttons run them and show their enabled and checked state. */
  commands: ReadonlyMap<string, Command>;
  /** What the simplified toolbar gets: tools, style controls and stamps. */
  toolbar: ToolBarProps;
  /** Only the tabs show; clicking one drops its commands down over the page until one is used. */
  collapsed: boolean;
  onCollapsedChange: (collapsed: boolean) => void;
  /** The display options menu (ribbon, tabs only, simplified). */
  displayMenu: ReactNode;
  /** Tabs left out for the document in front. */
  hiddenTabs?: readonly string[];
  /** A 3D model is in front: its storey plans and elevations, and how to open one (null: no model in front). */
  model3d?: { views: readonly ModelViewEntry[]; openView: string | null; run: (a: ModelAction) => void } | null;
  /** The profile's arrangement of the ribbon: groups hidden or reordered, commands added to a tab. */
  layout?: RibbonLayout;
  /** Changes the arrangement (taking a command off My Commands from its right-click menu). */
  onLayout?: (r: RibbonLayout) => void;
  /** Opens Customize Toolbars. */
  onCustomize?: () => void;
  /** Customize Toolbars while it is open: drawn with this ribbon's tabs and their groups. */
  customizeDialog?: ((tabs: RibbonTabGroups[]) => ReactNode) | null;
  /** The Quick Access Toolbar's commands, and changing them from a ribbon button's right-click menu. */
  quickAccess?: readonly string[];
  onQuickAccess?: (list: string[]) => void;
}

type Size = 'large' | 'small';

interface RibbonContext {
  commands: ReadonlyMap<string, Command>;
  toolbar: ToolBarProps;
  /** Called after a button runs: a dropped-down ribbon folds back to its tabs. */
  done: () => void;
}

const Ctx = createContext<RibbonContext>(null!);

function Cmd({ id, size = 'small', label, icon }: { id: string; size?: Size; label?: string; icon?: ReactNode }) {
  const { commands, done } = useContext(Ctx);
  const c = commands.get(id);
  const name = label ?? c?.label ?? id;
  const key = shortcutLabel(id);
  // Removed by the organisation's policy (desktop/policy.ts).
  if (c?.managed) return null;
  return (
    <button
      type="button"
      className={`btn tool rb-btn ${size}${c?.checked ? ' active' : ''}`}
      data-ribbon-command={id}
      disabled={!c?.enabled}
      aria-pressed={c?.checked === undefined ? undefined : c.checked}
      title={!c?.enabled && c?.hint ? c.hint : `${c?.label ?? name}${key ? ` (${key})` : ''}`}
      onClick={() => {
        c?.run();
        done();
      }}
    >
      <span className="rb-icon">{icon ?? ICONS[id] ?? '•'}</span>
      <span className="rb-label">{name.replace(/…$/, '')}</span>
    </button>
  );
}

/** One ribbon button that drops down a menu of related commands (Flip, Array, Arrange). */
function CmdMenu({ label, icon, ids, size = 'small', title }: { label: string; icon: ReactNode; ids: readonly string[]; size?: Size; title?: string }) {
  const { commands, done } = useContext(Ctx);
  const [menu, setMenu] = useState<ContextMenuState | null>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
  const skipClick = useRef(false);

  useEffect(() => {
    if (!menu) return;
    const down = (e: PointerEvent) => {
      if (!btnRef.current?.contains(e.target as Node)) return;
      skipClick.current = true;
      const clear = () => window.setTimeout(() => { skipClick.current = false; }, 0);
      window.addEventListener('pointerup', clear, { once: true, capture: true });
      window.addEventListener('pointercancel', clear, { once: true, capture: true });
    };
    window.addEventListener('pointerdown', down, true);
    return () => window.removeEventListener('pointerdown', down, true);
  }, [menu]);

  const visible = ids.map((id) => ({ id, cmd: commands.get(id) })).filter(({ cmd }) => !cmd?.managed);
  if (!visible.length) return null;

  const anyEnabled = visible.some(({ cmd }) => cmd?.enabled);
  const active = visible.find(({ cmd }) => cmd?.checked);
  const hint = !anyEnabled ? visible.find(({ cmd }) => cmd?.hint)?.cmd?.hint : undefined;

  const open = (el: HTMLElement) => {
    const r = el.getBoundingClientRect();
    const items: MenuEntry[] = visible.map(({ id, cmd }) => ({
      label: cmd?.label ?? id,
      icon: ICONS[id],
      shortcut: shortcutLabel(id),
      disabled: !cmd?.enabled,
      checked: cmd?.checked,
      onClick: () => {
        cmd?.run();
        done();
      },
    }));
    setMenu({ x: r.left, y: r.bottom, items });
  };

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        className={`btn tool rb-btn ${size}${active || menu ? ' active' : ''}`}
        disabled={!anyEnabled}
        aria-haspopup="menu"
        aria-expanded={!!menu}
        title={hint ?? title ?? label}
        onClick={(e) => {
          if (skipClick.current) {
            skipClick.current = false;
            return;
          }
          if (menu) {
            setMenu(null);
            return;
          }
          open(e.currentTarget);
        }}
      >
        <span className="rb-icon">{(active && ICONS[active.id]) ?? icon}</span>
        <span className="rb-label">{`${label}\u00A0▾`}</span>
      </button>
      {menu && <ContextMenu menu={menu} onClose={() => setMenu(null)} />}
    </>
  );
}

function ToolBtn({ tool, size = 'small' }: { tool: Tool; size?: Size }) {
  const { commands, toolbar, done } = useContext(Ctx);
  const { tools, state, author, enabled } = toolbar;
  const c = commands.get(`tool.${tool}`);
  const icon = TOOL_ICON.get(tool) ?? ICONS[`tool.${tool}`] ?? '•';
  if (c?.managed) return null;
  const content = (
    <>
      <span className="rb-icon">{icon}</span>
      <span className="rb-label">{toolLabel(tool)}</span>
    </>
  );
  if (tool === 'stamp')
    return (
      <span className={`rb-stamp ${size}`}>
        <StampMenu
          icon={content}
          disabled={!enabled}
          active={state.tool === 'stamp'}
          title={toolTitle(tool)}
          author={author}
          currentId={state.tool === 'stamp' ? (state.preset?.stamp?.id ?? null) : null}
          onPlace={(s) => {
            toolbar.onPlaceStamp(s);
            done();
          }}
          onNew={toolbar.onNewStamp}
          onManage={toolbar.onManageStamps}
        />
      </span>
    );
  return (
    <button
      type="button"
      className={`btn tool rb-btn ${size}${state.tool === tool && !state.preset ? ' active' : ''}`}
      data-toolbar-tool={tool}
      disabled={c ? !c.enabled : !enabled}
      title={toolTitle(tool)}
      onClick={() => {
        tools.setTool(tool);
        done();
      }}
    >
      {content}
    </button>
  );
}

/** The tab whose groups are being drawn: with a group's name it is the key Customize Toolbars stores. */
const TabCtx = createContext<TabId>('home');
/** The profile's ribbon arrangement, for the groups to know which are hidden. */
const LayoutCtx = createContext<RibbonLayout>(emptyRibbon());

/** Which groups on the active tab are currently collapsed into dropdown buttons, and which flyout is open. */
interface CollapseContextValue {
  collapsedGroups: ReadonlySet<string>;
  openGroupId: string | null;
  setOpenGroupId: (id: string | null) => void;
}
const CollapseCtx = createContext<CollapseContextValue>({
  collapsedGroups: new Set(),
  openGroupId: null,
  setOpenGroupId: () => {},
});

/** Selector for popovers that escape the ribbon/flyout via portal; clicks in them keep the flyout open. */
const POPOVER_SELECTOR = '.menu-drop, .stamp-menu, .hatch-pop, .color-pop, .combo-list, .ls-list, .font-picker-pop, .rb-asm-pop, .rb-group-flyout';

/** Floating panel showing a collapsed ribbon group's controls, clamped to the viewport. */
function GroupFlyout({
  anchorRef,
  label,
  wide,
  hideLabel,
  onClose,
  children,
}: {
  anchorRef: React.RefObject<HTMLButtonElement | null>;
  label: string;
  wide?: boolean;
  hideLabel?: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  const parentCtx = useContext(Ctx);
  const flyoutRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);

  useLayoutEffect(() => {
    const place = () => {
      const btn = anchorRef.current;
      const box = flyoutRef.current;
      if (!btn || !box) return;
      const r = btn.getBoundingClientRect();
      setPos(clampFlyoutPosition({ left: r.left, bottom: r.bottom }, box.offsetWidth, window.innerWidth));
    };
    place();
    window.addEventListener('resize', place);
    return () => window.removeEventListener('resize', place);
  }, [anchorRef]);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const t = e.target as Element;
      if (flyoutRef.current?.contains(t) || anchorRef.current?.contains(t) || t.closest?.(POPOVER_SELECTOR)) return;
      onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [anchorRef, onClose]);

  const nestedCtx: RibbonContext = {
    ...parentCtx,
    done: () => {
      onClose();
      parentCtx.done();
    },
  };

  return createPortal(
    <Ctx.Provider value={nestedCtx}>
      <div
        ref={flyoutRef}
        className="ribbon rb-group-flyout"
        role="dialog"
        aria-label={label}
        style={pos ? { left: pos.left, top: pos.top } : { left: -9999, top: -9999 }}
      >
        <div className={`rb-group${wide ? ' wide' : ''}${hideLabel ? ' no-label' : ''}`} role="group" aria-label={label}>
          <div className="rb-items">{children}</div>
          {!hideLabel && <div className="rb-group-label">{label}</div>}
        </div>
      </div>
    </Ctx.Provider>,
    document.body,
  );
}


/** `id` is the English name (the key Customize Ribbon stores); `label` is shown. */
function Group({ id, label, children, wide, hideLabel, icon, collapsible = true }: { id: string; label: string; children: ReactNode; wide?: boolean; hideLabel?: boolean; icon?: ReactNode; collapsible?: boolean }) {
  const tab = useContext(TabCtx);
  const { hidden } = useContext(LayoutCtx);
  const { collapsedGroups, openGroupId, setOpenGroupId } = useContext(CollapseCtx);
  const btnRef = useRef<HTMLButtonElement>(null);

  // `id` is the group's English name, so the stored choice survives a change of interface language.
  if (hidden.includes(groupKey(tab, id))) return null;

  const isCollapsed = collapsible && collapsedGroups.has(id);
  const isOpen = isCollapsed && openGroupId === id;

  if (isCollapsed) {
    const resolvedIcon = icon ?? GROUP_ICONS[id] ?? DEFAULT_GROUP_ICON;
    return (
      <div className="rb-group rb-group-collapsed" data-ribbon-group={id} data-ribbon-collapsed="true" role={isOpen ? undefined : 'group'} aria-label={isOpen ? undefined : label}>
        <div className="rb-items">
          <button
            ref={btnRef}
            type="button"
            className={`btn tool rb-btn large rb-group-toggle${isOpen ? ' active' : ''}`}
            aria-haspopup="true"
            aria-expanded={isOpen}
            aria-label={label}
            title={label}
            onClick={() => setOpenGroupId(isOpen ? null : id)}
          >
            <span className="rb-icon">{resolvedIcon}</span>
            <span className="rb-group-caret" aria-hidden="true">▾</span>
          </button>
        </div>
        <div className="rb-group-label">{label}</div>
        {isOpen && (
          <GroupFlyout anchorRef={btnRef} label={label} wide={wide} hideLabel={hideLabel} onClose={() => setOpenGroupId(null)}>
            {children}
          </GroupFlyout>
        )}
      </div>
    );
  }

  return (
    <div
      className={`rb-group${wide ? ' wide' : ''}${hideLabel ? ' no-label' : ''}`}
      data-ribbon-group={id}
      data-ribbon-collapsible={collapsible ? undefined : 'false'}
      role="group"
      aria-label={label}
    >
      <div className="rb-items">{children}</div>
      {!hideLabel && <div className="rb-group-label">{label}</div>}
    </div>
  );
}

type GroupName = { id: string; label: string };

/** The groups in a tab's content (what the Customize Ribbon dialog lists). */
function groupNames(node: ReactNode): GroupName[] {
  return Children.toArray(node).flatMap((child) => {
    if (!isValidElement<{ id?: string; label?: string; children?: ReactNode }>(child)) return [];
    if (child.type === Group) return child.props.id && child.props.label ? [{ id: child.props.id, label: child.props.label }] : [];
    return child.type === Fragment ? groupNames(child.props.children) : [];
  });
}

/**
 * A tab's content as the profile arranges it: its groups in the saved order, with My Commands (the
 * commands added to the tab) as one more group. Anything that is not a group keeps its place.
 */
function arrangeTab(node: ReactNode, saved: readonly string[] | undefined, mine: ReactNode): ReactNode[] {
  const flat = (n: ReactNode): ReactNode[] =>
    Children.toArray(n).flatMap((child) => (isValidElement<{ children?: ReactNode }>(child) && child.type === Fragment ? flat(child.props.children) : [child]));
  const items = [...flat(node), ...(mine ? [mine] : [])];
  const idOf = (child: ReactNode) => (isValidElement<{ id?: string }>(child) && child.type === Group ? child.props.id : undefined);
  return arrangeSlots(items.map((c) => idOf(c) ?? null), saved).map((i) => items[i]);
}

/** Diagram › Change Shape: turns the selected flowchart shapes into another shape. */
function ChangeShape() {
  const { toolbar } = useContext(Ctx);
  const selected = toolbar.markups.filter((m) => m.type === 'flowShape' && !m.locked && toolbar.state.selected.has(m.id));
  const kinds = new Set(selected.map((m) => m.flowShape ?? 'process'));
  const value = kinds.size === 1 ? [...kinds][0]! : '';
  return (
    <label className="rb-select" title={msg('Change the selected flowchart shapes into another shape')}>
      <span className="rb-label">{msg('Change to')}</span>
      <select value={value} disabled={!toolbar.enabled || !selected.length} aria-label={msg('Change Shape')} onChange={(e) => e.target.value && toolbar.tools.changeFlowShape(e.target.value as FlowShapeKind)}>
        {!value && <option value="">{selected.length ? msg('Mixed') : msg('Select a shape')}</option>}
        {FLOW_SHAPES.map((f) => (
          <option key={f.kind} value={f.kind}>
            {flowShapeName(f.kind)}
          </option>
        ))}
      </select>
    </label>
  );
}

/** Small buttons stacked three high, as in Word's ribbon. */
function Stack({ children }: { children: ReactNode }) {
  return <div className="rb-stack">{children}</div>;
}

const PICK_KINDS: { value: SlopePick['kind']; label: string; unit: string }[] = [
  { value: 'none', get label() { return msg('No slope'); }, unit: '' },
  { value: 'pitch', get label() { return msg('Pitch'); }, unit: ':12' },
  { value: 'degrees', get label() { return msg('Degrees'); }, unit: '°' },
  { value: 'percent', get label() { return msg('Grade %'); }, unit: '%' },
  { value: 'ratio', get label() { return msg('Rise:Run'); }, unit: '' },
];

/**
 * Takeoff › Slope: a slope that goes on the selected measurements and on the next ones the running
 * measure tool places (as the Markup Format tab's Subject, Label and Layer do), and the pitch Hip
 * and Valley arm Polylength with.
 */
/**
 * Takeoff › Templates: a drop-down of the document's takeoff templates and the library's; picking
 * one arms its tool. Manage Templates… (the `takeoff.templates` command) renames, deletes,
 * imports and exports them.
 */
function TemplatesMenu() {
  const { commands, toolbar, done } = useContext(Ctx);
  const [menu, setMenu] = useState<ContextMenuState | null>(null);
  const c = commands.get('takeoff.templates');
  const t = toolbar.takeoffTemplates;
  const armed = toolbar.state.preset?.takeoffTemplateId;
  if (c?.managed) return null;
  const open = (el: HTMLElement) => {
    if (!t) return;
    const r = el.getBoundingClientRect();
    const lib = loadEstimatingLibrary().templates.filter((x) => !t.document.some((d) => d.id === x.id));
    const entry = (x: TakeoffTemplate, library = false): MenuEntry => ({
      label: library ? msg('{name} (library)', { name: x.name }) : x.name,
      checked: armed === x.id,
      disabled: !toolbar.enabled,
      onClick: () => {
        t.onUse(x);
        done();
      },
    });
    const items: MenuEntry[] = [
      ...t.document.map((x) => entry(x)),
      ...(lib.length ? [SEP, ...lib.map((x) => entry(x, true))] : []),
      ...(!t.document.length && !lib.length ? [{ label: msg('No templates yet: right-click a measurement › Save as Template'), disabled: true }] : []),
      SEP,
      {
        label: msg('Manage Templates…'),
        onClick: () => {
          c?.run();
          done();
        },
      },
    ];
    setMenu({ x: r.left, y: r.bottom, items });
  };
  return (
    <>
      <button
        type="button"
        className={`btn tool rb-btn small${armed ? ' active' : ''}`}
        data-ribbon-command="takeoff.templates"
        disabled={!c?.enabled}
        aria-haspopup="menu"
        title={msg('Takeoff templates: pick one to arm its tool with its settings and assembly')}
        onClick={(e) => open(e.currentTarget)}
      >
        <span className="rb-icon">{ICONS['takeoff.templates']}</span>
        <span className="rb-label">{msg('Templates ▾')}</span>
      </button>
      {menu && <ContextMenu menu={menu} onClose={() => setMenu(null)} />}
    </>
  );
}

/** The Views drop-down's entries: the sides and the isometric view by their full names, the corners by the corner. */
const modelDirectionNames = lazy((): Record<ViewDirection, string> => ({
  top: msg('Top View'),
  bottom: msg('Bottom View'),
  front: msg('Front View'),
  back: msg('Back View'),
  left: msg('Left View'),
  right: msg('Right View'),
  iso: msg('Isometric View'),
  'top-ne': msg('Top North-East'),
  'top-nw': msg('Top North-West'),
  'top-se': msg('Top South-East'),
  'top-sw': msg('Top South-West'),
  'bottom-ne': msg('Bottom North-East'),
  'bottom-nw': msg('Bottom North-West'),
  'bottom-se': msg('Bottom South-East'),
  'bottom-sw': msg('Bottom South-West'),
}));

/**
 * 3D › Views: one drop-down with every direction to look from (the six sides, isometric and the
 * view cube's eight corners), so the group stays narrow. Each entry runs its `model3d.view.*` command.
 */
function ModelDirectionsMenu() {
  const { commands, done } = useContext(Ctx);
  const [menu, setMenu] = useState<ContextMenuState | null>(null);
  const iso = commands.get('model3d.view.iso');
  const entry = (direction: ViewDirection, label: string): MenuEntry => {
    const c = commands.get(`model3d.view.${direction}`);
    return {
      label,
      disabled: !c?.enabled,
      onClick: () => {
        c?.run();
        done();
      },
    };
  };
  const sides = MODEL_DIRECTIONS.slice(0, 6);
  const corners = MODEL_DIRECTIONS.slice(7);
  const open = (el: HTMLElement) => {
    const r = el.getBoundingClientRect();
    const names = modelDirectionNames();
    setMenu({
      x: r.left,
      y: r.bottom,
      items: [
        ...sides.map(([d]) => entry(d, names[d])),
        SEP,
        entry('iso', names.iso),
        { label: msg('Isometric Corners'), items: corners.map(([d]) => entry(d, names[d])) },
      ],
    });
  };
  return (
    <>
      <button
        type="button"
        className="btn tool rb-btn large"
        data-ribbon-menu="model3d.views"
        disabled={!iso?.enabled}
        aria-haspopup="menu"
        title={!iso?.enabled && iso?.hint ? iso.hint : msg('Look from a side, from above or below, or from a corner')}
        onClick={(e) => open(e.currentTarget)}
      >
        <span className="rb-icon">{ICONS['model3d.view.iso']}</span>
        <span className="rb-label">{msg('Views ▾')}</span>
      </button>
      {menu && <ContextMenu menu={menu} onClose={() => setMenu(null)} />}
    </>
  );
}

/** Takeoff › Assembly: the assembly picker and its Variables drop-down (see RibbonAssembly). */
function TakeoffAssembly() {
  const { toolbar } = useContext(Ctx);
  return <RibbonAssembly info={toolbar.takeoffAssembly} selection={toolbar.selection} enabled={toolbar.enabled} />;
}

function SlopePicker() {
  const { toolbar } = useContext(Ctx);
  const { tools, state, selection, enabled } = toolbar;
  const p = useSlopePick();
  const apply = (next: SlopePick) => {
    setSlopePick(next);
    if (!enabled) return;
    const spec = pickedSpec(next);
    if (selection?.markups.length) {
      const { store } = selection;
      const targets = selection.markups.map((m) => store.get(m.id) ?? m).filter((m) => !m.locked && store.mayEdit(m));
      const patches = targets.map((m) => [m.id, pickedSlopePatch(m, spec)] as const).filter(([, patch]) => Object.keys(patch).length);
      if (patches.length) {
        store.checkpoint();
        store.batch(() => {
          for (const [id, patch] of patches) store.update(id, patch);
        });
      }
    }
    // The running measure tool: a Hip or Valley stays one, with the new pitch. A typed (manual) quantity never takes a slope.
    if (isMeasureKind(state.tool) && state.tool !== 'manual') {
      const armed = state.toolFields?.slope ?? state.preset?.slope;
      tools.setToolFields({ slope: spec && (armed?.kind === 'hip' || armed?.kind === 'valley') ? { ...armed, a: spec } : spec });
    }
  };
  const num = (key: 'value' | 'rise' | 'run', label: string, width = 46) => (
    <input
      key={`${key}:${p[key]}`}
      type="number"
      step="any"
      min={0}
      aria-label={label}
      title={label}
      defaultValue={p[key]}
      disabled={!enabled}
      style={{ width }}
      onBlur={(e) => {
        const v = Number(e.currentTarget.value);
        if (Number.isFinite(v) && v >= 0 && v !== p[key]) apply({ ...p, [key]: v });
      }}
      onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
    />
  );
  const unit = PICK_KINDS.find((k) => k.value === p.kind)?.unit;
  return (
    <div className="rb-stack rb-slope">
      <select aria-label={msg('Takeoff slope kind')} title={msg('Slope for the selected measurements and the next ones drawn')} value={p.kind} disabled={!enabled} onChange={(e) => apply({ ...p, kind: e.target.value as SlopePick['kind'] })}>
        {PICK_KINDS.map((k) => (
          <option key={k.value} value={k.value}>
            {k.label}
          </option>
        ))}
      </select>
      {p.kind !== 'none' && (
        <span className="field">
          {p.kind === 'ratio' ? (
            <>
              {num('rise', 'Rise', 38)}:{num('run', 'Run', 38)}
            </>
          ) : (
            num('value', 'Takeoff slope')
          )}
          {unit && <span className="unit">{unit}</span>}
        </span>
      )}
    </div>
  );
}



/**
 * Markup Format › Units & Scale: the measuring units (the Preferences › Units settings, so there is one
 * source of truth: the area or volume unit while measuring areas or volumes, else the length unit) and the current page's
 * scale, close at hand while measuring. Changing the units rewords the page's scale, and with it every
 * measurement on the page.
 */
function UnitsScale({ scale, disabled, onPreset, onCustom, onUnitsChanged, onPrecision, quantity = 'length' }: UnitsScaleProps) {
  const prefs = useSettings();
  const change = (patch: Partial<Settings>) => {
    settings.set(patch);
    onUnitsChanged();
  };
  const prec = precisionValue(scale, `d${UNIT_PRECISION[prefs.lengthUnit]}`);
  const fracOk = scale ? scale.unit === 'ft' || scale.unit === 'in' : prefs.lengthUnit === 'ft' || prefs.lengthUnit === 'in';
  return (
    <div className="rb-props">
      <div className="prop-cluster">
        <div className="prop-cluster-items">
          <div className="prop-line">
            <label className="field">
              {msg('Units')}
              <select aria-label={msg('Units')} value={prefs.unitSystem} disabled={disabled} onChange={(e) => change(switchUnitSystem(prefs, e.target.value as UnitSystem))}>
                <option value="metric">{msg('Metric')}</option>
                <option value="imperial">{msg('Imperial')}</option>
              </select>
            </label>
          </div>
          <div className="prop-line">
            {quantity === 'area' ? (
              // Areas: the area unit (Preferences › Units › Area), which every area is shown in.
              <label className="field">
                {msg('Area')}
                <select aria-label={msg('Area unit')} value={prefs.areaUnit} disabled={disabled} onChange={(e) => change({ areaUnit: e.target.value as LengthUnit })}>
                  {DEFAULT_UNIT_CHOICES[prefs.unitSystem].area.map((u) => (
                    <option key={u} value={u}>
                      {AREA_LABELS[u]}
                    </option>
                  ))}
                </select>
              </label>
            ) : quantity === 'volume' ? (
              // Volumes: the volume unit (Preferences › Units › Volume), which every volume is shown in.
              <label className="field">
                {msg('Volume')}
                <select aria-label={msg('Volume unit')} value={prefs.volumeUnit} disabled={disabled} onChange={(e) => change({ volumeUnit: e.target.value as LengthUnit })}>
                  {DEFAULT_UNIT_CHOICES[prefs.unitSystem].volume.map((u) => (
                    <option key={u} value={u}>
                      {VOLUME_LABELS[u]}
                    </option>
                  ))}
                </select>
              </label>
            ) : (
              <label className="field">
                {msg('Length')}
                <select aria-label={msg('Length unit')} value={prefs.lengthUnit} disabled={disabled} onChange={(e) => change({ lengthUnit: e.target.value as LengthUnit })}>
                  {DEFAULT_UNIT_CHOICES[prefs.unitSystem].length.map((u) => (
                    <option key={u} value={u}>
                      {lengthUnitName(u)}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>
        </div>
      </div>
      <div className="prop-cluster">
        <div className="prop-cluster-items">
          <div className="prop-line">
            <ScaleControl scale={scale} disabled={disabled} onPreset={onPreset} onCustom={onCustom} />
          </div>
          <div className="prop-line">
            <label className="field">
              {msg('Precision')}
              <select
                aria-label={msg('Precision')}
                value={prec}
                disabled={disabled || !scale}
                onChange={(e) => {
                  const value = e.target.value;
                  onPrecision(value[0] === 'f', Number(value.slice(1)));
                }}
              >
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
            </label>
          </div>
        </div>
      </div>
    </div>
  );
}

/**
 * The top toolbar as a ribbon, as in Word, Excel and AutoCAD: tabs of commands in labelled groups.
 * Buttons come from the command table, so they disable themselves when what is selected cannot
 * take them (Explode with a text box selected, Fillet with a cloud).
 */
export function Ribbon({ commands, toolbar, collapsed, onCollapsedChange, displayMenu, hiddenTabs, model3d, layout: layoutProp, onLayout, onCustomize, customizeDialog, quickAccess, onQuickAccess }: RibbonProps) {
  const layout = layoutProp ?? emptyRibbon();
  const [baseTab, setBaseTab] = useState<TabId>(savedTab);
  // Whether the contextual tab is the one showing (picked, or switched to by a selection); it is never remembered, and gives way when it goes.
  const [follow, dispatch] = useReducer(followFormat, FOLLOW_START);
  const onFormat = follow.onFormat;
  // A press is under way (a click, a drag, a box being drawn): the selection it makes switches tabs once it ends.
  const [pressed, setPressed] = useState(false);
  // With the ribbon collapsed, the tab whose commands are dropped down (none: just the tabs).
  const [dropped, setDropped] = useState(false);
  const [menu, setMenu] = useState<ContextMenuState | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const tabsRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  // The tabs sit in the menu bar's row, beside the redcolumn menu; without one they head the ribbon.
  const slot = useMenubarSlot();

  /** Applicable Modify groups for the currently selected markup(s), shown on the contextual Markup Modify tab. */
  const markupModifyGroups = (() => {
    const sel = toolbar.selection?.markups;
    if (!sel?.length) return [];
    const allLocked = sel.every((m) => m.locked);
    return FORMAT_MODIFY_GROUPS.map((g) => ({
      ...g,
      items: g.items.filter((item) => {
        if (allLocked && !LOCKED_MODIFY_COMMANDS.has(item.id)) return false;
        const c = commands.get(item.id);
        return !!c && !c.managed && c.enabled;
      }),
    })).filter((g) => g.items.length > 0);
  })();

  // The contextual tabs: Markup Format while there is anything to format; Markup Modify while markups are selected.
  const contextual = !!(toolbar.styleType || toolbar.textType || toolbar.cloudBubble || toolbar.geometry || toolbar.selection);
  const hasMarkupModify = markupModifyGroups.length > 0;
  const modelInFront = !!model3d;
  // Whether the 3D tab is the one showing: it comes forward with a model and gives way when the model goes.
  const [on3d, setOn3d] = useState(modelInFront);
  useEffect(() => setOn3d(modelInFront), [modelInFront]);
  // Whether the Markup Modify contextual tab is showing: stays active while markups remain selected, gives way when selection clears.
  const [onMarkupModify, setOnMarkupModify] = useState(false);
  useEffect(() => {
    if (!hasMarkupModify) setOnMarkupModify(false);
  }, [hasMarkupModify]);

  const tabs = [
    ...TABS,
    ...(contextual ? [FORMAT_TAB] : []),
    ...(hasMarkupModify ? [MARKUP_MODIFY_TAB] : []),
    ...(modelInFront ? [MODEL_TAB] : []),
  ].filter((t) => !hiddenTabs?.includes(t.id));
  const tab: TabId = modelInFront && on3d ? '3d' : onMarkupModify && hasMarkupModify ? 'markupModify' : onFormat && contextual ? 'format' : hiddenTabs?.includes(baseTab) ? 'home' : baseTab;

  const pick = (id: TabId) => {
    setOn3d(id === '3d');
    setOnMarkupModify(id === 'markupModify');
    if (id === '3d') return;
    dispatch({ type: 'pick', format: id === 'format' });
    if (id === 'format' || id === 'markupModify') return;
    setBaseTab(id);
    try {
      localStorage.setItem(TAB_KEY, id);
    } catch {
      /* storage off limits: the tab lasts for this session */
    }
  };

  useEffect(() => {
    if (!contextual) dispatch({ type: 'gone' });
  }, [contextual]);

  // Selecting markups switches to the Markup Format tab, and clearing the selection goes back to the tab before.
  // Nothing switches while a drawing tool is mid-way or a press is held; it follows when that ends.
  const { selected, tool, measuring, sketch, cad } = toolbar.state;
  const selectionKey = [...selected].sort().join(',');
  const busy = pressed || tool !== 'select' || measuring || !!sketch || !!cad;
  useEffect(() => {
    dispatch({ type: 'selection', key: selectionKey, contextual, busy });
  }, [selectionKey, contextual, busy]);
  // Picking a tool brings the Markup Format tab forward, and putting it down returns to the tab before.
  const lastTool = useRef(tool);
  useEffect(() => {
    if (tool === lastTool.current) return;
    lastTool.current = tool;
    dispatch({ type: 'tool', active: tool !== 'select', contextual });
  }, [tool, contextual]);
  useEffect(() => {
    const down = () => setPressed(true);
    const up = () => setPressed(false);
    window.addEventListener('pointerdown', down, true);
    window.addEventListener('pointerup', up, true);
    window.addEventListener('pointercancel', up, true);
    window.addEventListener('blur', up);
    return () => {
      window.removeEventListener('pointerdown', down, true);
      window.removeEventListener('pointerup', up, true);
      window.removeEventListener('pointercancel', up, true);
      window.removeEventListener('blur', up);
    };
  }, []);

  useEffect(() => {
    if (!collapsed) setDropped(false);
  }, [collapsed]);

  useEffect(() => {
    if (!dropped) return;
    const close = (e: MouseEvent) => {
      const t = e.target as Element;
      // Stamp, hatch, style, combo menus and collapsed group flyouts pop out of the ribbon; clicks in them keep it open.
      if (root.current?.contains(t) || tabsRef.current?.contains(t) || t.closest?.(POPOVER_SELECTOR)) return;
      setDropped(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setDropped(false);
    };
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', onKey);
    };
  }, [dropped]);

  /** After a command runs from a dropped-down ribbon, it folds back to its tabs (as in Word). */
  const done = () => {
    if (collapsed) setDropped(false);
  };

  // Responsive group collapse (Microsoft Office style): measure groups and collapse from right to left so no horizontal scroll is needed.
  const showBody = !collapsed || dropped;
  const [collapsedGroups, setCollapsedGroups] = useState<ReadonlySet<string>>(() => new Set());
  const [openGroupId, setOpenGroupId] = useState<string | null>(null);
  const expandedWidthsRef = useRef<Map<string, number>>(new Map());
  const collapsedWidthsRef = useRef<Map<string, number>>(new Map());
  const lastLayoutKeyRef = useRef<string>('');
  const cutoutCmd = commands.get('tool.cutout');
  const canCutout = !!cutoutCmd && !cutoutCmd.managed && cutoutCmd.enabled;
  const layoutKey = `${tab}|${selectionKey}|${toolbar.styleType ?? ''}|${toolbar.textType ?? ''}|${toolbar.unitsScale ? 'u' : ''}|${canCutout ? 'c' : ''}|${JSON.stringify(layout)}`;

  const recomputeCollapse = useCallback(() => {
    const bodyEl = bodyRef.current;
    if (!bodyEl) return;
    const cs = getComputedStyle(bodyEl);
    const padX = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
    const collapseBtn = bodyEl.querySelector<HTMLElement>('.rb-collapse');
    const reserve = collapseBtn ? collapseBtn.offsetWidth + 8 : 0;
    const available = bodyEl.clientWidth - padX - reserve;
    if (available <= 0) return;

    const groupEls = Array.from(bodyEl.querySelectorAll<HTMLElement>(':scope > .rb-group[data-ribbon-group]'));
    if (!groupEls.length) {
      setCollapsedGroups((prev) => (prev.size ? new Set() : prev));
      return;
    }

    const metrics: GroupMetric[] = [];
    for (const el of groupEls) {
      const gid = el.dataset.ribbonGroup!;
      const isCol = el.dataset.ribbonCollapsed === 'true';
      const w = el.offsetWidth;
      if (!isCol && w > 0) expandedWidthsRef.current.set(gid, w);
      else if (isCol && w > 0) collapsedWidthsRef.current.set(gid, w);
      metrics.push({
        id: gid,
        expandedWidth: expandedWidthsRef.current.get(gid) ?? w,
        collapsedWidth: collapsedWidthsRef.current.get(gid) ?? DEFAULT_COLLAPSED_GROUP_WIDTH,
        collapsible: el.dataset.ribbonCollapsible !== 'false',
      });
    }

    const next = computeCollapsedGroups(metrics, available);
    setCollapsedGroups((prev) => {
      if (prev.size === next.size && [...prev].every((k) => next.has(k))) return prev;
      return next;
    });
  }, []);

  useLayoutEffect(() => {
    if (!showBody) return;
    if (lastLayoutKeyRef.current !== layoutKey) {
      lastLayoutKeyRef.current = layoutKey;
      expandedWidthsRef.current.clear();
      collapsedWidthsRef.current.clear();
      setOpenGroupId(null);
      if (collapsedGroups.size > 0) {
        setCollapsedGroups(new Set());
        return;
      }
    }
    recomputeCollapse();
  }, [layoutKey, showBody, collapsedGroups, recomputeCollapse]);

  useEffect(() => {
    if (!showBody || !bodyRef.current || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => recomputeCollapse());
    ro.observe(bodyRef.current);
    return () => ro.disconnect();
  }, [showBody, recomputeCollapse]);

  // Tabs narrow their padding before any name is cut to "…" (as Office's tabs do): the closest fit
  // without truncation wins, and only when even the tightest is not enough do names shorten.
  const tabNames = tabs.map((t) => t.label).join('\n');
  useLayoutEffect(() => {
    const strip = tabsRef.current;
    if (!strip) return;
    const fit = () => {
      // While the search is being typed in it is wider for a moment; fit again when it is left.
      if (strip.querySelector(':focus-within > input')) return;
      const tabEls = [...strip.querySelectorAll<HTMLElement>('.rb-tab')];
      // No animation while trying each spacing, so each is measured as it ends up.
      strip.dataset.fitting = '';
      for (const level of TAB_FIT_LEVELS) {
        strip.dataset.fit = level;
        if (!tabEls.some((el) => el.scrollWidth > el.clientWidth + 0.5)) break;
      }
      delete strip.dataset.fitting;
    };
    fit();
    const refit = () => requestAnimationFrame(fit);
    strip.addEventListener('focusout', refit);
    if (typeof ResizeObserver === 'undefined') return () => strip.removeEventListener('focusout', refit);
    // The strip, and what shares it: the search arrives later (a portal) and widens as it is used.
    // Only the end of a fit is seen by the observer, so a fit that changes nothing does not refit.
    const ro = new ResizeObserver(fit);
    ro.observe(strip);
    for (const el of strip.children) ro.observe(el);
    return () => {
      ro.disconnect();
      strip.removeEventListener('focusout', refit);
    };
  }, [tabNames, slot]);

  const properties = (
    <StyleControls
      {...toolbar}
      renderCluster={({ id, label, kind, children }) => (
        <Group key={id} id={id} label={label} wide>
          <div className="rb-props">
            <div className="prop-cluster" data-cluster={kind}>
              <div className="prop-cluster-items">{children}</div>
            </div>
          </div>
        </Group>
      )}
    />
  );

  const toolGroups = (groups: typeof MARKUP_GROUPS) =>
    groups.map((g) => (
      <Group key={g.id} id={g.id} label={g.label} icon={g.tools[0] ? TOOL_ICON.get(g.tools[0].tool) : undefined}>
        {Array.from({ length: Math.ceil(g.tools.length / 3) }, (_, i) => (
          <Stack key={i}>
            {g.tools.slice(i * 3, i * 3 + 3).map(({ tool }) => (
              <ToolBtn key={tool} tool={tool} />
            ))}
          </Stack>
        ))}
      </Group>
    ));

  /** The commands added to a tab, as its My Commands group. */
  const myCommands = (id: TabId): ReactNode => {
    const ids = layout.added[id];
    if (!ids?.length) return null;
    return (
      <Group key={MY_COMMANDS_GROUP} id={MY_COMMANDS_GROUP} label={msg('My Commands')}>
        {ids.map((cmd) => (
          <Cmd key={cmd} id={cmd} />
        ))}
      </Group>
    );
  };
  const customizeTab = (id: TabId, list: string[]) => onLayout?.(setTabCommands(layout, id, list));

  const body = (id: TabId): ReactNode => {
    switch (id) {
      case '3d':
        return (
          <>
            <Group id="Navigate" label={msg('Navigate')}>
              <Cmd id="model3d.orbit" size="large" />
              <Stack>
                <Cmd id="model3d.firstPerson" />
                <Cmd id="model3d.walk" />
                <Cmd id="model3d.plan" />
              </Stack>
              <Stack>
                <Cmd id="model3d.perspective" />
                <Cmd id="model3d.orthographic" />
              </Stack>
              <Stack>
                <Cmd id="model3d.fitAll" />
                <Cmd id="model3d.fitSelection" />
              </Stack>
            </Group>
            <Group id="Views" label={msg('Views')}>
              <ModelDirectionsMenu />
              <Stack>
                <ModelViewPicker model={model3d ?? null} />
                <Cmd id="model3d.closeView" />
              </Stack>
            </Group>
            <Group id="Section" label={msg('Section')}>
              <Cmd id="model3d.sectionBox" size="large" />
              <Stack>
                <Cmd id="model3d.clip" />
                <Cmd id="model3d.clearClips" />
              </Stack>
            </Group>
            <Group id="Select" label={msg('Select')}>
              <Cmd id="model3d.select" size="large" />
              <Stack>
                <Cmd id="model3d.isolate" />
                <Cmd id="model3d.hide" />
              </Stack>
              <Stack>
                <Cmd id="model3d.showAll" />
                <Cmd id="model3d.clearSelection" />
              </Stack>
            </Group>
            <Group id="Show" label={msg('Show')}>
              <Stack>
                <Cmd id="model3d.ghost" />
                <Cmd id="model3d.grid" />
                <Cmd id="model3d.miniMap" />
              </Stack>
              <Stack>
                <Cmd id="view.modelOnDrawings" label={msg('On Sheets')} />
                <Cmd id="view.syncModel" label={msg('Sync with Sheet')} />
              </Stack>
            </Group>
            <Group id="Measure" label={msg('Measure')}>
              <Cmd id="model3d.measureLength" size="large" label={msg('Length')} />
              <Cmd id="model3d.measureArea" size="large" label={msg('Area')} />
              <Stack>
                <Cmd id="model3d.measureAngle" label={msg('Angle')} />
                <Cmd id="model3d.measureVolume" label={msg('Volume')} />
              </Stack>
              <Stack>
                <Cmd id="model3d.clearMeasurements" label={msg('Clear')} />
              </Stack>
            </Group>
          </>
        );
      case 'home':
        return (
          <>
            <Group id="Clipboard" label={msg('Clipboard')}>
              <Cmd id="edit.paste" size="large" />
              <Stack>
                <Cmd id="edit.cut" />
                <Cmd id="edit.copy" />
                <Cmd id="edit.pasteInPlace" />
              </Stack>
              <Cmd id="edit.formatPainter" size="large" label={msg('Format Painter')} />
            </Group>
            <Group id="History" label={msg('History')}>
              <Stack>
                <Cmd id="edit.undo" />
                <Cmd id="edit.redo" />
                <Cmd id="edit.undoHistory" label={msg('History')} />
              </Stack>
            </Group>
            <Group id="Select" label={msg('Select')}>
              <ToolBtn tool="select" size="large" />
              <Stack>
                <ToolBtn tool="lasso" />
                <Cmd id="tool.pan" />
                <Cmd id="tool.zoomBox" />
              </Stack>
              <Stack>
                <Cmd id="edit.selectAll" />
                <Cmd id="edit.selectSimilar" />
                <Cmd id="edit.selectText" />
              </Stack>
            </Group>
            <Group id="Quick Tools" label={msg('Quick Tools')}>
              <Stack>
                <ToolBtn tool="pen" />
                <ToolBtn tool="highlighter" />
                <ToolBtn tool="text" />
              </Stack>
              <Stack>
                <ToolBtn tool="cloud" />
                <ToolBtn tool="callout" />
                <ToolBtn tool="stamp" />
              </Stack>
            </Group>
            <Group id="Edit" label={msg('Edit')}>
              <Cmd id="edit.delete" size="large" />
              <Stack>
                <Cmd id="edit.hide" />
                <Cmd id="edit.find" />
                <Cmd id="edit.checkSpelling" label={msg('Spelling')} />
              </Stack>
            </Group>
          </>
        );
      case 'markup':
        return <>{toolGroups(MARKUP_GROUPS.filter((g) => g.id !== 'Select'))}</>;
      case 'format':
        return (
          <>
            {(toolbar.selection?.markups.length || isMarkupTool(toolbar.state.tool) || toolbar.state.tool === 'cloudPlus') && (
              <Group id="Markup" label={msg('Markup')} wide>
                <div className="rb-props">
                  <MarkupFields {...toolbar} />
                </div>
              </Group>
            )}
            {toolbar.unitsScale && (
              <Group id="Units & Scale" label={msg('Units & Scale')} wide>
                <UnitsScale {...toolbar.unitsScale} />
              </Group>
            )}
            {canCutout && (
              <Group id="Cutout" label={msg('Cutout')}>
                <Cmd id="tool.cutout" size="large" />
              </Group>
            )}
            {properties}
            {toolbar.selection?.markups.length && snapshotsOf(toolbar.selection.markups).length === toolbar.selection.markups.length ? (
              // After the style groups: for a Snapshot, to the right of Fill.
              <Group id="Snapshot" label={msg('Snapshot')} wide>
                <div className="rb-props">
                  <label className="field" title={msg('Size as a percentage of the size it was taken at')}>
                    {msg('Scale')}
                    <SnapshotScaleInput markups={toolbar.selection.markups} store={toolbar.selection.store} disabled={!toolbar.enabled} className="ident num" />
                  </label>
                </div>
              </Group>
            ) : null}
          </>
        );
      case 'markupModify':
        return (
          <>
            {markupModifyGroups.map((g) => {
              if (g.iconGrid && g.items.length > 3) {
                return (
                  <Group key={g.id} id={g.id} label={g.label}>
                    <div className="rb-icon-grid">
                      {g.items.map((item) => (
                        <Cmd key={item.id} id={item.id} label={item.label} />
                      ))}
                    </div>
                  </Group>
                );
              }
              const first = g.items[0];
              const hasLarge = first?.size === 'large';
              const rest = hasLarge ? g.items.slice(1) : g.items;
              return (
                <Group key={g.id} id={g.id} label={g.label}>
                  {hasLarge && <Cmd id={first.id} size="large" label={first.label} />}
                  {Array.from({ length: Math.ceil(rest.length / 3) }, (_, i) => (
                    <Stack key={i}>
                      {rest.slice(i * 3, i * 3 + 3).map((item) => (
                        <Cmd key={item.id} id={item.id} label={item.label} />
                      ))}
                    </Stack>
                  ))}
                </Group>
              );
            })}
          </>
        );
      case 'measure':
        return (
          <>
            <Group id="Scale" label={msg('Scale')}>
              <ToolBtn tool="calibrate" size="large" />
              <Cmd id="edit.createViewport" size="large" />
              <Stack>
                <Cmd id="document.scaleRegions" label={msg('Bulk Page Scale')} />
                <Cmd id="document.scaleReview" label={msg('Review Scales')} />
                <Cmd id="tools.sketchToScale" />
              </Stack>
            </Group>
            {toolGroups(MEASURE_GROUPS.filter((g) => g.id !== 'Scale'))}
          </>
        );
      case 'takeoff':
        return (
          <>
            <Group id="Setup" label={msg('Setup')}>
              <ToolBtn tool="calibrate" size="large" />
              <Stack>
                <Cmd id="document.scaleRegions" label={msg('Bulk Page Scale')} />
                <Cmd id="document.scaleReview" label={msg('Review Scales')} />
              </Stack>
              <Stack>
                <Cmd id="document.labelRegions" label={msg('Page Labels')} />
                <Cmd id="batch.pageLabels" label={msg('Bulk Page Labels')} />
              </Stack>
            </Group>
            <Group id="Measure" label={msg('Measure')}>
              <ToolBtn tool="length" size="large" />
              <ToolBtn tool="polylength" size="large" />
              <ToolBtn tool="area" size="large" />
              <ToolBtn tool="count" size="large" />
              <Stack>
                <Cmd id="tool.cutout" />
                <Cmd id="tools.nextMeasure" />
                <Cmd id="draw.arc" />
              </Stack>
            </Group>
            <Group id="Assembly" label={msg('Assembly')}>
              <TakeoffAssembly />
            </Group>
            <Group id="Manual" label={msg('Manual')}>
              <Cmd id="takeoff.manual" size="large" />
            </Group>
            <Group id="Slope" label={msg('Slope')}>
              <SlopePicker />
              <Stack>
                <Cmd id="takeoff.hip" label={msg('Hip')} />
                <Cmd id="takeoff.valley" label={msg('Valley')} />
              </Stack>
            </Group>
            <Group id="Estimating" label={msg('Estimating')}>
              <Cmd id="tools.assemblies" size="large" />
              <Stack>
                <Cmd id="tools.quantities" />
                <Cmd id="tools.takeoffReview" label={msg('Review AI Takeoff')} />
                <Cmd id="takeoff.items" label={msg('Items')} />
              </Stack>
              <Stack>
                <Cmd id="takeoff.productLists" label={msg('Product Lists')} />
                <TemplatesMenu />
                <Cmd id="takeoff.saveTemplate" label={msg('Save as Template')} />
              </Stack>
              <Cmd id="tools.library" label={msg('Library')} size="large" />
            </Group>
            <Group id="Auto Count" label={msg('Auto Count')}>
              <ToolBtn tool="visualSearch" size="large" />
            </Group>
            <Group id="Output" label={msg('Output')}>
              <Cmd id="takeoff.syncExcel" size="large" />
              <Stack>
                <Cmd id="takeoff.reports" label={msg('Reports')} />
                <Cmd id="takeoff.quantityLink" label={msg('Quantity Link')} />
                <Cmd id="tools.columns" label={msg('Columns & Statuses')} />
              </Stack>
            </Group>
          </>
        );
      case 'diagram':
        return (
          <>
            <Group id="Shapes" label={msg('Shapes')}>
              <Cmd id="diagram.process" size="large" />
              <Stack>
                <Cmd id="diagram.decision" />
                <Cmd id="diagram.terminator" />
                <Cmd id="diagram.data" />
              </Stack>
              <Stack>
                <Cmd id="diagram.document" />
                <Cmd id="diagram.predefined" />
                <Cmd id="diagram.preparation" />
              </Stack>
              <Stack>
                <Cmd id="diagram.manualInput" />
                <Cmd id="diagram.database" />
                <Cmd id="diagram.circle" label={msg('Reference')} />
              </Stack>
              <Stack>
                <ChangeShape />
              </Stack>
            </Group>
            <Group id="Connect" label={msg('Connect')}>
              <Cmd id="tool.connector" size="large" />
              <Stack>
                <Cmd id="diagram.connect" />
                <Cmd id="diagram.elbow" label={msg('Elbow')} />
                <Cmd id="diagram.straight" label={msg('Straight')} />
              </Stack>
            </Group>
            <Group id="Add Step" label={msg('Add Step')}>
              <Cmd id="diagram.addBelow" size="large" label={msg('Below')} />
              <Stack>
                <Cmd id="diagram.addRight" label={msg('Right')} />
                <Cmd id="diagram.addAbove" label={msg('Above')} />
                <Cmd id="diagram.addLeft" label={msg('Left')} />
              </Stack>
            </Group>
            <Group id="Arrange" label={msg('Arrange')}>
              <div className="rb-icon-grid">
                <Cmd id="edit.alignLeft" />
                <Cmd id="edit.alignCenter" />
                <Cmd id="edit.alignRight" />
                <Cmd id="edit.alignTop" />
                <Cmd id="edit.alignMiddle" />
                <Cmd id="edit.alignBottom" />
              </div>
              <Stack>
                <Cmd id="edit.bringToFront" />
                <Cmd id="edit.sendToBack" />
                <Cmd id="edit.group" />
              </Stack>
            </Group>
            <Group id="Page" label={msg('Page')}>
              <Stack>
                <Cmd id="document.insertBlank" label={msg('Insert Blank Page')} />
                <Cmd id="file.newPdf" label={msg('New Blank PDF')} />
              </Stack>
            </Group>
          </>
        );
      case 'modify':
        return (
          <>
            <Group id="Transform" label={msg('Transform')}>
              <Cmd id="edit.move" size="large" />
              <Stack>
                <Cmd id="edit.copyBase" label={msg('Copy')} />
                <Cmd id="edit.rotate" />
                <Cmd id="edit.scale" />
              </Stack>
              <Stack>
                <Cmd id="edit.mirror" />
                <Cmd id="edit.stretch" />
                <Cmd id="edit.alignPoints" />
              </Stack>
              <Stack>
                <Cmd id="edit.scaleToLength" />
                <CmdMenu label={msg('Flip')} icon={ICONS['edit.flipHorizontal']} ids={['edit.flipHorizontal', 'edit.flipVertical']} />
              </Stack>
            </Group>
            <Group id="Edit Geometry" label={msg('Edit Geometry')}>
              <Cmd id="edit.offset" size="large" />
              <Stack>
                <Cmd id="edit.trim" />
                <Cmd id="edit.extend" />
                <Cmd id="edit.break" />
              </Stack>
              <Stack>
                <Cmd id="edit.lengthen" />
                <Cmd id="edit.fillet" />
                <Cmd id="edit.chamfer" />
              </Stack>
            </Group>
            <Group id="Picture" label={msg('Picture')}>
              <Stack>
                <Cmd id="edit.adjustImage" label={msg('Adjust Image')} />
                <Cmd id="edit.pictureColours" label={msg('Colours')} />
              </Stack>
              <Stack>
                <Cmd id="edit.cropImage" />
                <Cmd id="edit.resetCrop" />
              </Stack>
            </Group>
            <Group id="Convert" label={msg('Convert')}>
              <Stack>
                <Cmd id="edit.join" />
                <Cmd id="edit.explode" />
                <Cmd id="edit.reverse" />
              </Stack>
              <Stack>
                <Cmd id="edit.toCloud" />
                <Cmd id="edit.autoSize" label={msg('Auto-size Text')} />
              </Stack>
            </Group>
            <Group id="Pattern" label={msg('Pattern')}>
              <Stack>
                <CmdMenu label={msg('Array')} icon={ICONS['edit.arrayPolar']} ids={['edit.arrayPolar', 'edit.arrayPath']} />
                <Cmd id="edit.divide" />
                <Cmd id="edit.multiply" />
              </Stack>
            </Group>
            <Group id="Arrange" label={msg('Arrange')}>
              <CmdMenu
                label={msg('Arrange')}
                size="large"
                icon={ICONS['edit.bringToFront']}
                ids={['edit.bringToFront', 'edit.bringForward', 'edit.sendBackward', 'edit.sendToBack']}
              />
            </Group>
            <Group id="Align" label={msg('Align')}>
              <div className="rb-icon-grid">
                <Cmd id="edit.alignLeft" />
                <Cmd id="edit.alignCenter" />
                <Cmd id="edit.alignRight" />
                <Cmd id="edit.alignTop" />
                <Cmd id="edit.alignMiddle" />
                <Cmd id="edit.alignBottom" />
                <Cmd id="edit.distributeHorizontal" />
                <Cmd id="edit.distributeVertical" />
                <Cmd id="edit.centerInDocument" />
                <Cmd id="edit.sameWidth" />
                <Cmd id="edit.sameHeight" />
                <Cmd id="edit.sameSize" />
              </div>
            </Group>
            <Group id="Group" label={msg('Group')}>
              <Stack>
                <Cmd id="edit.group" />
                <Cmd id="edit.ungroup" />
                <Cmd id="edit.lock" />
              </Stack>
            </Group>
            <Group id="PDF Content" label={msg('PDF Content')}>
              <Cmd id="edit.editText" size="large" />
              <Stack>
                <Cmd id="edit.selectText" />
                <Cmd id="edit.eraseContent" />
                <Cmd id="edit.cutContent" />
              </Stack>
            </Group>
            <Group id="Remove" label={msg('Remove')}>
              <Stack>
                <Cmd id="edit.hide" />
                <Cmd id="edit.showHidden" />
                <Cmd id="edit.editAction" />
              </Stack>
            </Group>
          </>
        );
      case 'document':
        return (
          <>
            <Group id="Pages" label={msg('Pages')}>
              <Cmd id="document.insertPages" size="large" label={msg('Insert Pages')} />
              <Stack>
                <Cmd id="document.insertBlank" label={msg('Insert Blank')} />
                <Cmd id="document.extractPages" label={msg('Extract')} />
                <Cmd id="document.replacePages" label={msg('Replace')} />
              </Stack>
              <Stack>
                <Cmd id="document.deletePages" label={msg('Delete')} />
                <Cmd id="document.rotatePages" label={msg('Rotate')} />
                <Cmd id="document.cropPages" label={msg('Crop')} />
              </Stack>
              <Stack>
                <Cmd id="document.pageSetup" />
                <Cmd id="document.splitDocument" label={msg('Split')} />
              </Stack>
            </Group>
            <Group id="Labels" label={msg('Labels')}>
              <Stack>
                <Cmd id="document.numberPages" />
                <Cmd id="document.headerFooter" />
                <Cmd id="document.labelRegions" label={msg('Page Labels')} />
              </Stack>
              <Stack>
                <Cmd id="document.addBookmark" />
              </Stack>
            </Group>
            <Group id="Standards" label={msg('Standards')}>
              <Cmd id="document.setUpDrawingStandard" size="large" label={msg('Set Up Standard')} />
              <Stack>
                <Cmd id="document.drawingStandards" label={msg('Drawing Standards')} />
              </Stack>
            </Group>
            <Group id="Process" label={msg('Process')}>
              <Cmd id="document.ocr" size="large" label={msg('OCR')} />
              <Stack>
                <Cmd id="document.flatten" />
                <Cmd id="document.unflatten" />
                <Cmd id="document.colour" label={msg('Colour')} />
              </Stack>
              <Stack>
                <Cmd id="document.reduceSize" label={msg('Reduce Size')} />
                <Cmd id="document.repair" />
              </Stack>
            </Group>
            <Group id="Compare" label={msg('Compare')}>
              <Cmd id="document.compare" size="large" label={msg('Compare')} />
              <Stack>
                <Cmd id="document.semanticCompare" label={msg('AI Compare')} />
                <Cmd id="document.overlay" label={msg('Overlay')} />
              </Stack>
              <Stack>
                <Cmd id="document.slipSheet" label={msg('Slip Sheet')} />
                <Cmd id="document.revisions" label={msg('Revisions')} />
              </Stack>
            </Group>
            <Group id="Protect" label={msg('Protect')}>
              <Stack>
                <Cmd id="document.security" />
                <Cmd id="tools.sign" label={msg('Sign')} />
                <Cmd id="tools.digitalIds" />
              </Stack>
              <Stack>
                <ToolBtn tool="redaction" />
                <Cmd id="tools.applyRedactions" label={msg('Apply Redactions')} />
                <Cmd id="document.pdfa" label={msg('PDF/A')} />
              </Stack>
            </Group>
            <Group id="Forms" label={msg('Forms')}>
              <Stack>
                <Cmd id="tools.formField" />
                <Cmd id="tools.autoFields" label={msg('Auto-Create Fields')} />
                <Cmd id="tools.forms" />
              </Stack>
            </Group>
          </>
        );
      case 'bulk':
        return (
          <>
            {commands.has('batch.sequences') && (
              <Group id="Sequences" label={msg('Sequences')}>
                <Cmd id="batch.sequences" size="large" />
              </Group>
            )}
            <Group id="Combine & Compare" label={msg('Combine & Compare')}>
              <Cmd id="file.combine" size="large" label={msg('Combine PDFs')} />
              <Cmd id="document.bulkInsertPages" size="large" label={msg('Bulk Insert')} />
              <Stack>
                <Cmd id="batch.link" />
                <Cmd id="document.slipSheet" label={msg('Slip Sheet')} />
              </Stack>
              <Stack>
                <Cmd id="document.compare" label={msg('Compare')} />
                <Cmd id="document.overlay" label={msg('Overlay')} />
              </Stack>
            </Group>
            <Group id="Process" label={msg('Process')}>
              <Stack>
                <Cmd id="batch.flatten" />
                <Cmd id="batch.unflatten" />
                <Cmd id="batch.ocr" />
              </Stack>
              <Stack>
                <Cmd id="batch.reduce" />
                <Cmd id="batch.repair" />
                <Cmd id="batch.colour" />
              </Stack>
              <Stack>
                {commands.has('batch.script') && <Cmd id="batch.script" />}
                {commands.has('batch.download') && <Cmd id="batch.download" />}
              </Stack>
            </Group>
            <Group id="Headers & Stamps" label={msg('Headers & Stamps')}>
              <Stack>
                <Cmd id="batch.headerFooter" />
                <Cmd id="batch.removeHeaderFooter" />
                <Cmd id="batch.stamp" />
              </Stack>
            </Group>
            <Group id="Pages" label={msg('Pages')}>
              <Stack>
                <Cmd id="batch.crop" />
                <Cmd id="batch.pageSetup" />
              </Stack>
              <Stack>
                <Cmd id="batch.split" />
                <Cmd id="batch.pageLabels" />
              </Stack>
            </Group>
            <Group id="Redact" label={msg('Redact')}>
              <Cmd id="tools.bulkRedact" size="large" />
            </Group>
            <Group id="Sign" label={msg('Sign')}>
              <Cmd id="batch.sign" size="large" />
            </Group>
            <Group id="Automate" label={msg('Automate')}>
              <Cmd id="batch.sequences" size="large" />
              <Stack>
                <Cmd id="batch.script" />
                <Cmd id="batch.download" />
              </Stack>
            </Group>
            <Group id="Output" label={msg('Output')}>
              <Stack>
                <Cmd id="batch.summary" />
                <Cmd id="batch.print" />
              </Stack>
            </Group>
          </>
        );
      case 'view':
        return (
          <>
            <Group id="Zoom" label={msg('Zoom')}>
              <Cmd id="view.fitPage" size="large" />
              <Stack>
                <Cmd id="view.fitWidth" />
                <Cmd id="view.actualSize" />
                <Cmd id="view.magnifier" />
              </Stack>
              <Stack>
                <Cmd id="view.zoomIn" />
                <Cmd id="view.zoomOut" />
              </Stack>
            </Group>
            <Group id="Page Layout" label={msg('Page Layout')}>
              <Stack>
                <Cmd id="view.singlePage" />
                <Cmd id="view.continuous" label={msg('Continuous')} />
                <Cmd id="view.coverPage" label={msg('Cover Page')} />
              </Stack>
              <Stack>
                <Cmd id="view.sideBySide" />
                <Cmd id="view.continuousSideBySide" label={msg('Continuous Side-by-Side')} />
                <Cmd id="view.stitched" />
              </Stack>
              <Stack>
                <Cmd id="view.rotateClockwise" label={msg('Rotate Clockwise')} />
                <Cmd id="view.rotateCounterclockwise" label={msg('Rotate Counterclockwise')} />
              </Stack>
            </Group>
            <Group id="Split" label={msg('Split')}>
              <Stack>
                <Cmd id="view.split" />
                <Cmd id="view.splitHorizontal" />
                <Cmd id="view.unsplit" />
              </Stack>
              <Stack>
                <Cmd id="view.syncDocument" label={msg('Sync Document')} />
                <Cmd id="view.syncPage" label={msg('Sync Page')} />
              </Stack>
            </Group>
            <Group id="Snap & Grid" label={msg('Snap & Grid')}>
              <Stack>
                <Cmd id="view.rulers" />
                <Cmd id="view.grid" />
                <Cmd id="view.crosshair" label={msg('Crosshair')} />
              </Stack>
              <Stack>
                <Cmd id="view.snapGrid" />
                <Cmd id="view.snapContent" />
                <Cmd id="view.snapMarkup" />
              </Stack>
              <Stack>
                <Cmd id="view.polarTracking" />
                <Cmd id="view.objectSnapTracking" />
              </Stack>
            </Group>
            <Group id="Display" label={msg('Display')}>
              <Stack>
                <Cmd id="view.darkPages" label={msg('Dark Pages')} />
                <Cmd id="view.dimmer" />
                <Cmd id="view.thinLines" label={msg('Thin Lines')} />
              </Stack>
              <Stack>
                <Cmd id="view.showLinks" />
                <Cmd id="view.fullScreen" />
                <Cmd id="view.keepView" />
              </Stack>
              <Stack>
                <Cmd id="view.modelOnDrawings" label={msg('3D on Sheets')} />
              </Stack>
            </Group>
            <Group id="Panels" label={msg('Panels')}>
              <Stack>
                <Cmd id="window.leftPanel" />
                <Cmd id="window.rightPanel" />
                <Cmd id="window.bottomPanel" />
              </Stack>
              <Stack>
                <Cmd id="window.panels" />
              </Stack>
            </Group>
          </>
        );
      case 'help':
        return (
          <>
            <Group id="Learn" label={msg('Learn')}>
              <Cmd id="help.docs" size="large" />
              <Stack>
                <Cmd id="help.commands" />
                <Cmd id="help.whatsNew" />
              </Stack>
            </Group>
            <Group id="Get Support" label={msg('Get Support')}>
              <Cmd id="help.support" size="large" label={msg('Report a Bug')} />
              <Cmd id="help.suggest" size="large" label={msg('Request a Feature')} />
              <Stack>
                <Cmd id="help.community" />
                <Cmd id="help.logs" />
              </Stack>
            </Group>
            <Group id="Website" label={msg('Website')}>
              <Cmd id="help.home" size="large" label={msg('Home')} />
              <Cmd id="help.downloads" size="large" label={msg('Downloads')} />
            </Group>
            <Group id="App" label={msg('App')}>
              <Stack>
                <Cmd id="help.updates" />
                {commands.has('help.install') && <Cmd id="help.install" />}
              </Stack>
              <Cmd id="help.sponsor" size="large" />
            </Group>
          </>
        );
    }
  };

  const onTabKey = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    const i = tabs.findIndex((t) => t.id === tab);
    const next = tabs[(i + (e.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length]!;
    pick(next.id);
    tabsRef.current?.querySelector<HTMLButtonElement>(`[data-ribbon-tab="${next.id}"]`)?.focus();
  };

  const tabStrip = (
    <div className="rb-tabs" ref={tabsRef} role="tablist" aria-label={msg('Ribbon')} onKeyDown={onTabKey}>
      {tabs.map((t) => (
        <button
          key={t.id}
          type="button"
          role="tab"
          className={`rb-tab${t.id === 'modify' ? ' modify' : ''}${t.id === 'format' || t.id === 'markupModify' || t.id === '3d' ? ' contextual' : ''}`}
          data-ribbon-tab={t.id}
          aria-selected={tab === t.id && showBody}
          tabIndex={tab === t.id ? 0 : -1}
          // The full name first: a tab squeezed to "…" shows it on hover.
          title={`${t.label}\n${collapsed ? msg('Double-click to pin the ribbon open') : msg('Double-click to collapse the ribbon')}`}
          onClick={() => {
            if (collapsed) setDropped(!(dropped && tab === t.id));
            pick(t.id);
          }}
          onDoubleClick={() => onCollapsedChange(!collapsed)}
        >
          {t.label}
        </button>
      ))}
      <span className="grow" />
      {slot && <div id={SEARCH_SLOT_ID} className="rb-search-slot" />}
      <div className="rb-display">
        <button type="button" className="btn rb-display-btn" title={msg('Customize Toolbars: the Quick Access Toolbar and the ribbon’s groups and commands')} aria-label={msg('Customize Ribbon')} onClick={() => onCustomize?.()}>
          {ic('M2 4h12M2 8h12M2 12h12', <><circle cx="5" cy="4" r="1.6" fill="var(--panel)" /><circle cx="11" cy="8" r="1.6" fill="var(--panel)" /><circle cx="7" cy="12" r="1.6" fill="var(--panel)" /></>)}
        </button>
      </div>
      {displayMenu}
    </div>
  );
  return (
    <Ctx.Provider value={{ commands, toolbar, done }}>
    <TabCtx.Provider value={tab}>
    <LayoutCtx.Provider value={layout}>
    <CollapseCtx.Provider value={{ collapsedGroups, openGroupId, setOpenGroupId }}>
    <div
      className={`ribbon${collapsed ? ' collapsed' : ''}${slot ? ' tabs-up' : ''}`}
      ref={root}
      onContextMenu={(e) => {
        e.preventDefault();
        // A command's button: put it on the Quick Access Toolbar, or take it off.
        const cmdId = (e.target as HTMLElement).closest<HTMLElement>('[data-ribbon-command]')?.dataset.ribbonCommand;
        const onQat = !!cmdId && !!quickAccess?.includes(cmdId);
        const cmdLabel = cmdId ? (commands.get(cmdId)?.label ?? cmdId).replace(/…$/, '') : '';
        // A command in My Commands: take it off the tab.
        const mine = cmdId && (e.target as HTMLElement).closest(`[data-ribbon-group="${MY_COMMANDS_GROUP}"]`) ? cmdId : null;
        setMenu({
          x: e.clientX,
          y: e.clientY,
          items: [
            ...(cmdId && quickAccess && onQuickAccess
              ? [
                  onQat
                    ? { label: msg('Remove {command} from the Quick Access Toolbar', { command: cmdLabel }), onClick: () => onQuickAccess(removeCommand(quickAccess, cmdId)) }
                    : { label: msg('Add {command} to the Quick Access Toolbar', { command: cmdLabel }), onClick: () => onQuickAccess(addCommand(quickAccess, cmdId)) },
                ]
              : []),
            ...(mine ? [{ label: msg('Remove {command} from My Commands', { command: cmdLabel }), onClick: () => customizeTab?.(tab, (layout.added[tab] ?? []).filter((x) => x !== mine)) }] : []),
            ...(cmdId ? [{ sep: true as const }] : []),
            { label: msg('Customize Toolbars…'), onClick: () => onCustomize?.() },
            { sep: true },
            { label: collapsed ? msg('Keep the Ribbon Open') : msg('Collapse the Ribbon'), onClick: () => onCollapsedChange(!collapsed) },
          ],
        });
      }}
    >
      {slot ? createPortal(tabStrip, slot) : tabStrip}
      {showBody && (
        <div ref={bodyRef} className="rb-body" role="tabpanel" aria-label={tabs.find((t) => t.id === tab)!.label}>
          {arrangeTab(body(tab), layout.order[tab], myCommands(tab))}
          <span className="grow" />
          {!collapsed && (
            <button type="button" className="rb-collapse" title={`${msg('Collapse the ribbon to its tabs')}${shortcutLabel('window.collapseRibbon') ? ` (${shortcutLabel('window.collapseRibbon')})` : ''}`} aria-label={msg('Collapse the ribbon')} onClick={() => onCollapsedChange(true)}>
              ︿
            </button>
          )}
          {collapsed && dropped && (
            <button type="button" className="rb-collapse" title={msg('Keep the ribbon open')} aria-label={msg('Pin the ribbon open')} onClick={() => onCollapsedChange(false)}>
              📌
            </button>
          )}
        </div>
      )}
      {menu && <ContextMenu menu={menu} onClose={() => setMenu(null)} />}
      {customizeDialog?.(TABS.map((t) => ({ id: t.id, label: t.label, groups: groupNames(body(t.id)) })))}
    </div>
    </CollapseCtx.Provider>
    </LayoutCtx.Provider>
    </TabCtx.Provider>
    </Ctx.Provider>
  );
}

/**
 * The toolbar's display options, as Word's Ribbon Display Options: the full ribbon, its tabs only,
 * or the one-row simplified toolbar.
 */
export function ToolbarDisplayMenu({ commands }: { commands: ReadonlyMap<string, Command> }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);
  const items: { id: string; label: string; hint: string }[] = [
    { id: 'window.ribbon', label: msg('Show Tabs and Commands'), hint: msg('The full ribbon, always open') },
    { id: 'window.ribbonTabs', label: msg('Show Tabs Only'), hint: msg('Click a tab to show its commands') },
    { id: 'window.simplifiedToolbar', label: msg('Simplified Toolbar'), hint: msg('Tools and style in one row') },
  ];
  return (
    <div className="rb-display" ref={root}>
      <button type="button" className="btn rb-display-btn" title={msg('Toolbar display options')} aria-label={msg('Toolbar display options')} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        {ic('M1.5 2.5h13v4h-13zM1.5 9h13M1.5 12h8')}
        <span aria-hidden="true">▾</span>
      </button>
      {open && (
        <div className="rb-display-menu" role="menu" aria-label={msg('Toolbar display options')}>
          {items.map(({ id, label, hint }) => {
            const c = commands.get(id);
            return (
              <button
                key={id}
                type="button"
                role="menuitemradio"
                aria-checked={!!c?.checked}
                className={`menu-item${c?.checked ? ' checked' : ''}`}
                onClick={() => {
                  setOpen(false);
                  c?.run();
                }}
              >
                <span className="check">{c?.checked ? '●' : ''}</span>
                <span className="label">
                  {label}
                  <small>{hint}</small>
                </span>
                {shortcutLabel(id) && <span className="sc">{shortcutLabel(id)}</span>}
              </button>
            );
          })}
          <div className="menu-sep" role="separator" />
          <button
            type="button"
            role="menuitem"
            className="menu-item"
            onClick={() => {
              setOpen(false);
              commands.get('window.toolbar')?.run();
            }}
          >
            <span className="check" />
            <span className="label">{msg('Hide Toolbar')}</span>
          </button>
        </div>
      )}
    </div>
  );
}
