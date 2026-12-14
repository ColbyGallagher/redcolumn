import { msg } from '@nb/i18n';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { formatLatLon, formatLength, geoAt, type GeoRegion, type Scale } from '@nb/measure';
import type { PagePoint, TileViewer } from '../viewer/TileViewer';
import { settings, useSettings } from '../settings/settings';
import { useOnline } from '../offline/network';
import { desktop } from '../desktop/host';
import { assistantIsOn, subscribeAssistant } from '../desktop/assistantFlag';
import { ContextMenu, type ContextMenuState } from './ContextMenu';
import { toolLabel, type ArcMode, type Tool } from '../markup/MarkupTools';
import { toolHint } from '../markup/toolHints';
import { shortcutLabel } from '../commands/shortcuts';
import type { Category } from './PreferencesDialog';

/** Where a toggle's settings live in Preferences. */
interface PrefsTarget {
  category: Category;
  tab: string;
}

interface Props {
  viewer: TileViewer | null;
  /** View rotation in clockwise quarter turns (from the viewer's stats). */
  rotation: number;
  /** Scale of a page, for showing the cursor position in real-world units. */
  scaleFor: (pageIndex: number) => Scale | null;
  /** The document's map registrations (geospatial PDFs), for showing latitude and longitude. */
  geoRegions: () => readonly GeoRegion[];
  /** Snap to drawing content (the tools' own toggle). */
  snapContent: boolean;
  /** The chat pane on the right: open or not, and the red button that toggles it. */
  chatOpen?: boolean;
  onToggleChat?: () => void;
  onSnapContent: (on: boolean) => void;
  disabled: boolean;
  /** Synchronised split panes (null: off; undefined: no split). */
  sync?: 'document' | 'page' | null;
  onSync?: (mode: 'document' | 'page' | null) => void;
  /** Opens Preferences on a category and tab (right-click a toggle → Settings…). */
  onOpenSettings: (category: Category, tab: string) => void;
  /** The active pane's tool, shown at the left so a shortcut gives a visible cue. */
  tool: Tool;
  /** Back to the Select tool (clicking the tool's name). */
  onSelectTool: () => void;
  /** A 3-point arc is armed: what the next click is for. */
  arc?: ArcMode;
  /** Cloud+ cloud is drawn; waiting for the click that places its text box. */
  placingCallout?: boolean;
}

/** What to click next while a 3-point arc is armed. */
const arcHint = (mode: Exclude<ArcMode, 'off'>) =>
  mode === 'awaitMid' ? msg('Arc: click a point on the curve, then the arc end') : msg('Arc: click the arc end');

function Toggle({
  label,
  title,
  on,
  onChange,
  disabled,
  prefs,
  onMenu,
}: {
  label: string;
  title: string;
  on: boolean;
  onChange: (on: boolean) => void;
  disabled?: boolean;
  /** Where this toggle's settings live; right-click offers to open them. */
  prefs?: PrefsTarget;
  onMenu?: (e: React.MouseEvent, label: string, target: PrefsTarget) => void;
}) {
  return (
    // A disabled button gets no mouse events, so the right-click is taken one level up.
    <span className="status-toggle-wrap" onContextMenu={prefs && onMenu ? (e) => onMenu(e, label, prefs) : undefined}>
      <button className={`status-toggle${on ? ' on' : ''}`} title={title} aria-pressed={on} disabled={disabled} onClick={() => onChange(!on)}>
        {label}
      </button>
    </span>
  );
}

/**
 * The status bar: snap and grid toggles on the left, the pointer's position on the page (in
 * the page's scale) on the right. It follows the pointer itself so moving the mouse does not
 * re-render the rest of the app.
 */
