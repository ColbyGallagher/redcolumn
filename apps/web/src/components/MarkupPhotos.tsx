import { msg } from '@nb/i18n';
import type { Markup } from '@nb/markup';
import { useState } from 'react';
import { filesIn } from '../capture/photoFiles';
import { PropsSection } from './PropsSection';

export interface PhotoActions {
  /** Pick picture files to add. */
  add: (id: string) => void;
  /** Add pictures already in hand (dropped or pasted). */
  addFiles: (id: string, files: File[]) => void;
  /** Take photos with the device camera. */
  camera: (id: string) => void;
  /** Show the photos large, starting at this one. */
  open: (id: string, photoId: string) => void;
}

/**
 * Properties › Photos (Capture): the markup's photos as thumbnails, to open large, and ways to add
 * more: pick files, drop or paste pictures here, or take them with the camera.
 */
export function MarkupPhotos({ markup: m, readOnly, actions }: { markup: Markup; readOnly: boolean; actions: PhotoActions }) {
  const [over, setOver] = useState(false);
  const photos = m.photos ?? [];
  return (
    <PropsSection
      id="photos"
      title={msg('Photos')}
      className={`markup-photos${over ? ' drop-over' : ''}`}
      tabIndex={0}
      aria-label={msg('Photos')}
      onDragOver={(e) => {
        if (![...e.dataTransfer.types].includes('Files')) return;
        // Taken over even when nothing may be added, or the browser would open the dropped file.
        e.preventDefault();
        if (readOnly) e.dataTransfer.dropEffect = 'none';
        else setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        setOver(false);
        const files = filesIn(e.dataTransfer);
        if (!files.length) return;
        e.preventDefault();
        e.stopPropagation();
        if (!readOnly) actions.addFiles(m.id, files);
      }}
      onPaste={(e) => {
        const files = filesIn(e.clipboardData);
        if (!files.length) return;
        // Not stopped: the window's paste handler has to see it, to call off the app's own paste.
        e.preventDefault();
        if (!readOnly) actions.addFiles(m.id, files);
      }}
    >
      {photos.length ? (
        <div className="photo-thumbs">
          {photos.map((p, i) => (
            <button key={p.id} type="button" className="photo-thumb" title={p.name} aria-label={msg('Open photo {number}', { number: i + 1 })} onClick={() => actions.open(m.id, p.id)}>
              <img src={p.data} alt={p.name} />
              {p.marks?.length ? <span className="photo-marked" aria-hidden="true">✎</span> : null}
            </button>
          ))}
        </div>
      ) : (
        <p className="empty">{msg('No photos. Add them here, drop pictures on this box, or paste one.')}</p>
      )}
      <div className="row">
        <button type="button" className="btn small" disabled={readOnly} onClick={() => actions.add(m.id)}>
          {msg('Add Photos…')}
        </button>
        <button type="button" className="btn small" disabled={readOnly} onClick={() => actions.camera(m.id)}>
          {msg('Take Photo…')}
        </button>
      </div>
    </PropsSection>
  );
}
