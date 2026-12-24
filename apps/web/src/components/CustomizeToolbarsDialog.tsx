import { useMemo, useState } from 'react';
import { msg } from '@nb/i18n';
import { settings, useSettings } from '../settings/settings';
import type { Command } from '../commands/appCommands';
import { addCommand, DEFAULT_QUICK_ACCESS, emptyRibbon, moveGroup, moveItem, MY_COMMANDS_GROUP, orderGroups, quickAccessCustomized, removeCommand, ribbonCustomized, setGroupShown, setTabCommands, groupKey, validSelection, type RibbonLayout } from '../workspace/toolbarLayout';

export interface RibbonTabGroups {
  id: string;
  label: string;
  /** The tab's groups in their standard order. */
  groups: { id: string; label: string }[];
}

interface Props {
  commands: ReadonlyMap<string, Command>;
  quickAccess: readonly string[];
  showQuickAccess: boolean;
  onQuickAccess: (list: string[]) => void;
  onShowQuickAccess: (show: boolean) => void;
  /** The ribbon's arrangement and tabs; null while the simplified toolbar is shown. */
  ribbon: RibbonLayout | null;
  ribbonTabs: readonly RibbonTabGroups[] | null;
  onRibbon: (r: RibbonLayout) => void;
  onClose: () => void;
}

/** A command's name as listed: its menu and label. */
const commandName = (c: Command) => `${c.label.replace(/…$/, '')} (${c.category})`;

/**
 * Window › Customize Toolbars: which commands the Quick Access Toolbar holds and in what order, and
 * for each ribbon tab which groups show, their order, and commands added to its My Commands group.
 * Everything is kept in the active profile. Lists and buttons only, so it all works from the keyboard.
 */