export function StatusBar({ viewer, rotation: turns, scaleFor, geoRegions, snapContent, onSnapContent, disabled, sync, onSync, onOpenSettings, tool, onSelectTool, arc, placingCallout, chatOpen, onToggleChat }: Props) {
  const prefs = useSettings();
  const online = useOnline();
  const assistantOn = useSyncExternalStore(subscribeAssistant, assistantIsOn, () => false);
  const [cursor, setCursor] = useState<{ pageIndex: number; point: PagePoint } | null>(null);
  const [menu, setMenu] = useState<ContextMenuState | null>(null);

  const openMenu = (e: React.MouseEvent, label: string, target: PrefsTarget) => {
    e.preventDefault();
    // The app's own menu for the bar's blank space must not open as well.
    e.stopPropagation();
    setMenu({ x: e.clientX, y: e.clientY, items: [{ label: `${label} Settings…`, onClick: () => onOpenSettings(target.category, target.tab) }] });
  };
  const at = (category: Category, tab: string) => ({ prefs: { category, tab }, onMenu: openMenu });

  useEffect(() => {
    if (!viewer) return;
    const off = viewer.onCursor(setCursor);
    return () => {
      off();
      setCursor(null);
    };
  }, [viewer]);

  const shortcut = shortcutLabel(`tool.${tool}`);
  const hint = toolHint(tool);
  const scale = cursor ? scaleFor(cursor.pageIndex) : null;
  const size = cursor && viewer ? viewer.pageSize(cursor.pageIndex) : null;
  const onPage = cursor && size && cursor.point[0] >= 0 && cursor.point[1] >= 0 && cursor.point[0] <= size.width && cursor.point[1] <= size.height;
  const coord = (pt: number, axis: 'x' | 'y') => (scale ? formatLength(pt * (axis === 'y' ? (scale.yMetersPerPoint ?? scale.metersPerPoint) : scale.metersPerPoint), scale) : `${pt.toFixed(1)} pt`);
  const geo = onPage ? geoAt(geoRegions(), cursor.pageIndex, cursor.point) : null;

  return (
    <div className="statusbar">
      <div className="status-group">
        {tool !== 'select' && (
          <>
            <button type="button" className="status-toggle on status-tool" title={msg('The active tool. Click (or press Esc) to go back to Select.')} onClick={onSelectTool}>
              {shortcut ? `${toolLabel(tool)} (${shortcut})` : toolLabel(tool)}
            </button>
            {arc && arc !== 'off' && (
              <span className="status-hint" data-testid="arc-hint" title={msg('Esc or Backspace cancels the arc')}>
                {arcHint(arc)}
              </span>
            )}
            {placingCallout && (
              <span className="status-hint" data-testid="cloudplus-hint" title={msg('Esc or right-click cancels')}>
                {msg('Click to place the text box')}
              </span>
            )}
            <span className="status-sep" />
          </>
        )}
        <Toggle label={msg('Grid')} title={msg('Show Grid (Shift+F9)')} on={prefs.showGrid} onChange={(v) => settings.set({ showGrid: v })} disabled={disabled} {...at('general', 'grid')} />
        <Toggle label={msg('Snap Grid')} title={msg('Snap to Grid (Ctrl+Shift+F9)')} on={prefs.snapToGrid} onChange={(v) => settings.set({ snapToGrid: v })} disabled={disabled} {...at('general', 'grid')} />
        <Toggle label={msg('Snap Content')} title={msg('Snap to Content (Ctrl+Shift+F8): drawing lines, ends and intersections')} on={snapContent} onChange={onSnapContent} disabled={disabled} {...at('general', 'grid')} />
        <Toggle label={msg('Snap Markup')} title={msg('Snap to Markup (Ctrl+Shift+F7): corners, sides, centres and vertices of other markups')} on={prefs.snapToMarkup} onChange={(v) => settings.set({ snapToMarkup: v })} disabled={disabled} {...at('general', 'grid')} />
        <Toggle label={msg('Polar')} title={msg('Polar Tracking (Ctrl+Shift+F10): line up at multiples of {angle}° from the last point', { angle: prefs.polarAngle })} on={prefs.polarTracking} onChange={(v) => settings.set({ polarTracking: v })} disabled={disabled} {...at('general', 'grid')} />
        <Toggle label={msg('Track')} title={msg('Object Snap Tracking (Ctrl+Shift+F11): rest on a snap point to pick it up, then line up with it')} on={prefs.objectSnapTracking} onChange={(v) => settings.set({ objectSnapTracking: v })} disabled={disabled} {...at('general', 'grid')} />
        <span className="status-sep" />
        <Toggle label={msg('Rulers')} title={msg('Rulers (Ctrl+R)')} on={prefs.showRulers} onChange={(v) => settings.set({ showRulers: v })} disabled={disabled} {...at('interface', 'display')} />
        <Toggle label={msg('Crosshair')} title={msg('Full-Screen Crosshair')} on={prefs.crosshair} onChange={(v) => settings.set({ crosshair: v })} disabled={disabled} {...at('general', 'options')} />
        <span className="status-sep" />
        <Toggle label={msg('Reuse')} title={msg('Reuse: keep the markup tool active after placing a markup (off: back to Select)')} on={prefs.reuseTool} onChange={(v) => settings.set({ reuseTool: v })} {...at('tools', 'markup')} />
        <Toggle label={msg('Draw to Scale')} title={msg('Draw to Scale: type exact lengths, angles and sizes while drawing, and edit a selected line\'s, rectangle\'s or polyline\'s sizes in the toolbar')} on={prefs.sketchToScale} onChange={(v) => settings.set({ sketchToScale: v })} {...at('tools', 'sketch')} />
        {sync !== undefined && onSync && (
          <Toggle label={msg('Sync')} title={msg('Synchronise the split panes: they pan, zoom and turn pages together (View → Synchronise)')} on={!!sync} onChange={(v) => onSync(v ? 'document' : null)} />
        )}
        {tool !== 'select' && !(arc && arc !== 'off') && !placingCallout && hint && (
          <>
            <span className="status-sep" />
            <span className="status-hint" data-testid="tool-hint" title={hint}>
              {hint}
            </span>
          </>
        )}
      </div>
      <div className="status-group right">
        {desktop() && assistantOn && (
          <button type="button" className="status-toggle on" title={msg('The MCP server can see the open document. File → Preferences → MCP.')} onClick={() => window.dispatchEvent(new Event('nb-assistant-open'))}>
            {msg('Assistant')}
          </button>
        )}
        {!online && (
          <span className="status-offline" role="status" title={msg('No network. Documents, markups and measurements on this device keep working and are saved here; Live Sessions, time stamps and cloud storage wait for the network.')}>
            {msg('Offline')}
          </span>
        )}
        {turns !== 0 && (
          <button className="status-toggle on" title={msg('The view is rotated (View → Rotate View). Click to reset.')} onClick={() => viewer?.rotateView(-turns)}>
            {msg('View {degrees}°', { degrees: turns * 90 })}
          </button>
        )}
        {geo ? (
          <span
            className="status-coords"
            title={msg('Latitude and longitude at the pointer, from the map registered in this PDF ({map}). Right-click the page to copy them.', { map: `${geo.region.name}${geo.region.crs ? `, ${geo.region.crs}` : ''}` })}
          >
            {formatLatLon(geo.lat, geo.lon, prefs.geoFormat)}
          </span>
        ) : (
          <span className="status-coords" title={msg('Pointer position from the page\'s top-left corner, at the page scale')}>
            {onPage ? `X ${coord(cursor.point[0], 'x')}   Y ${coord(cursor.point[1], 'y')}` : ''}
          </span>
        )}
        {onToggleChat && (
          <button
            type="button"
            className={`status-chat${chatOpen ? ' on' : ''}`}
            aria-pressed={!!chatOpen}
            aria-label={msg('Chat')}
            title={chatOpen ? msg('Hide the chat') : msg('Chat with the assistant about your drawings')}
            onClick={onToggleChat}
          >
            <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
              <path fill="currentColor" d="M8 1.2l1.5 3.9 3.9 1.5-3.9 1.5L8 12l-1.5-3.9-3.9-1.5 3.9-1.5zM13 10.5l.7 1.8 1.8.7-1.8.7-.7 1.8-.7-1.8-1.8-.7 1.8-.7z" />
            </svg>
            <span>{msg('Chat')}</span>
          </button>
        )}
      </div>
      {menu && <ContextMenu menu={menu} onClose={() => setMenu(null)} />}
    </div>
  );
}
