import { msg } from '@nb/i18n';
import { arrowHead, MAX_PEN_POINTS, MAX_PHOTO_MARKS, MAX_PHOTO_TEXT, type MarkupPhoto, type PhotoMark } from '@nb/markup';
import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { addMark } from '../capture/photoLimits';
import { askText } from './AskText';

type MarkTool = 'pen' | 'arrow' | 'text';

const COLOURS = ['#dc2626', '#facc15', '#2563eb', '#ffffff', '#000000'];
/** Mark sizes in thousandths of the photo's longer side (see drawPhotoMarks). */
const PEN_WIDTH = 6;
const ARROW_WIDTH = 6;
const TEXT_SIZE = 40;

interface Props {
  photos: readonly MarkupPhoto[];
  /** The photo shown first. */
  startId: string;
  readOnly: boolean;
  onMarks: (id: string, marks: PhotoMark[]) => void;
  onDelete: (id: string) => void;
  onClose: () => void;
}

/** One mark as SVG, in the photo's pixels (`unit` px per thousandth of its longer side). */
function MarkSvg({ m, w, h, unit }: { m: PhotoMark; w: number; h: number; unit: number }): ReactNode {
  if (m.kind === 'pen') {
    return <polyline points={m.points.map(([x, y]) => `${x * w},${y * h}`).join(' ')} fill="none" stroke={m.color} strokeWidth={m.width * unit} strokeLinecap="round" strokeLinejoin="round" />;
  }
  if (m.kind === 'arrow') {
    const from: [number, number] = [m.from[0] * w, m.from[1] * h];
    const to: [number, number] = [m.to[0] * w, m.to[1] * h];
    const [l, r] = arrowHead(from, to, m.width * unit * 4);
    return (
      <g>
        <line x1={from[0]} y1={from[1]} x2={to[0]} y2={to[1]} stroke={m.color} strokeWidth={m.width * unit} strokeLinecap="round" />
        <polygon points={`${to.join(',')} ${l.join(',')} ${r.join(',')}`} fill={m.color} />
      </g>
    );
  }
  const size = m.size * unit;
  return (
    <text x={m.at[0] * w} y={m.at[1] * h} fill={m.color} stroke="#ffffff" strokeWidth={Math.max(1, size / 6)} paintOrder="stroke" fontSize={size} fontWeight="bold" fontFamily="sans-serif" dominantBaseline="hanging">
      {m.text.split('\n').map((line, i) => (
        <tspan key={i} x={m.at[0] * w} dy={i ? size * 1.2 : 0}>
          {line}
        </tspan>
      ))}
    </text>
  );
}

/**
 * Capture › View Photos: a markup's photos large, one at a time, with a pen, an arrow and text to
 * mark them up. Marks are kept apart from the picture, so Undo and Clear Marks take them off again.
 */