export function CustomizeToolbarsDialog({ commands, quickAccess, showQuickAccess, onQuickAccess, onShowQuickAccess, ribbon, ribbonTabs, onRibbon, onClose }: Props) {
  const { quickToolsColumn } = useSettings();
  const all = useMemo(() => [...commands.values()].filter((c) => !c.managed).sort((a, b) => a.category.localeCompare(b.category) || a.label.localeCompare(b.label)), [commands]);
  const [filter, setFilter] = useState('');
  const [picked, setPicked] = useState<string>('');
  const [qatSelRaw, setQatSel] = useState<string>('');
  const [tabId, setTabId] = useState<string>(ribbonTabs?.[0]?.id ?? '');
  const [groupSelRaw, setGroupSel] = useState<string>('');
  const [mineSelRaw, setMineSel] = useState<string>('');
  const shown = all.filter((c) => !filter.trim() || commandName(c).toLowerCase().includes(filter.trim().toLowerCase()));
  const name = (id: string) => {
    const c = commands.get(id);
    return c ? commandName(c) : id;
  };
  const tab = ribbonTabs?.find((t) => t.id === tabId) ?? ribbonTabs?.[0] ?? null;
  const r = ribbon ?? emptyRibbon();
  const mine = tab ? (r.added[tab.id] ?? []) : [];
  // The tab's groups as shown, with My Commands where it is placed once it has commands.
  const groupIds = tab ? [...tab.groups.map((g) => g.id), ...(mine.length ? [MY_COMMANDS_GROUP] : [])] : [];
  const hiddenGroup = (id: string) => !!tab && r.hidden.includes(groupKey(tab.id, id));
  const groups = orderGroups(groupIds, tab ? r.order[tab.id] : undefined).map((id) => ({ id, label: id === MY_COMMANDS_GROUP ? msg('My Commands') : (tab?.groups.find((g) => g.id === id)?.label ?? id) }));

  // A selection only counts while its item is in the list shown: changing tab, resetting or removing leaves none.
  const qatSel = validSelection(qatSelRaw, quickAccess);
  const groupSel = validSelection(groupSelRaw, groups.map((g) => g.id));
  const mineSel = validSelection(mineSelRaw, mine);

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div
        className="modal customize-toolbars"
        role="dialog"
        aria-modal="true"
        aria-label={msg('Customize Toolbars')}
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === 'Escape') onClose();
        }}
      >
        <h3>{msg('Customize Toolbars')}</h3>
        <p>{msg('Kept with the profile: switching profile brings its own toolbars.')}</p>
        <div className="ct-commands">
          <label className="field">
            {msg('Find a command')}
            <input type="search" value={filter} onChange={(e) => setFilter(e.target.value)} placeholder={msg('Type part of its name')} />
          </label>
          <select className="ct-list" size={8} aria-label={msg('Commands')} value={picked} onChange={(e) => setPicked(e.target.value)}>
            {shown.map((c) => (
              <option key={c.id} value={c.id}>
                {commandName(c)}
              </option>
            ))}
          </select>
        </div>

        <fieldset>
          <legend>{msg('Quick Access Toolbar')}</legend>
          <label className="field">
            <input type="checkbox" checked={showQuickAccess} onChange={(e) => onShowQuickAccess(e.target.checked)} />
            {msg('Show the Quick Access Toolbar')}
          </label>
          <div className="ct-row">
            <select className="ct-list" size={6} aria-label={msg('Quick Access Toolbar commands')} value={qatSel} onChange={(e) => setQatSel(e.target.value)}>
              {quickAccess.map((id) => (
                <option key={id} value={id}>
                  {name(id)}
                </option>
              ))}
            </select>
            <div className="ct-buttons">
              <button type="button" className="btn small" disabled={!picked || quickAccess.includes(picked)} onClick={() => onQuickAccess(addCommand(quickAccess, picked))}>
                {msg('Add to Quick Access')}
              </button>
              <button type="button" className="btn small" disabled={!qatSel || quickAccess.indexOf(qatSel) <= 0} onClick={() => onQuickAccess(moveItem(quickAccess, qatSel, -1))}>
                {msg('Move Up')}
              </button>
              <button type="button" className="btn small" disabled={!qatSel || quickAccess.indexOf(qatSel) === quickAccess.length - 1} onClick={() => onQuickAccess(moveItem(quickAccess, qatSel, 1))}>
                {msg('Move Down')}
              </button>
              <button
                type="button"
                className="btn small"
                disabled={!qatSel || !quickAccess.includes(qatSel)}
                onClick={() => {
                  onQuickAccess(removeCommand(quickAccess, qatSel));
                  setQatSel('');
                }}
              >
                {msg('Remove')}
              </button>
              <button type="button" className="btn small" disabled={!quickAccessCustomized(quickAccess)} onClick={() => onQuickAccess([...DEFAULT_QUICK_ACCESS])}>
                {msg('Reset Quick Access')}
              </button>
            </div>
          </div>
        </fieldset>

        {ribbonTabs && tab ? (
          <fieldset>
            <legend>{msg('Ribbon')}</legend>
            <label className="field">
              {msg('Tab')}
              <select value={tab.id} onChange={(e) => setTabId(e.target.value)}>
                {ribbonTabs.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.label}
                  </option>
                ))}
              </select>
            </label>
            <div className="ct-row">
              <select className="ct-list" size={8} aria-label={msg('Groups on this tab')} value={groupSel} onChange={(e) => setGroupSel(e.target.value)}>
                {groups.map((g) => (
                  <option key={g.id} value={g.id}>
                    {hiddenGroup(g.id) ? msg('{group} (hidden)', { group: g.label }) : g.label}
                  </option>
                ))}
              </select>
              <div className="ct-buttons">
                <button type="button" className="btn small" disabled={!groupSel} onClick={() => onRibbon(setGroupShown(r, tab.id, groupSel, hiddenGroup(groupSel)))}>
                  {groupSel && hiddenGroup(groupSel) ? msg('Show Group') : msg('Hide Group')}
                </button>
                <button type="button" className="btn small" aria-label={msg('Move the group left')} disabled={!groupSel || groups[0]?.id === groupSel} onClick={() => onRibbon(moveGroup(r, tab.id, groupIds, groupSel, -1))}>
                  {msg('Move Left')}
                </button>
                <button type="button" className="btn small" aria-label={msg('Move the group right')} disabled={!groupSel || groups.at(-1)?.id === groupSel} onClick={() => onRibbon(moveGroup(r, tab.id, groupIds, groupSel, 1))}>
                  {msg('Move Right')}
                </button>
              </div>
            </div>
            <div className="ct-row">
              <select className="ct-list" size={4} aria-label={msg('My Commands on this tab')} value={mineSel} onChange={(e) => setMineSel(e.target.value)}>
                {mine.map((id) => (
                  <option key={id} value={id}>
                    {name(id)}
                  </option>
                ))}
              </select>
              <div className="ct-buttons">
                <button type="button" className="btn small" disabled={!picked || mine.includes(picked)} onClick={() => onRibbon(setTabCommands(r, tab.id, addCommand(mine, picked)))}>
                  {msg('Add to My Commands')}
                </button>
                <button type="button" className="btn small" disabled={!mineSel || mine.indexOf(mineSel) <= 0} onClick={() => onRibbon(setTabCommands(r, tab.id, moveItem(mine, mineSel, -1)))}>
                  {msg('Move Up')}
                </button>
                <button type="button" className="btn small" disabled={!mineSel || mine.indexOf(mineSel) === mine.length - 1} onClick={() => onRibbon(setTabCommands(r, tab.id, moveItem(mine, mineSel, 1)))}>
                  {msg('Move Down')}
                </button>
                <button
                  type="button"
                  className="btn small"
                  disabled={!mineSel || !mine.includes(mineSel)}
                  onClick={() => {
                    onRibbon(setTabCommands(r, tab.id, removeCommand(mine, mineSel)));
                    setMineSel('');
                  }}
                >
                  {msg('Remove')}
                </button>
              </div>
            </div>
            <button type="button" className="btn small" disabled={!ribbonCustomized(r) && quickToolsColumn} onClick={() => { onRibbon(emptyRibbon()); settings.set({ quickToolsColumn: true }); }}>
              {msg('Reset Ribbon')}
            </button>
          </fieldset>
        ) : (
          <p className="pref-hint">{msg('The ribbon’s groups are arranged here while the ribbon is shown (Window › Toolbar Display).')}</p>
        )}

        <fieldset>
          <legend>{msg('Beside the page')}</legend>
          <label className="field" title={msg('A column of tools beside the page: press ` or 1 to 0 to use them')}>
            <input type="checkbox" checked={quickToolsColumn} onChange={(e) => settings.set({ quickToolsColumn: e.target.checked })} />
            {msg('Quick Tools')}
          </label>
        </fieldset>

        <div className="actions">
          <button type="button" className="btn primary" onClick={onClose} autoFocus>
            {msg('Done')}
          </button>
        </div>
      </div>
    </div>
  );
}
