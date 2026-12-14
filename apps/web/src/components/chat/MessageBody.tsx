import { msg } from '@nb/i18n';
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { formatValue, parseCell, type EqError, type EqValue, type EquationSpan } from '../../chat/equations';
import { linkify, type LinkContext, type LinkTarget } from '../../chat/linkify';
import { parseMarkdown, type Block, type Inline } from '../../chat/markdown';
import { mentionRanges, type Mentionable } from '../../chat/mentions';
import { cellId } from '../../chat/sheet';

/** What a message needs to render links and live equations. */
export interface MessageEnv {
  links: LinkContext;
  go: (target: LinkTarget) => void;
  /** Each cell's value, by cell id. */
  values: ReadonlyMap<string, EqValue & { name: string | null }>;
  /** A cell's current source (the person's edit, or the original). */
  source: (id: string, original: string) => string;
  edit: (id: string, source: string) => void;
}

export const MessageEnvContext = createContext<MessageEnv | null>(null);

/** An equation's error in plain words. */
export function eqErrorText(error: EqError): string {
  switch (error) {
    case 'syntax':
      return msg('This equation cannot be read.');
    case 'unknownName':
      return msg('It uses a name no equation defines.');
    case 'unknownFunction':
      return msg('It uses a function that does not exist.');
    case 'cycle':
      return msg('It depends on itself.');
    case 'divideByZero':
      return msg('It divides by zero.');
    case 'mixedUnits':
      return msg('It adds quantities in different units.');
    case 'badPages':
      return msg('Its pages cannot be read.');
    case 'badArgument':
      return msg('One of its arguments is not right.');
    case 'notANumber':
      return msg('It does not come to a number.');
    case 'dependsOnError':
      return msg('It uses an equation that has an error.');
  }
}

/** Plain text with links into the document: pages, sheets and markups. */
export function Linked({ text }: { text: string }) {
  const env = useContext(MessageEnvContext);
  if (!env) return <>{text}</>;
  return (
    <>
      {linkify(text, env.links).map((s, i) =>
        s.target ? (
          <button key={i} type="button" className={`chat-link ${s.target.kind}`} onClick={() => env.go(s.target!)} title={s.target.kind === 'markup' ? msg('Show this markup') : msg('Go there')}>
            {s.text}
          </button>
        ) : (
          s.text
        ),
      )}
    </>
  );
}

/** A live equation: its source, and its value, which follows the markups. Click to edit. */
export function EquationCell({ id, original, block }: { id: string; original: string; block: boolean }) {
  const env = useContext(MessageEnvContext);
  const source = env ? env.source(id, original) : original;
  const value = env?.values.get(id);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(source);
  const [pulse, setPulse] = useState(false);
  const shown = value ? formatValue(value) : '…';
  const prev = useRef(shown);
  // A value that changes (the markups did) flashes once.
  useEffect(() => {
    if (prev.current === shown) return;
    prev.current = shown;
    setPulse(true);
    const t = setTimeout(() => setPulse(false), 900);
    return () => clearTimeout(t);
  }, [shown]);
  const parsed = parseCell(source);
  const name = parsed.name;
  const body = name ? source.replace(/^\s*[A-Za-z_]\w*\s*=\s*/, '') : source.replace(/^\s*=\s*/, '');
  const commit = () => {
    setEditing(false);
    if (draft.trim() && draft.trim() !== source) env?.edit(id, draft.trim());
  };
  const error = value && !value.ok ? eqErrorText(value.error) : null;
  return (
    <span className={`chat-eq${block ? ' block' : ''}${error ? ' has-error' : ''}${pulse ? ' pulse' : ''}`} data-testid="chat-equation">
      {editing ? (
        <input
          className="chat-eq-input"
          aria-label={msg('Equation')}
          value={draft}
          autoFocus
          spellCheck={false}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === 'Enter') commit();
            else if (e.key === 'Escape') {
              setDraft(source);
              setEditing(false);
            }
          }}
        />
      ) : (
        <button
          type="button"
          className="chat-eq-source"
          title={msg('Edit this equation')}
          onClick={() => {
            setDraft(source);
            setEditing(true);
          }}
        >
          {name && <span className="chat-eq-name">{name}</span>}
          {name && <span className="chat-eq-op">=</span>}
          <span className="chat-eq-expr">{body}</span>
        </button>
      )}
      <output className="chat-eq-value" title={error ?? undefined} aria-label={name ? msg('Value of {name}', { name }) : msg('Value')}>
        {shown}
      </output>
    </span>
  );
}