export function PhotoViewer({ photos, startId, readOnly, onMarks, onDelete, onClose }: Props) {
  const [id, setId] = useState(startId);
  const [tool, setTool] = useState<MarkTool>('arrow');
  const [color, setColor] = useState(COLOURS[0]!);
  const [draft, setDraft] = useState<PhotoMark | null>(null);
  const svg = useRef<SVGSVGElement>(null);
  const dialog = useRef<HTMLDivElement>(null);
  // A button that goes disabled (Undo Mark with no marks left) drops the focus, and keys would then
  // reach the page underneath, where Delete removes the markup: the viewer takes the focus back.
  useEffect(() => {
    const d = dialog.current;
    if (!d) return;
    const at = d.ownerDocument.activeElement;
    if (!at || at === d.ownerDocument.body || (d.contains(at) && at.matches(':disabled'))) d.focus();
  });
  // The photos as they are now, for a mark finished after they changed (the text is asked for first).
  const latest = useRef(photos);
  latest.current = photos;
  const index = Math.max(0, photos.findIndex((p) => p.id === id));
  const photo = photos[index];
  useEffect(() => {
    if (!photo) onClose();
  }, [photo, onClose]);
  if (!photo) return null;
  const { width: w, height: h } = photo;
  const unit = Math.max(w, h) / 1000;
  const marks = photo.marks ?? [];
  const full = marks.length >= MAX_PHOTO_MARKS;
  const add = (target: string, mark: PhotoMark) => {
    const now = latest.current.find((p) => p.id === target);
    const next = now && addMark(now.marks ?? [], mark);
    if (next) onMarks(target, next);
  };
  const go = (by: number) => setId(photos[(index + by + photos.length) % photos.length]!.id);

  /** The pointer as fractions of the photo. */
  const at = (e: { clientX: number; clientY: number }): [number, number] => {
    const r = svg.current!.getBoundingClientRect();
    return [Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)), Math.min(1, Math.max(0, (e.clientY - r.top) / r.height))];
  };
  const down = (e: ReactPointerEvent<SVGSVGElement>) => {
    if (readOnly || full || e.button !== 0) return;
    e.preventDefault();
    const p = at(e);
    if (tool === 'text') {
      void askText(msg('Text on Photo'), '', { confirm: msg('Add') }).then((text) => {
        if (text) add(photo.id, { kind: 'text', at: p, text: text.slice(0, MAX_PHOTO_TEXT), color, size: TEXT_SIZE });
        // Back from the Text dialog, once it has gone.
        setTimeout(() => dialog.current?.focus());
      });
      return;
    }
    e.currentTarget.setPointerCapture(e.pointerId);
    setDraft(tool === 'pen' ? { kind: 'pen', points: [p], color, width: PEN_WIDTH } : { kind: 'arrow', from: p, to: p, color, width: ARROW_WIDTH });
  };
  const move = (e: ReactPointerEvent<SVGSVGElement>) => {
    if (!draft) return;
    const p = at(e);
    setDraft(draft.kind === 'pen' ? (draft.points.length < MAX_PEN_POINTS ? { ...draft, points: [...draft.points, p] } : draft) : draft.kind === 'arrow' ? { ...draft, to: p } : draft);
  };
  const up = () => {
    if (!draft) return;
    // An arrow needs some length; a pen tap is a dot.
    const keep = draft.kind !== 'arrow' || Math.hypot((draft.to[0] - draft.from[0]) * w, (draft.to[1] - draft.from[1]) * h) > 4 * unit;
    if (keep) add(photo.id, draft);
    setDraft(null);
  };

  const toolButton = (t: MarkTool, label: string) => (
    <button type="button" className={`btn small${tool === t ? ' active' : ''}`} aria-pressed={tool === t} disabled={readOnly} onClick={() => setTool(t)}>
      {label}
    </button>
  );
  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div
        ref={dialog}
        className="modal photo-viewer"
        role="dialog"
        aria-label={msg('Photos')}
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === 'Escape') onClose();
          else if (e.key === 'ArrowRight') go(1);
          else if (e.key === 'ArrowLeft') go(-1);
          else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z' && marks.length && !readOnly) onMarks(photo.id, marks.slice(0, -1));
        }}
        tabIndex={-1}
      >
        <h3>
          {photo.name} <span className="muted">{msg('{n} of {count}', { n: index + 1, count: photos.length })}</span>
        </h3>
        <div className="photo-tools" role="toolbar" aria-label={msg('Mark up the photo')}>
          {toolButton('pen', msg('Pen'))}
          {toolButton('arrow', msg('Arrow'))}
          {toolButton('text', msg('Text'))}
          <span className="photo-colours">
            {COLOURS.map((c) => (
              <button key={c} type="button" className={`swatch-button${c === color ? ' active' : ''}`} style={{ background: c }} aria-label={msg('Colour {value}', { value: c })} aria-pressed={c === color} disabled={readOnly} onClick={() => setColor(c)} />
            ))}
          </span>
          <button type="button" className="btn small" disabled={readOnly || !marks.length} onClick={() => onMarks(photo.id, marks.slice(0, -1))}>
            {msg('Undo Mark')}
          </button>
          <button type="button" className="btn small" disabled={readOnly || !marks.length} onClick={() => onMarks(photo.id, [])}>
            {msg('Clear Marks')}
          </button>
        </div>
        {full && !readOnly && <p className="pref-hint">{msg('This photo has as many marks as it can hold.')}</p>}
        <div className="photo-stage" style={{ aspectRatio: `${w} / ${h}`, width: `min(100%, ${(65 * w) / h}vh)` }}>
          <img src={photo.data} alt={photo.name} draggable={false} />
          <svg ref={svg} viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" data-testid="photo-marks" className={readOnly ? '' : `marking ${tool}`} onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={() => setDraft(null)}>
            {[...marks, ...(draft ? [draft] : [])].map((m, i) => (
              <MarkSvg key={i} m={m} w={w} h={h} unit={unit} />
            ))}
          </svg>
        </div>
        <div className="actions">
          <button type="button" className="btn" disabled={photos.length < 2} onClick={() => go(-1)}>
            {msg('◀ Previous')}
          </button>
          <button type="button" className="btn" disabled={photos.length < 2} onClick={() => go(1)}>
            {msg('Next ▶')}
          </button>
          <button type="button" className="btn danger" disabled={readOnly} onClick={() => onDelete(photo.id)}>
            {msg('Delete Photo')}
          </button>
          <button type="button" className="btn primary" autoFocus onClick={onClose}>
            {msg('Done')}
          </button>
        </div>
      </div>
    </div>
  );
}
