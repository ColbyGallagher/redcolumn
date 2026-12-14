import { msg } from '@nb/i18n';
import { useCallback, useEffect, useRef, useState, type DragEvent, type MouseEvent as ReactMouseEvent } from 'react';
import { isMeshFile, isModelFile } from '../model3d/files';
import { splitMiddleLabel } from '../documents/tabLabel';
import { drawingSets } from '../storage/sets';
import {
  canReparentGroup,
  childGroupsOf,
  collectGroupFileIds,
  fileGroups,
  flattenGroupsInOrder,
  groupPath,
  useFileGroups,
  type FileGroup,
} from '../storage/fileGroups';
import type { StoredFile } from '../storage/fileStore';
import { InlineName } from './InlineName';
import { ContextMenu, type ContextMenuState, type MenuEntry } from './ContextMenu';
import { usePersistedState } from '../workspace/layoutPrefs';

export interface OpenFileEntry {
  id: string;
  file: StoredFile;
  active: boolean;
  dirty: boolean;
}

interface Props {
  /** Every document on the device: groups and a filter look through all of them. */
  files: StoredFile[];
  /** Currently open tabs in tab order, shown in the Open Files section above groups and Recents. */
  openFiles?: OpenFileEntry[];
  /** Activates an already-open tab when clicked in Open Files. */
  onSelectOpen?: (id: string) => void;
  /** Closes an open tab from the Open Files section. */
  onCloseOpen?: (id: string) => void;
  /** Reorders an open tab when dragged onto another item in Open Files. */
  onReorderOpen?: (fromId: string, toId: string) => void;
  /** Right-click menu for an open file row. */
  openFileMenu?: (id: string) => MenuEntry[];
  /** The recent files list (Preferences › Recent Files); all of `files` when not given. */
  recents?: StoredFile[];
  /** Clear Recents: empties the list (the files stay on the device). */
  onClearRecents?: () => void;
  activeHash: string | null;
  onOpen: (file: StoredFile) => void;
  onRemove: (file: StoredFile) => void;
  /**
   * The right-click menu for a file; `groupEntries` are the File Access group actions to include.
   * Without it a basic menu is shown.
   */
  fileMenu?: (file: StoredFile, groupEntries: MenuEntry[]) => MenuEntry[];
  /** A file to scroll to and flash (a tab's Show in File Access). */
  reveal?: { id: string; token: number } | null;
}

const DRAG_TYPE = 'application/x-nb-file';
const GROUP_DRAG_TYPE = 'application/x-nb-group';
const OPEN_TAB_DRAG = 'application/x-nb-open-tab';

function SubgroupIcon() {
  return (
    <svg className="group-icon subgroup-icon" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M1.5 4.5a1 1 0 0 1 1-1h3.2l1.4 1.5h6.4a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1z" />
    </svg>
  );
}

function formatSize(bytes: number) {
  return bytes > 1e6 ? `${(bytes / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1e3))} KB`;
}

function MiddleName({ name }: { name: string }) {
  const parts = splitMiddleLabel(name, 12);
  if (!parts) return <span className="name">{name}</span>;
  return (
    <span className="name cut-middle">
      <span>{parts[0]}</span>
      <span>{parts[1]}</span>
    </span>
  );
}

/**
 * File Access: documents stored on this device (available offline), as Recents plus the user's
 * own groups for quick access. Drag a file onto a group, or right-click it.
 */
