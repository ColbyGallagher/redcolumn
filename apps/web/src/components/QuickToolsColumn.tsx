import { msg } from '@nb/i18n';
import { useState, type DragEvent, type MouseEvent, type ReactNode } from 'react';
import { QUICK_TOOLS_ID, updateWorkspace, useWorkspace, type ToolChestItem } from '../workspace/profiles';
import { QUICK_KEYS, quickLayout, quickPlace } from '../workspace/quickSlots';
import { TOOL_DRAG_TYPE, ToolPreview } from './ToolChest';

/** What is dragged between the column's own slots: the tool's id. */
const QUICK_DRAG_TYPE = 'application/x-nb-quick-tool';

interface Props {
  /** A tool can be used (a document is open and editable). */
  enabled: boolean;
  /** The Tool Library tool the tools are armed with now. */
  presetId: string | null;
  onUse: (item: ToolChestItem) => void;
  /** The command whose keyboard shortcut is a slot's key; it is what the key runs. */
  commandFor: (key: string) => { label: string; icon?: ReactNode; enabled: boolean; run: () => void } | null;
  onSlotMenu: (e: MouseEvent, key: string) => void;
}

/**
 * Quick Tools as a single-width column beside the page: one slot per key (` then 1 to 9 and 0). Tools
 * dragged here from the Tool Library are copied into the slot they are dropped on; a tool can be dragged
 * to any slot, empty or not, and swaps with the one there.
 */
export function QuickToolsColumn({ enabled, presetId, onUse, commandFor, onSlotMenu }: Props) {
  const ws = useWorkspace();
  const items = ws.toolChests.find((t) => t.id === QUICK_TOOLS_ID)?.items ?? [];
  const { slots } = quickLayout(items);
  const [over, setOver] = useState<number | null>(null);

  const edit = (change: (items: ToolChestItem[]) => ToolChestItem[]) =>
    updateWorkspace((w) => ({ ...w, toolChests: w.toolChests.map((t) => (t.id === QUICK_TOOLS_ID ? { ...t, items: change(t.items) } : t)) }));

  const drop = (e: DragEvent, slot: number) => {
    e.preventDefault();
    setOver(null);
    const own = e.dataTransfer.getData(QUICK_DRAG_TYPE);
    const library = e.dataTransfer.getData(TOOL_DRAG_TYPE);
    if (own) {
      // A tool dragged onto a slot moves there; one already there swaps into the slot it left.
      edit((list) => {
        const moving = list.find((i) => i.id === own);
        return moving ? quickPlace(list, moving, slot) : list;
      });
    } else if (library) {
      updateWorkspace((w) => {
        const source = w.toolChests.flatMap((t) => t.items).find((i) => i.id === library);
        if (!source) return w;
        const copy = { ...source, id: crypto.randomUUID() };
        return {
          ...w,
          toolChests: w.toolChests.map((t) => {
            if (t.id !== QUICK_TOOLS_ID) return t;
            return { ...t, items: quickPlace(t.items, copy, slot) };
          }),
        };
      });
    }
  };

  return (
    <aside className="quick-tools" aria-label={msg('Quick Tools')}>
      {QUICK_KEYS.map((key, slot) => {
        const item = slots[slot];
        const hot = over === slot;
        const over_ = {
          onDragOver: (e: DragEvent) => {
            if (!e.dataTransfer.types.includes(TOOL_DRAG_TYPE) && !e.dataTransfer.types.includes(QUICK_DRAG_TYPE)) return;
            e.preventDefault();
            setOver(slot);
          },
          onDragLeave: () => setOver((o) => (o === slot ? null : o)),
          onDrop: (e: DragEvent) => drop(e, slot),
          onContextMenu: (e: MouseEvent) => onSlotMenu(e, key),
        };
        const command = commandFor(key);
        if (command) {
          return (
            <div key={`c${slot}`} className="quick-slot" {...over_}>
              <button type="button" className="tool-item quick-tool quick-command" disabled={!command.enabled} title={msg('{name}: press {key}', { name: command.label, key })} onClick={command.run}>
                <kbd className="tool-quickkey">{key}</kbd>
                {command.icon ?? <span>{command.label}</span>}
              </button>
            </div>
          );
        }
        return item ? (
          <div key={item.id} className={`quick-slot${hot ? ' drop' : ''}`} {...over_}>
            <button
              type="button"
              className={`tool-item quick-tool${presetId === item.id ? ' active' : ''}`}
              disabled={!enabled}
              title={msg('{name}: press {key}. Drag to reorder.', { name: item.label, key })}
              draggable
              onDragStart={(e) => {
                e.dataTransfer.setData(QUICK_DRAG_TYPE, item.id);
                e.dataTransfer.effectAllowed = 'move';
              }}
              onClick={() => onUse(item)}
            >
              <kbd className="tool-quickkey">{key}</kbd>
              <ToolPreview item={item} size={32} />
            </button>
            <button type="button" className="quick-remove" title={msg('Remove from Quick Tools')} aria-label={msg('Remove {name} from Quick Tools', { name: item.label })} onClick={() => edit((list) => list.filter((i) => i.id !== item.id))}>
              ×
            </button>
          </div>
        ) : (
          <div key={`e${slot}`} className={`quick-slot empty${hot ? ' drop' : ''}`} title={msg('Drag a tool here from the Tool Library, then press {key}', { key })} {...over_}>
            <kbd className="quick-emptykey">{key}</kbd>
          </div>
        );
      })}
    </aside>
  );
}
