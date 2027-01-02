import { useMemo, useState, type MouseEvent } from 'react';
import { msg } from '@nb/i18n';
import { settings, useSettings } from '../settings/settings';
import type { Command, CommandCategory } from '../commands/appCommands';
import { categoryName } from '../i18n/names';
import { addCommand, DEFAULT_QUICK_ACCESS, emptyRibbon, moveGroup, moveItem, MY_COMMANDS_GROUP, orderGroups, quickAccessCustomized, removeCommand, ribbonCustomized, setGroupShown, setTabCommands, setTabShown, groupKey, validSelection, type RibbonLayout } from '../workspace/toolbarLayout';
import { CommandList, stepFor } from './CommandList';
import { ContextMenu, type ContextMenuState } from './ContextMenu';
import { RIBBON_ICONS } from './Ribbon';
import { ShortcutsPanel } from './ShortcutsPanel';

export interface RibbonTabGroups {
  id: string;
  label: string;
  /** The tab's groups in their standard order. */
  groups: { id: string; label: string }[];
}

export type CustomizePage = 'ribbon' | 'quickAccess' | 'keys';

interface Props {
  page: CustomizePage;
  onPage: (page: CustomizePage) => void;
  commands: ReadonlyMap<string, Command>;
  quickAccess: readonly string[];
  showQuickAccess: boolean;
  onQuickAccess: (list: string[]) => void;
  onShowQuickAccess: (show: boolean) => void;
  /** The ribbon's arrangement and tabs; null while the ribbon is not shown. */
  ribbon: RibbonLayout | null;
  ribbonTabs: readonly RibbonTabGroups[] | null;
  onRibbon: (r: RibbonLayout) => void;
  /** A Quick Tools key waiting for a command, on the keyboard page. */
  assignKey?: string;
  onAssigned: (key: string) => void;
  onDownload: (name: string, text: string) => void;
  onClose: () => void;
}

const CATEGORIES: CommandCategory[] = ['File', 'Edit', 'View', 'Document', 'Bulk', 'Tools', 'Window', 'Help'];

/** A command's name as listed: its menu and label. */
const commandName = (c: Command) => `${c.label.replace(/…$/, '')} (${categoryName(c.category)})`;

/** A row of the ribbon tree: a tab, one of its groups, or a command in its My Commands group. */
interface TreeRow {
  key: string;
  tab: string;
  level: 1 | 2 | 3;
  label: string;
  group?: string;
  command?: string;
  shown?: boolean;
}

/**
 * Customize: the ribbon, the Quick Access Toolbar and the keyboard shortcuts, one page each, laid out
 * as Office's Options are (commands to choose from, Add and Remove, what you have now). Changes apply
 * as they are made and are kept in the active profile.
 */