export function Library({
  files,
  openFiles,
  onSelectOpen,
  onCloseOpen,
  onReorderOpen,
  openFileMenu,
  recents: recentList = files,
  onClearRecents,
  activeHash,
  onOpen,
  onRemove,
  fileMenu: appMenu,
  reveal,
}: Props) {
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!reveal) return;
    const el = root.current?.querySelector<HTMLElement>(`[data-id="${CSS.escape(reveal.id)}"]`);
    if (!el) return;
    el.scrollIntoView({ block: 'nearest' });
    el.classList.remove('flash');
    void el.offsetWidth;
    el.classList.add('flash');
  }, [reveal]);
  const groups = useFileGroups();
  const [menu, setMenu] = useState<ContextMenuState | null>(null);
  const [naming, setNaming] = useState<{ id: string | 'new'; fileId?: string; parentId?: string } | null>(null);
  const [dropOn, setDropOn] = useState<string | null>(null);
  const [dragGroupId, setDragGroupId] = useState<string | null>(null);
  const [dragOpenId, setDragOpenId] = useState<string | null>(null);
  const [dropOpenId, setDropOpenId] = useState<string | null>(null);
  const [openFilesOpen, setOpenFilesOpen] = usePersistedState('nb.library.openFilesOpen', true, (v): v is boolean => typeof v === 'boolean');
  const [recentsOpen, setRecentsOpen] = usePersistedState('nb.library.recentsOpen', true, (v): v is boolean => typeof v === 'boolean');
  const [query, setQuery] = useState('');
  const closeMenu = useCallback(() => setMenu(null), []);

  const byId = new Map(files.map((f) => [f.id, f]));
  const q = query.trim().toLowerCase();
  const matches = (f: StoredFile) => !q || f.name.toLowerCase().includes(q);
  const orderedGroups = flattenGroupsInOrder(groups);

  const confirmRemove = (f: StoredFile) => {
    if (!confirm(msg('Remove "{name}" from this device? Its markups are kept and return if you open it again.', { name: f.name }))) return;
    fileGroups.forget(f.id);
    drawingSets.forget(f.id);
    onRemove(f);
  };

  const fileMenu = (e: ReactMouseEvent, f: StoredFile, group?: FileGroup) => {
    e.preventDefault();
    const addTo: MenuEntry[] = [
      ...orderedGroups.map(({ group: g }) => ({
        label: groupPath(groups, g.id),
        checked: g.fileIds.includes(f.id),
        disabled: g.fileIds.includes(f.id),
        onClick: () => fileGroups.add(g.id, f.id),
      })),
      ...(orderedGroups.length ? [{ sep: true } as const] : []),
      { label: msg('New Group…'), onClick: () => setNaming({ id: 'new', fileId: f.id }) },
    ];
    const groupEntries: MenuEntry[] = [
      { label: msg('Add to Group'), items: addTo },
      ...(group ? [{ label: msg('Remove from "{name}"', { name: group.name }), onClick: () => fileGroups.removeFile(group.id, f.id) }] : []),
    ];
    setMenu({
      x: e.clientX,
      y: e.clientY,
      items: appMenu
        ? appMenu(f, groupEntries)
        : [{ label: msg('Open'), onClick: () => onOpen(f) }, { sep: true }, ...groupEntries, { sep: true }, { label: msg('Remove from Device…'), danger: true, onClick: () => confirmRemove(f) }],
    });
  };

  const groupMenu = (e: ReactMouseEvent, g: FileGroup, siblingIndex: number, siblingCount: number) => {
    e.preventDefault();
    e.stopPropagation();
    const members = collectGroupFileIds(groups, g.id)
      .map((id) => byId.get(id))
      .filter((f): f is StoredFile => !!f);
    const children = childGroupsOf(groups, g.id);
    const reparentTargets: MenuEntry[] = [
      ...(g.parentId ? [{ label: msg('Top Level'), onClick: () => fileGroups.reparent(g.id, undefined) }] : []),
      ...(g.parentId && orderedGroups.some(({ group: target }) => canReparentGroup(groups, g.id, target.id)) ? [{ sep: true } as const] : []),
      ...orderedGroups
        .filter(({ group: target }) => canReparentGroup(groups, g.id, target.id))
        .map(({ group: target }) => ({
          label: groupPath(groups, target.id),
          onClick: () => fileGroups.reparent(g.id, target.id),
        })),
    ];
    setMenu({
      x: e.clientX,
      y: e.clientY,
      items: [
        { label: msg('Open All ({count})', { count: members.length }), disabled: !members.length, onClick: () => members.forEach(onOpen) },
        { sep: true },
        {
          label: msg('New Sub-Group…'),
          onClick: () => {
            fileGroups.expand(g.id);
            setNaming({ id: 'new', parentId: g.id });
          },
        },
        { label: msg('Rename'), onClick: () => setNaming({ id: g.id }) },
        { label: msg('Move Up'), disabled: siblingIndex === 0, onClick: () => fileGroups.move(g.id, -1) },
        { label: msg('Move Down'), disabled: siblingIndex === siblingCount - 1, onClick: () => fileGroups.move(g.id, 1) },
        ...(reparentTargets.length ? [{ label: msg('Move to Group'), items: reparentTargets }] : []),
        { sep: true },
        {
          label: msg('Delete Group'),
          danger: true,
          onClick: () => {
            const prompt = children.length
              ? msg('Delete the group "{name}" and its sub-groups? The documents stay on this device.', { name: g.name })
              : msg('Delete the group "{name}"? The documents stay on this device.', { name: g.name });
            if (confirm(prompt)) fileGroups.remove(g.id);
          },
        },
      ],
    });
  };

  const dropProps = (target: string, onDrop: (fileId: string) => void) => ({
    onDragOver: (e: DragEvent) => {
      if (!e.dataTransfer.types.includes(DRAG_TYPE)) return;
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = 'copy';
      setDropOn(target);
    },
    onDragLeave: (e: DragEvent) => {
      e.stopPropagation();
      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropOn((d) => (d === target ? null : d));
    },
    onDrop: (e: DragEvent) => {
      const id = e.dataTransfer.getData(DRAG_TYPE);
      setDropOn(null);
      if (id) {
        e.preventDefault();
        e.stopPropagation();
        onDrop(id);
      }
    },
  });

  const groupDropProps = (targetId: string) => ({
    onDragOver: (e: DragEvent) => {
      if (e.dataTransfer.types.includes(DRAG_TYPE)) {
        e.preventDefault();
        e.stopPropagation();
        e.dataTransfer.dropEffect = 'copy';
        setDropOn(targetId);
      } else if (e.dataTransfer.types.includes(GROUP_DRAG_TYPE) && dragGroupId && canReparentGroup(groups, dragGroupId, targetId)) {
        e.preventDefault();
        e.stopPropagation();
        e.dataTransfer.dropEffect = 'move';
        setDropOn(targetId);
      }
    },
    onDragLeave: (e: DragEvent) => {
      e.stopPropagation();
      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropOn((d) => (d === targetId ? null : d));
    },
    onDrop: (e: DragEvent) => {
      const fileId = e.dataTransfer.getData(DRAG_TYPE);
      const movedGroupId = e.dataTransfer.getData(GROUP_DRAG_TYPE);
      setDropOn(null);
      setDragGroupId(null);
      if (fileId) {
        e.preventDefault();
        e.stopPropagation();
        fileGroups.add(targetId, fileId);
      } else if (movedGroupId && canReparentGroup(groups, movedGroupId, targetId)) {
        e.preventDefault();
        e.stopPropagation();
        fileGroups.reparent(movedGroupId, targetId);
      }
    },
  });

  const row = (f: StoredFile, group?: FileGroup) => (
    <li
      key={f.id}
      data-id={f.id}
      className={f.hash === activeHash ? 'active' : ''}
      draggable
      onDragStart={(e) => {
        e.dataTransfer.setData(DRAG_TYPE, f.id);
        e.dataTransfer.effectAllowed = 'copy';
      }}
      onContextMenu={(e) => fileMenu(e, f, group)}
    >
      <button className="file" onClick={() => onOpen(f)} title={f.name}>
        <span className={`file-icon${isModelFile(f) ? ' model' : ''}`} aria-hidden="true">
          {isMeshFile(f) ? msg('3D') : isModelFile(f) ? msg('IFC') : msg('PDF')}
        </span>
        <span className="file-text">
          <MiddleName name={f.name} />
          <span className="meta">
            {formatSize(f.size)} · {new Date(f.lastOpenedAt).toLocaleDateString()}
          </span>
        </span>
      </button>
      <button className="icon" title={msg('More…')} onClick={(e) => fileMenu(e, f, group)}>
        ⋯
      </button>
    </li>
  );

  const finishNaming = (name: string | null) => {
    const n = naming;
    setNaming(null);
    if (!n || !name) return;
    if (n.id === 'new') fileGroups.create(name, n.fileId ? [n.fileId] : [], n.parentId);
    else fileGroups.rename(n.id, name);
  };

  const renderGroup = (g: FileGroup, siblingIndex: number, siblingCount: number, depth: number) => {
    const directMembers = g.fileIds.map((id) => byId.get(id)).filter((f): f is StoredFile => !!f);
    const totalCount = collectGroupFileIds(groups, g.id).filter((id) => byId.has(id)).length;
    const shown = directMembers.filter(matches);
    const children = childGroupsOf(groups, g.id);
    const creatingChild = naming?.id === 'new' && naming.parentId === g.id;
    const isSub = depth > 0;
    return (
      <section
        key={g.id}
        data-group-id={g.id}
        className={`file-group${isSub ? ' file-subgroup' : ''}${dropOn === g.id ? ' drop' : ''}${dragGroupId === g.id ? ' dragging' : ''}`}
        {...groupDropProps(g.id)}
      >
        {naming?.id === g.id ? (
          <div className="group-head">
            <InlineName initial={g.name} placeholder={isSub ? msg('Sub-group name') : msg('Group name')} onDone={finishNaming} />
          </div>
        ) : (
          <div
            className="group-head"
            draggable
            onDragStart={(e) => {
              e.stopPropagation();
              e.dataTransfer.setData(GROUP_DRAG_TYPE, g.id);
              e.dataTransfer.effectAllowed = 'move';
              setDragGroupId(g.id);
            }}
            onDragEnd={() => {
              setDragGroupId(null);
              setDropOn(null);
            }}
            onContextMenu={(e) => groupMenu(e, g, siblingIndex, siblingCount)}
          >
            <button className="group-toggle" aria-expanded={!g.collapsed} onClick={() => fileGroups.toggle(g.id)}>
              <span className="caret">{g.collapsed ? '▸' : '▾'}</span>
              {isSub ? (
                <SubgroupIcon />
              ) : (
                <span className="group-icon" aria-hidden="true">
                  ★
                </span>
              )}
              <span className="group-name">{g.name}</span>
              <span className="count">{totalCount}</span>
            </button>
            <button className="icon" title={msg('Group options')} onClick={(e) => groupMenu(e, g, siblingIndex, siblingCount)}>
              ⋯
            </button>
          </div>
        )}
        {!g.collapsed && (
          <div className={isSub ? 'group-body subgroup-body' : 'group-body'}>
            {children.map((child, ci) => renderGroup(child, ci, children.length, depth + 1))}
            {creatingChild && (
              <section className="file-group file-subgroup">
                <div className="group-head">
                  <InlineName initial="" placeholder={msg('Sub-group name')} onDone={finishNaming} />
                </div>
              </section>
            )}
            {(shown.length > 0 || (!directMembers.length && !children.length && !creatingChild)) && (
              <ul>
                {shown.map((f) => row(f, g))}
                {!directMembers.length && !children.length && !creatingChild && (
                  <li className="group-empty">{msg('Drag files here, or right-click a file → Add to Group.')}</li>
                )}
              </ul>
            )}
          </div>
        )}
      </section>
    );
  };

  const topGroups = childGroupsOf(groups, undefined);

  const recentsMenu = (e: ReactMouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setMenu({ x: e.clientX, y: e.clientY, items: [{ label: msg('Clear Recents'), disabled: !recentList.length, onClick: () => onClearRecents?.() }] });
  };

  // A filter finds any document on the device, not just the recent ones.
  const recents = q ? files.filter(matches) : recentList;
  const shownOpen = openFiles ? openFiles.filter((o) => matches(o.file)) : null;

  return (
    <div className="library" ref={root}>
      <div className="library-tools">
        <input className="library-search" type="search" placeholder={msg('Filter files')} value={query} onChange={(e) => setQuery(e.target.value)} aria-label={msg('Filter files')} />
        <button className="btn small" title={msg('Create a group for quick access to a set of files')} onClick={() => setNaming({ id: 'new' })}>
          {msg('+ Group')}
        </button>
      </div>

      {shownOpen && openFiles && (
        <section className="file-group open-files">
          <div className="group-head">
            <button className="group-toggle" aria-expanded={openFilesOpen} onClick={() => setOpenFilesOpen((o) => !o)}>
              <span className="caret">{openFilesOpen ? '▾' : '▸'}</span>
              <span className="group-icon" aria-hidden="true">
                ▤
              </span>
              <span className="group-name">{msg('Open Files')}</span>
              <span className="count">{openFiles.length}</span>
            </button>
          </div>
          {openFilesOpen && (
            <ul>
              {shownOpen.map((entry) => {
                const isDragging = dragOpenId === entry.id;
                const isDropTarget = dropOpenId === entry.id && dragOpenId !== entry.id;
                const dragIdx = dragOpenId ? openFiles.findIndex((x) => x.id === dragOpenId) : -1;
                const thisIdx = openFiles.findIndex((x) => x.id === entry.id);
                const dropClass = isDropTarget ? (dragIdx >= 0 && dragIdx < thisIdx ? ' drop-after' : ' drop-before') : '';
                return (
                  <li
                    key={entry.id}
                    data-open-id={entry.id}
                    className={`${entry.active ? 'active' : ''}${isDragging ? ' dragging' : ''}${dropClass}`.trim()}
                    draggable={!!onReorderOpen}
                    onDragStart={(e) => {
                      if (!onReorderOpen) return;
                      e.dataTransfer.setData(OPEN_TAB_DRAG, entry.id);
                      e.dataTransfer.setData(DRAG_TYPE, entry.file.id);
                      e.dataTransfer.effectAllowed = 'copyMove';
                      setDragOpenId(entry.id);
                    }}
                    onDragEnd={() => {
                      setDragOpenId(null);
                      setDropOpenId(null);
                    }}
                    onDragOver={(e) => {
                      if (!onReorderOpen || !e.dataTransfer.types.includes(OPEN_TAB_DRAG)) return;
                      e.preventDefault();
                      e.dataTransfer.dropEffect = 'move';
                      if (dropOpenId !== entry.id) setDropOpenId(entry.id);
                    }}
                    onDragLeave={() => setDropOpenId((d) => (d === entry.id ? null : d))}
                    onDrop={(e) => {
                      const fromId = e.dataTransfer.getData(OPEN_TAB_DRAG);
                      setDragOpenId(null);
                      setDropOpenId(null);
                      if (!fromId || fromId === entry.id || !onReorderOpen) return;
                      e.preventDefault();
                      e.stopPropagation();
                      onReorderOpen(fromId, entry.id);
                    }}
                    onMouseDown={(e) => {
                      if (e.button === 1) e.preventDefault();
                    }}
                    onAuxClick={(e) => {
                      if (e.button === 1) onCloseOpen?.(entry.id);
                    }}
                    onContextMenu={
                      openFileMenu
                        ? (e) => {
                            e.preventDefault();
                            setMenu({ x: e.clientX, y: e.clientY, items: openFileMenu(entry.id) });
                          }
                        : undefined
                    }
                  >
                    <button className="file" onClick={() => onSelectOpen?.(entry.id)} title={entry.file.name}>
                      <span className={`file-icon${isModelFile(entry.file) ? ' model' : ''}`} aria-hidden="true">
                        {isMeshFile(entry.file) ? msg('3D') : isModelFile(entry.file) ? msg('IFC') : msg('PDF')}
                      </span>
                      <span className="file-text">
                        <span className="open-title">
                          <MiddleName name={entry.file.name} />
                          {entry.dirty && (
                            <span className="dirty" title={msg('Unsaved changes')}>
                              *
                            </span>
                          )}
                        </span>
                      </span>
                    </button>
                    {onCloseOpen && (
                      <button
                        type="button"
                        className="icon open-close"
                        title={msg('Close')}
                        aria-label={msg('Close')}
                        onClick={(e) => {
                          e.stopPropagation();
                          onCloseOpen(entry.id);
                        }}
                      >
                        ×
                      </button>
                    )}
                  </li>
                );
              })}
              {openFiles.length === 0 && <li className="group-empty">{msg('No open files.')}</li>}
              {openFiles.length > 0 && !shownOpen.length && <li className="group-empty">{msg('No files match.')}</li>}
            </ul>
          )}
        </section>
      )}

      {topGroups.map((g, i) => renderGroup(g, i, topGroups.length, 0))}

      {naming?.id === 'new' && !naming.parentId && (
        <section className="file-group">
          <div className="group-head">
            <InlineName initial="" placeholder={msg('Group name')} onDone={finishNaming} />
          </div>
        </section>
      )}

      {!groups.length && naming?.id !== 'new' && (
        <section className={`file-group groups-empty${dropOn === 'new' ? ' drop' : ''}`} {...dropProps('new', (id) => setNaming({ id: 'new', fileId: id }))}>
          <div className="group-head">
            <span className="group-toggle group-heading">
              <span className="group-icon" aria-hidden="true">
                ★
              </span>
              <span className="group-name">{msg('Groups')}</span>
              <span className="count">0</span>
            </span>
          </div>
          <div className={`group-drop-new${dropOn === 'new' ? ' drop' : ''}`}>
            {msg('Drop a file here to start a group')}
          </div>
        </section>
      )}

      <section className="file-group recents">
        <div className="group-head" onContextMenu={onClearRecents ? recentsMenu : undefined}>
          <button className="group-toggle" aria-expanded={recentsOpen} onClick={() => setRecentsOpen((o) => !o)}>
            <span className="caret">{recentsOpen ? '▾' : '▸'}</span>
            <span className="group-icon" aria-hidden="true">
              ⏱
            </span>
            <span className="group-name">{msg('Recents')}</span>
            <span className="count">{recents.length}</span>
          </button>
          {onClearRecents && (
            <button className="icon" title={msg('Recents options')} aria-label={msg('Recents options')} onClick={recentsMenu}>
              ⋯
            </button>
          )}
        </div>
        {recentsOpen && (
          <ul>
            {recents.map((f) => row(f))}
            {files.length === 0 && <li className="group-empty">{msg('Opened PDFs are kept here for offline use.')}</li>}
            {files.length > 0 && !recents.length && <li className="group-empty">{q ? msg('No files match.') : msg('No recent files. Type in Filter files to find any file on this device.')}</li>}
          </ul>
        )}
      </section>
      {menu && <ContextMenu menu={menu} onClose={closeMenu} />}
    </div>
  );
}
