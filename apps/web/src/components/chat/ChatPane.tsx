import { msg } from '@nb/i18n';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import './chat.css';

/** Which view the pane shows. */
export type ChatPaneTab = 'chat' | 'checkpoints';

const OPEN_KEY = 'redcolumn.chat.open';
const WIDTH_KEY = 'redcolumn.chat.width';
export const CHAT_MIN_WIDTH = 300;
export const CHAT_DEFAULT_WIDTH = 380;

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Private mode: not remembered.
  }
}

/** The widest the pane may be: most of the window, so the drawing keeps some room. */
const maxWidth = () => Math.max(CHAT_MIN_WIDTH, Math.round(window.innerWidth * 0.6));

/** Open or closed and the width, remembered across sessions. */
export function useChatPaneState() {
  const [open, setOpenState] = useState(() => read(OPEN_KEY) === '1');
  const [width, setWidthState] = useState(() => {
    const saved = Number(read(WIDTH_KEY));
    return Number.isFinite(saved) && saved >= CHAT_MIN_WIDTH ? saved : CHAT_DEFAULT_WIDTH;
  });
  const [tab, setTab] = useState<ChatPaneTab>('chat');
  const setOpen = useCallback((next: boolean) => {
    setOpenState(next);
    write(OPEN_KEY, next ? '1' : '0');
  }, []);
  const setWidth = useCallback((next: number) => {
    const clamped = Math.round(Math.min(maxWidth(), Math.max(CHAT_MIN_WIDTH, next)));
    setWidthState(clamped);
    write(WIDTH_KEY, String(clamped));
  }, []);
  return { open, setOpen, width, setWidth, tab, setTab };
}

interface Props {
  width: number;
  onWidth: (width: number) => void;
  onClose: () => void;
  tab: ChatPaneTab;
  onTab: (tab: ChatPaneTab) => void;
  chat: ReactNode;
  checkpoints: ReactNode;
}

/** The chat on the right side of the window, opened from the red Chat button in the status bar. */
export function ChatPane({ width, onWidth, onClose, tab, onTab, chat, checkpoints }: Props) {
  const ref = useRef<HTMLElement>(null);
  const [dragging, setDragging] = useState(false);
  const startDrag = (e: React.PointerEvent) => {
    e.preventDefault();
    const handle = e.currentTarget as HTMLElement;
    handle.setPointerCapture(e.pointerId);
    const startX = e.clientX;
    const startWidth = ref.current?.getBoundingClientRect().width ?? width;
    // The handle is on the side towards the drawing: in a right-to-left layout that is the right.
    const rtl = getComputedStyle(handle).direction === 'rtl';
    setDragging(true);
    const move = (ev: PointerEvent) => onWidth(startWidth + (rtl ? ev.clientX - startX : startX - ev.clientX));
    const up = () => {
      setDragging(false);
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', up);
      handle.removeEventListener('pointercancel', up);
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', up);
    handle.addEventListener('pointercancel', up);
  };
  // A window made narrower keeps the pane inside it.
  useEffect(() => {
    const fit = () => {
      if (width > maxWidth()) onWidth(maxWidth());
    };
    window.addEventListener('resize', fit);
    return () => window.removeEventListener('resize', fit);
  }, [width, onWidth]);
  return (
    <aside ref={ref} className={`chat-pane${dragging ? ' resizing' : ''}`} style={{ width }} aria-label={msg('Chat')} data-testid="chat-pane">
      <div
        className="chat-pane-resize"
        role="separator"
        aria-orientation="vertical"
        aria-label={msg('Resize the chat')}
        aria-valuenow={width}
        aria-valuemin={CHAT_MIN_WIDTH}
        tabIndex={0}
        onPointerDown={startDrag}
        onKeyDown={(e) => {
          if (e.key === 'ArrowLeft') onWidth(width + 20);
          else if (e.key === 'ArrowRight') onWidth(width - 20);
          else return;
          e.preventDefault();
        }}
      />
      <header className="chat-pane-head">
        <span className="chat-pane-mark" aria-hidden="true">
          <SparkIcon />
        </span>
        <div className="chat-pane-tabs" role="tablist" aria-label={msg('Chat views')}>
          <button type="button" role="tab" aria-selected={tab === 'chat'} className={tab === 'chat' ? 'on' : ''} onClick={() => onTab('chat')}>
            {msg('Assistant')}
          </button>
          <button type="button" role="tab" aria-selected={tab === 'checkpoints'} className={tab === 'checkpoints' ? 'on' : ''} onClick={() => onTab('checkpoints')}>
            {msg('Checkpoints')}
          </button>
        </div>
        <button type="button" className="chat-pane-close" aria-label={msg('Close the chat')} title={msg('Close')} onClick={onClose}>
          <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
            <path fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" d="M4 4l8 8M12 4l-8 8" />
          </svg>
        </button>
      </header>
      <div className="chat-pane-body">{tab === 'chat' ? chat : checkpoints}</div>
    </aside>
  );
}

export function SparkIcon({ size = 16 }: { size?: number }) {
  return (
    <svg viewBox="0 0 16 16" width={size} height={size} aria-hidden="true">
      <path fill="currentColor" d="M8 1.2l1.5 3.9 3.9 1.5-3.9 1.5L8 12l-1.5-3.9-3.9-1.5 3.9-1.5zM13 10.5l.7 1.8 1.8.7-1.8.7-.7 1.8-.7-1.8-1.8-.7 1.8-.7z" />
    </svg>
  );
}