/** Renders inline nodes; equations in inline code take the next span. */
function inlines(nodes: readonly Inline[], next: () => EquationSpan | undefined, peek: () => EquationSpan | undefined, row: number, take: () => number): ReactNode[] {
  return nodes.map((n, i) => {
    switch (n.t) {
      case 'text':
        return <Linked key={i} text={n.text} />;
      case 'br':
        return <br key={i} />;
      case 'strong':
        return <strong key={i}>{inlines(n.children, next, peek, row, take)}</strong>;
      case 'em':
        return <em key={i}>{inlines(n.children, next, peek, row, take)}</em>;
      case 'link':
        return (
          <a key={i} href={n.href} target="_blank" rel="noreferrer noopener">
            {inlines(n.children, next, peek, row, take)}
          </a>
        );
      case 'code': {
        const span = peek();
        if (span && !span.block && span.source === n.text.trim()) {
          next();
          return <EquationCell key={i} id={cellId(row, take())} original={span.source} block={false} />;
        }
        return <code key={i}>{n.text}</code>;
      }
    }
  });
}

/** An assistant's reply: Markdown with links into the document and live equations. */
export function MessageBody({ text, row, spans }: { text: string; row: number; spans: readonly EquationSpan[] }) {
  // Equations come in the order findEquations found them; each rendered one takes the next.
  let cursor = 0;
  let ordinal = 0;
  const peek = () => spans[cursor];
  const next = () => spans[cursor++];
  const take = () => ordinal++;
  const blocks = (list: readonly Block[]): ReactNode[] =>
    list.map((b, i) => {
      switch (b.t) {
        case 'p':
          return <p key={i}>{inlines(b.children, next, peek, row, take)}</p>;
        case 'h': {
          const H = b.level === 1 ? 'h3' : b.level === 2 ? 'h4' : 'h5';
          return <H key={i}>{inlines(b.children, next, peek, row, take)}</H>;
        }
        case 'ul':
          return (
            <ul key={i}>
              {b.items.map((item, k) => (
                <li key={k}>{blocks(item)}</li>
              ))}
            </ul>
          );
        case 'ol':
          return (
            <ol key={i} start={b.start}>
              {b.items.map((item, k) => (
                <li key={k}>{blocks(item)}</li>
              ))}
            </ol>
          );
        case 'quote':
          return <blockquote key={i}>{blocks(b.children)}</blockquote>;
        case 'hr':
          return <hr key={i} />;
        case 'table':
          return (
            <div key={i} className="chat-table-wrap">
              <table>
                <thead>
                  <tr>
                    {b.head.map((c, k) => (
                      <th key={k}>{inlines(c, next, peek, row, take)}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {b.rows.map((r, k) => (
                    <tr key={k}>
                      {r.map((c, j) => (
                        <td key={j}>{inlines(c, next, peek, row, take)}</td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          );
        case 'code': {
          if (['calc', 'equation', 'equations'].includes(b.lang)) {
            const cells: ReactNode[] = [];
            for (const line of b.text.split('\n')) {
              const span = peek();
              if (!line.trim() || !span || span.source !== line.trim()) continue;
              next();
              cells.push(<EquationCell key={cells.length} id={cellId(row, take())} original={span.source} block />);
            }
            return (
              <div key={i} className="chat-eq-sheet">
                {cells}
              </div>
            );
          }
          return (
            <pre key={i} className="chat-code">
              <code>{b.text}</code>
            </pre>
          );
        }
      }
    });
  return <div className="chat-md">{blocks(parseMarkdown(text))}</div>;
}

/** A person's message: their words with links, and their equation lines live. */
export function UserBody({ text, row, spans, mentions = [] }: { text: string; row: number; spans: readonly EquationSpan[]; mentions?: readonly Mentionable[] }) {
  const parts: ReactNode[] = [];
  // Plain runs keep their links; the mentions picked when it was sent show as chips.
  const words = (chunk: string, offset: number, key: string) => {
    let at = 0;
    for (const r of mentionRanges(chunk, mentions)) {
      if (r.start > at) parts.push(<Linked key={`${key}-${offset + at}`} text={chunk.slice(at, r.start)} />);
      parts.push(
        <span key={`${key}-m${offset + r.start}`} className={`chat-chip-sent ${r.item.kind}`} title={r.item.detail ?? undefined}>
          {chunk.slice(r.start, r.end)}
        </span>,
      );
      at = r.end;
    }
    if (at < chunk.length) parts.push(<Linked key={`${key}-${offset + at}`} text={chunk.slice(at)} />);
  };
  let at = 0;
  spans.forEach((s, n) => {
    if (s.start > at) words(text.slice(at, s.start).replace(/\n$/, ''), at, `t${n}`);
    parts.push(<EquationCell key={`e${n}`} id={cellId(row, n)} original={s.source} block />);
    at = s.end + 1;
  });
  if (at < text.length) words(text.slice(at), at, 'end');
  return <div className="chat-user-text">{parts}</div>;
}
