import { msg } from '@nb/i18n';
import type { Markup } from '@nb/markup';
import { useState } from 'react';
import { photoFilesIn } from '../capture/photoFiles';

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
    <section
      className={`props-section markup-photos${over ? ' drop-over' : ''}`}
      tabIndex={0}
      aria-label={msg('Photos')}
      onDragOver={(e) => {
        if (readOnly || ![...e.dataTransfer.types].includes('Files')) return;
        e.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        setOver(false);
        const files = photoFilesIn(e.dataTransfer);
        if (readOnly || !files.length) return;
        e.preventDefault();
        e.stopPropagation();
        actions.addFiles(m.id, files);
      }}
      onPaste={(e) => {
        const files = photoFilesIn(e.clipboardData);
        if (readOnly || !files.length) return;
        e.preventDefault();
        e.stopPropagation();
        actions.addFiles(m.id, files);
      }}
    >
      <h4>{msg('Photos')}</h4>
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
    </section>
  );
}
