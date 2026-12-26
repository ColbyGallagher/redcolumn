import { msg } from '@nb/i18n';
import { useEffect, useId, useRef, useState } from 'react';

/**
 * Text cut to three lines, with a button for the rest when there is more. All of it is in the page
 * either way, so a screen reader reads it whole. The button's clicks do not reach a row under it.
 */
export function ClampedText({ text }: { text: string }) {
  const id = useId();
  const body = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [clipped, setClipped] = useState(false);

  // Whether it is cut off changes with the column's width.
  useEffect(() => {
    const el = body.current;
    if (!el || open) return;
    const measure = () => setClipped(el.scrollHeight > el.clientHeight + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [text, open]);

  return (
    <>
      <div id={id} ref={body} className={open ? 'server-register-text' : 'server-register-text is-clamped'} title={clipped && !open ? text : undefined}>
        {text}
      </div>
      {(clipped || open) && (
        <button
          type="button"
          className="link server-register-more"
          aria-expanded={open}
          aria-describedby={id}
          onClick={(e) => {
            e.stopPropagation();
            setOpen((v) => !v);
          }}
        >
          {open ? msg('Show less') : msg('Show more')}
        </button>
      )}
    </>
  );
}
