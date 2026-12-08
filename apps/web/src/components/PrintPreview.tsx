import { msg } from '@nb/i18n';
import { PdfEngine } from '@nb/pdf-core';
import { useEffect, useRef, useState } from 'react';
import { ownedBytes } from '../desktop/tokens';

/** Longest side of the preview, in device pixels. */
const SIZE = 900;

interface Props {
  /** The shown sheet as a one-page PDF. A new function means the sheet changed. */
  sheet: (() => Promise<Uint8Array>) | null;
  greyscale: boolean;
}

/** The sheet of paper as it will print, drawn from the same PDF that goes to the printer. */
export function PrintPreview({ sheet, greyscale }: Props) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const engine = useRef<PdfEngine | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(
    () => () => {
      engine.current?.terminate();
      engine.current = null;
    },
    [],
  );

  useEffect(() => {
    if (!sheet) return;
    let stale = false;
    setBusy(true);
    // Typing a scale or a range changes the sheet on every key.
    const timer = setTimeout(async () => {
      try {
        const bytes = await sheet();
        if (stale) return;
        engine.current ??= new PdfEngine();
        const doc = await engine.current.open(ownedBytes(bytes).buffer);
        try {
          const page = doc.pages[0]!;
          const scale = SIZE / Math.max(page.width, page.height);
          const { bitmap } = await doc.renderTile(0, scale, 0, 0, Math.round(page.width * scale), Math.round(page.height * scale));
          const el = canvas.current;
          if (!stale && el) {
            el.width = bitmap.width;
            el.height = bitmap.height;
            const ctx = el.getContext('2d')!;
            ctx.filter = greyscale ? 'grayscale(1)' : 'none';
            ctx.drawImage(bitmap, 0, 0);
            setError(null);
            setBusy(false);
          }
          bitmap.close();
        } finally {
          await doc.close();
        }
      } catch (err) {
        if (stale) return;
        setError(err instanceof Error ? err.message : String(err));
        setBusy(false);
      }
    }, 150);
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [sheet, greyscale]);

  return (
    <div className="print-preview-paper" aria-busy={!!sheet && busy}>
      <canvas ref={canvas} role="img" aria-label={msg('Print preview')} hidden={!sheet || !!error} />
      {!sheet && <p className="print-hint">{msg('Nothing to preview.')}</p>}
      {sheet && error && <p className="print-error">{error}</p>}
    </div>
  );
}