export function CustomizeToolbarsDialog({ page, onPage, commands, quickAccess, showQuickAccess, onQuickAccess, onShowQuickAccess, ribbon, ribbonTabs, onRibbon, assignKey, onAssigned, onDownload, onClose }: Props) {
  const { quickToolsColumn } = useSettings();
  const all = useMemo(() => [...commands.values()].filter((c) => !c.managed).sort((a, b) => a.label.localeCompare(b.label) || a.category.localeCompare(b.category)), [commands]);
  const [from, setFrom] = useState<CommandCategory | ''>('');
  const [filter, setFilter] = useState('');
  const [pickedRaw, setPicked] = useState('');
  const [qatSelRaw, setQatSel] = useState('');
  const [rowSelRaw, setRowSel] = useState('');
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set(['home']));
  const [menu, setMenu] = useState<ContextMenuState | null>(null);
  /** What the keyboard page was opened to find, from a command's right-click menu. */
  const [keyQuery, setKeyQuery] = useState('');

  const name = (id: string) => {
    const c = commands.get(id);
    return c ? commandName(c) : id;
  };
  const needle = filter.trim().toLowerCase();
  const source = all.filter((c) => (!from || c.category === from) && (!needle || commandName(c).toLowerCase().includes(needle))).map((c) => ({ id: c.id, label: commandName(c), icon: RIBBON_ICONS[c.id] }));
  const picked = validSelection(pickedRaw, source.map((c) => c.id));

  const r = ribbon ?? emptyRibbon();
  const mineOf = (tab: string) => r.added[tab] ?? [];
  const groupIdsOf = (t: RibbonTabGroups) => [...t.groups.map((g) => g.id), ...(mineOf(t.id).length ? [MY_COMMANDS_GROUP] : [])];
  const rows: TreeRow[] = (ribbonTabs ?? []).flatMap((t) => {
    const tabRow: TreeRow = { key: t.id, tab: t.id, level: 1, label: t.label, shown: !r.hidden.includes(t.id) };
    if (!open.has(t.id)) return [tabRow];
    return [
      tabRow,
      ...orderGroups(groupIdsOf(t), r.order[t.id]).flatMap((id): TreeRow[] => {
        const mine = id === MY_COMMANDS_GROUP;
        const group: TreeRow = { key: groupKey(t.id, id), tab: t.id, level: 2, group: id, label: mine ? msg('My Commands') : (t.groups.find((g) => g.id === id)?.label ?? id), shown: !r.hidden.includes(groupKey(t.id, id)) };
        if (!mine) return [group];
        return [group, ...mineOf(t.id).map((cmd): TreeRow => ({ key: `${group.key}/${cmd}`, tab: t.id, level: 3, group: id, command: cmd, label: name(cmd) }))];
      }),
    ];
  });
  // The first tab is selected to start with, so Add works as soon as a command is picked.
  const row = rows.find((x) => x.key === rowSelRaw) ?? rows[0];

  const setShown = (x: TreeRow, shown: boolean) => {
    if (x.level === 1) {
      // Home stays: the ribbon needs a tab to show.
      if (x.tab !== 'home') onRibbon(setTabShown(r, x.tab, shown));
    } else if (x.group) onRibbon(setGroupShown(r, x.tab, x.group, shown));
  };
  const toggleOpen = (tab: string, to = !open.has(tab)) => {
    const next = new Set(open);
    if (to) next.add(tab);
    else next.delete(tab);
    setOpen(next);
  };

  const addToRibbon = (id: string) => {
    if (!row || !id) return;
    onRibbon(setTabCommands(r, row.tab, addCommand(mineOf(row.tab), id)));
    toggleOpen(row.tab, true);
    setRowSel(`${groupKey(row.tab, MY_COMMANDS_GROUP)}/${id}`);
  };
  const removeFromRibbon = () => {
    if (!row?.command) return;
    onRibbon(setTabCommands(r, row.tab, removeCommand(mineOf(row.tab), row.command)));
    setRowSel(row.tab);
  };
  /** Where the selected row can move: a command within My Commands, a group along its tab. */
  const moveList = () => {
    if (!row?.group) return null;
    if (row.command) return { list: mineOf(row.tab), id: row.command };
    const t = ribbonTabs?.find((x) => x.id === row.tab);
    return t ? { list: orderGroups(groupIdsOf(t), r.order[t.id]), id: row.group } : null;
  };
  const moving = moveList();
  const canMove = (delta: number) => !!moving && moving.list[moving.list.indexOf(moving.id) + delta] !== undefined;
  const move = (delta: number) => {
    if (!row || !moving) return;
    if (row.command) onRibbon(setTabCommands(r, row.tab, moveItem(moving.list, moving.id, delta)));
    else onRibbon(moveGroup(r, row.tab, moving.list, moving.id, delta));
  };

  const qatSel = validSelection(qatSelRaw, quickAccess);
  const addToQat = (id: string) => {
    if (!id) return;
    onQuickAccess(addCommand(quickAccess, id));
    setQatSel(id);
  };

  const commandMenu = (e: MouseEvent, id: string) => {
    e.preventDefault();
    e.stopPropagation();
    setMenu({
      x: e.clientX,
      y: e.clientY,
      items: [
        { label: msg('Add to Quick Access'), disabled: quickAccess.includes(id), onClick: () => addToQat(id) },
        ...(ribbonTabs && row ? [{ label: msg('Add to My Commands'), disabled: mineOf(row.tab).includes(id), onClick: () => addToRibbon(id) }] : []),
        {
          label: msg('Set a Keyboard Shortcut…'),
          onClick: () => {
            setKeyQuery(commands.get(id)?.label ?? '');
            onPage('keys');
          },
        },
      ],
    });
  };

  const choose = (add: (id: string) => void) => (
    <div className="ct-column">
      <label className="ct-head">
        {msg('Choose commands from')}
        <select value={from} onChange={(e) => setFrom(e.target.value as CommandCategory | '')}>
          <option value="">{msg('All Commands')}</option>
          {CATEGORIES.map((c) => (
            <option key={c} value={c}>
              {categoryName(c)}
            </option>
          ))}
        </select>
      </label>
      <input type="search" value={filter} onChange={(e) => setFilter(e.target.value)} aria-label={msg('Find a command')} placeholder={msg('Find a command')} />
      <CommandList label={msg('Commands')} rows={source} selected={picked} onSelect={setPicked} onActivate={add} onContextMenu={commandMenu} />
    </div>
  );
  const addRemove = (add: () => void, canAdd: boolean, remove: () => void, canRemove: boolean) => (
    <div className="ct-buttons">
      <button type="button" className="btn small" disabled={!canAdd} onClick={add}>
        {msg('Add >>')}
      </button>
      <button type="button" className="btn small" disabled={!canRemove} onClick={remove}>
        {msg('<< Remove')}
      </button>
    </div>
  );
  const upDown = (up: () => void, canUp: boolean, down: () => void, canDown: boolean) => (
    <div className="ct-buttons">
      <button type="button" className="btn small" aria-label={msg('Move Up')} title={msg('Move Up')} disabled={!canUp} onClick={up}>
        ▲
      </button>
      <button type="button" className="btn small" aria-label={msg('Move Down')} title={msg('Move Down')} disabled={!canDown} onClick={down}>
        ▼
      </button>
    </div>
  );

  const ribbonPage = (
    <>
      {ribbonTabs ? (
        <div className="ct-transfer">
          {choose(addToRibbon)}
          {addRemove(() => addToRibbon(picked), !!picked && !!row && !mineOf(row.tab).includes(picked), removeFromRibbon, !!row?.command)}
          <div className="ct-column">
            <span className="ct-head">{msg('Customize the ribbon')}</span>
            <div
              className="ct-list ct-tree"
              role="tree"
              aria-label={msg('Ribbon tabs and groups')}
              onKeyDown={(e) => {
                if (!row) return;
                const at = rows.indexOf(row);
                const next = stepFor(e.key, at, rows.length);
                if (next !== null) {
                  const to = rows[next]!;
                  setRowSel(to.key);
                  e.currentTarget.querySelector<HTMLElement>(`[data-row="${CSS.escape(to.key)}"]`)?.focus();
                } else if (e.key === ' ') setShown(row, !row.shown);
                else if (e.key === 'ArrowRight' && row.level === 1) toggleOpen(row.tab, true);
                else if (e.key === 'ArrowLeft' && row.level === 1) toggleOpen(row.tab, false);
                else return;
                e.preventDefault();
              }}
            >
              {rows.map((x) => (
                <div
                  key={x.key}
                  data-row={x.key}
                  className={`ct-item level-${x.level}`}
                  role="treeitem"
                  aria-level={x.level}
                  aria-selected={x === row}
                  aria-checked={x.shown}
                  aria-expanded={x.level === 1 ? open.has(x.tab) : undefined}
                  tabIndex={x === row ? 0 : -1}
                  onClick={() => setRowSel(x.key)}
                  onDoubleClick={() => x.level === 1 && toggleOpen(x.tab)}
                >
                  {x.level === 1 && (
                    <span
                      className="ct-twist"
                      aria-hidden="true"
                      onClick={(e) => {
                        e.stopPropagation();
                        toggleOpen(x.tab);
                      }}
                    >
                      {open.has(x.tab) ? '▾' : '▸'}
                    </span>
                  )}
                  {x.level < 3 && (
                    <span
                      className={`ct-check${x.shown ? ' on' : ''}${x.key === 'home' ? ' fixed' : ''}`}
                      aria-hidden="true"
                      onClick={(e) => {
                        e.stopPropagation();
                        setRowSel(x.key);
                        setShown(x, !x.shown);
                      }}
                    >
                      {x.shown ? '✓' : ''}
                    </span>
                  )}
                  <span className="ct-name">{x.label}</span>
                </div>
              ))}
            </div>
            <button type="button" className="btn small" disabled={!ribbonCustomized(r) && quickToolsColumn} onClick={() => { onRibbon(emptyRibbon()); settings.set({ quickToolsColumn: true }); }}>
              {msg('Reset Ribbon')}
            </button>
          </div>
          {upDown(() => move(-1), canMove(-1), () => move(1), canMove(1))}
        </div>
      ) : (
        <p className="pref-hint">{msg('The ribbon’s groups are arranged here while the ribbon is shown (Window › Toolbar Display).')}</p>
      )}
      <label className="ct-check-field" title={msg('A column of tools beside the page: press ` or 1 to 0 to use them')}>
        <input type="checkbox" checked={quickToolsColumn} onChange={(e) => settings.set({ quickToolsColumn: e.target.checked })} />
        {msg('Quick Tools')}
      </label>
    </>
  );

  const quickAccessPage = (
    <>
      <div className="ct-transfer">
        {choose(addToQat)}
        {addRemove(
          () => addToQat(picked),
          !!picked && !quickAccess.includes(picked),
          () => onQuickAccess(removeCommand(quickAccess, qatSel)),
          !!qatSel,
        )}
        <div className="ct-column">
          <span className="ct-head">{msg('Customize the Quick Access Toolbar')}</span>
          <CommandList
            label={msg('Quick Access Toolbar commands')}
            rows={quickAccess.map((id) => ({ id, label: name(id), icon: RIBBON_ICONS[id] }))}
            selected={qatSel}
            onSelect={setQatSel}
            onActivate={(id) => onQuickAccess(removeCommand(quickAccess, id))}
          />
          <button type="button" className="btn small" disabled={!quickAccessCustomized(quickAccess)} onClick={() => onQuickAccess([...DEFAULT_QUICK_ACCESS])}>
            {msg('Reset Quick Access')}
          </button>
        </div>
        {upDown(
          () => onQuickAccess(moveItem(quickAccess, qatSel, -1)),
          quickAccess.indexOf(qatSel) > 0,
          () => onQuickAccess(moveItem(quickAccess, qatSel, 1)),
          !!qatSel && quickAccess.indexOf(qatSel) < quickAccess.length - 1,
        )}
      </div>
      <label className="ct-check-field">
        <input type="checkbox" checked={showQuickAccess} onChange={(e) => onShowQuickAccess(e.target.checked)} />
        {msg('Show the Quick Access Toolbar')}
      </label>
    </>
  );

  const pages: { id: CustomizePage; label: string }[] = [
    { id: 'ribbon', label: msg('Customize Ribbon') },
    { id: 'quickAccess', label: msg('Quick Access Toolbar') },
    { id: 'keys', label: msg('Keyboard Shortcuts') },
  ];

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div
        className="modal customize-toolbars"
        role="dialog"
        aria-modal="true"
        aria-label={page === 'keys' ? msg('Keyboard shortcuts') : msg('Customize Toolbars')}
        onMouseDown={(e) => e.stopPropagation()}
        onContextMenu={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key !== 'Escape') return;
          if (menu) setMenu(null);
          else onClose();
        }}
      >
        <h3>{msg('Customize')}</h3>
        <div className="ct-body">
          <div className="ct-nav" role="tablist" aria-orientation="vertical" aria-label={msg('Customize')}>
            {pages.map((p) => (
              <button
                key={p.id}
                type="button"
                role="tab"
                aria-selected={page === p.id}
                onClick={() => {
                  setKeyQuery('');
                  onPage(p.id);
                }}
              >
                {p.label}
              </button>
            ))}
          </div>
          <div className="ct-page" role="tabpanel">
            {page === 'ribbon' && ribbonPage}
            {page === 'quickAccess' && quickAccessPage}
            {page === 'keys' && <ShortcutsPanel commands={[...commands.values()]} initialQuery={keyQuery} assignKey={assignKey} onAssigned={onAssigned} onDownload={onDownload} />}
          </div>
        </div>
        <div className="actions">
          <span className="pref-hint">{msg('Kept with the profile: switching profile brings its own toolbars.')}</span>
          <span className="spacer" />
          <button type="button" className="btn primary" onClick={onClose} autoFocus>
            {msg('Done')}
          </button>
        </div>
      </div>
      {menu && (
        <div onMouseDown={(e) => e.stopPropagation()}>
          <ContextMenu menu={menu} onClose={() => setMenu(null)} />
        </div>
      )}
    </div>
  );
}
