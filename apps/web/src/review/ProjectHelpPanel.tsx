import { msg } from '@nb/i18n';
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { extractHelpToc, parseHelpInline, parseHelpMarkdown, type HelpBlock, type HelpInline } from './helpMarkdown';
import './review.css';

export interface ProjectHelpPanelProps {
  /** Optional heading anchor slug (e.g. `how-a-comment-moves-from-raised-to-closed`) to scroll to. */
  anchor?: string | null;
  /** Incremented each time a caller requests scrolling to `anchor`, even if the slug is unchanged. */
  anchorSeq?: number;
}

const HELP_PAGE_ID = 'review-projects';

function renderInline(nodes: readonly HelpInline[], onInternalAnchor: (id: string) => void, baseUrl: string) {
  return nodes.map((node, i) => {
    switch (node.kind) {
      case 'text':
        return <Fragment key={i}>{node.text}</Fragment>;
      case 'code':
        return <code key={i}>{node.text}</code>;
      case 'strong':
        return <strong key={i}>{renderInline(node.children, onInternalAnchor, baseUrl)}</strong>;
      case 'em':
        return <em key={i}>{renderInline(node.children, onInternalAnchor, baseUrl)}</em>;
      case 'kbd':
        return (
          <Fragment key={i}>
            {node.keys.map((k, ki) => (
              <Fragment key={ki}>
                {ki > 0 && '+'}
                <kbd>{k}</kbd>
              </Fragment>
            ))}
          </Fragment>
        );
      case 'menu':
        return (
          <span key={i} className="project-help-menu">
            {node.parts.map((p, pi) => (
              <Fragment key={pi}>
                {pi > 0 && <span className="project-help-menu-sep" aria-hidden="true">›</span>}
                {p}
              </Fragment>
            ))}
          </span>
        );
      case 'link': {
        const raw = node.target.replace(/^#/, '');
        const isHttp = /^https?:\/\//i.test(node.target);
        if (isHttp) {
          return (
            <a key={i} href={node.target} target="_blank" rel="noopener">
              {node.label}
            </a>
          );
        }
        const [pageId, subAnchor] = raw.split('/');
        if (pageId === HELP_PAGE_ID && subAnchor) {
          return (
            <button key={i} type="button" className="link" onClick={() => onInternalAnchor(subAnchor)}>
              {node.label}
            </button>
          );
        }
        return (
          <a key={i} href={`${baseUrl}help/index.html#${raw}`} target="_blank" rel="noopener">
            {node.label}
          </a>
        );
      }
    }
  });
}

function renderBlocks(blocks: readonly HelpBlock[], onInternalAnchor: (id: string) => void, baseUrl: string) {
  return blocks.map((block, i) => {
    switch (block.kind) {
      case 'heading': {
        const content = renderInline(parseHelpInline(block.text), onInternalAnchor, baseUrl);
        const props = block.id ? { id: `project-help-${block.id}`, 'data-help-anchor': block.id, tabIndex: -1 } : {};
        if (block.level === 1) return <h1 key={i} {...props}>{content}</h1>;
        if (block.level === 2) return <h2 key={i} {...props}>{content}</h2>;
        if (block.level === 3) return <h3 key={i} {...props}>{content}</h3>;
        return <h4 key={i} {...props}>{content}</h4>;
      }
      case 'hr':
        return <hr key={i} />;
      case 'paragraph':
        return <p key={i}>{renderInline(parseHelpInline(block.text), onInternalAnchor, baseUrl)}</p>;
      case 'callout':
        return (
          <div key={i} className={`project-help-callout is-${block.tone}`}>
            {renderBlocks(block.blocks, onInternalAnchor, baseUrl)}
          </div>
        );
      case 'table':
        return (
          <div key={i} className="project-help-table-wrap">
            <table className="project-help-table">
              {block.headers.length > 0 && (
                <thead>
                  <tr>
                    {block.headers.map((h, hi) => (
                      <th key={hi} scope="col">
                        {renderInline(parseHelpInline(h), onInternalAnchor, baseUrl)}
                      </th>
                    ))}
                  </tr>
                </thead>
              )}
              <tbody>
                {block.rows.map((row, ri) => (
                  <tr key={ri}>
                    {row.map((cell, ci) => (
                      <td key={ci}>{renderInline(parseHelpInline(cell), onInternalAnchor, baseUrl)}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      case 'list': {
        const items = block.items.map((itemBlocks, ii) => (
          <li key={ii}>{renderBlocks(itemBlocks, onInternalAnchor, baseUrl)}</li>
        ));
        return block.ordered ? <ol key={i}>{items}</ol> : <ul key={i}>{items}</ul>;
      }
    }
  });
}

/**
 * In-project Help tab: renders the exact same `public/help/pages/review-projects.md` source file
 * used by the standalone Help window, with a full-width layout, contents list, light/dark support,
 * offline support, and deep-linking from Process and Register.
 */
export function ProjectHelpPanel({ anchor, anchorSeq = 0 }: ProjectHelpPanelProps) {
  const baseUrl = import.meta.env.BASE_URL;
  const [markdown, setMarkdown] = useState<string | null>(null);
  const [error, setError] = useState(false);
  const articleRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    let live = true;
    setError(false);
    import('../../public/help/pages/review-projects.md?raw')
      .then((mod) => {
        if (live) setMarkdown(mod.default);
      })
      .catch(() => {
        if (live) setError(true);
      });
    return () => {
      live = false;
    };
  }, []);

  const blocks = useMemo(() => (markdown ? parseHelpMarkdown(markdown) : []), [markdown]);
  const toc = useMemo(() => extractHelpToc(blocks), [blocks]);

  const scrollToAnchor = useCallback((slug: string) => {
    const root = articleRef.current;
    if (!root) return;
    const target = root.querySelector<HTMLElement>(`[data-help-anchor="${CSS.escape(slug)}"]`);
    if (target) {
      target.scrollIntoView({ block: 'start', behavior: 'smooth' });
      target.focus({ preventScroll: true });
    }
  }, []);

  useEffect(() => {
    if (!markdown || !anchor) return;
    scrollToAnchor(anchor);
  }, [markdown, anchor, anchorSeq, scrollToAnchor]);

  if (error) {
    return (
      <div className="project-help-error" role="alert">
        <p>{msg('This help page could not be loaded.')}</p>
        <p className="connect-muted">
          <a href={`${baseUrl}help/index.html#${HELP_PAGE_ID}`} target="_blank" rel="noopener">
            {msg('Open full Help window')}
          </a>
        </p>
      </div>
    );
  }

  if (markdown === null) {
    return <p className="connect-muted">{msg('Loading help…')}</p>;
  }

  return (
    <div className="project-help">
      <nav className="project-help-toc" aria-label={msg('Help contents')}>
        <div className="project-help-toc-title">{msg('On this page')}</div>
        <ul>
          {toc.map((entry) => (
            <li key={entry.id} className={entry.level === 3 ? 'is-sub' : undefined}>
              <button type="button" className="link project-help-toc-btn" onClick={() => scrollToAnchor(entry.id)}>
                {entry.label}
              </button>
            </li>
          ))}
        </ul>
        <div className="project-help-toc-foot">
          <a href={`${baseUrl}help/index.html#${HELP_PAGE_ID}`} target="_blank" rel="noopener">
            {msg('Open full Help window')}
          </a>
        </div>
      </nav>
      <article ref={articleRef} className="project-help-body">
        {renderBlocks(blocks, scrollToAnchor, baseUrl)}
      </article>
    </div>
  );
}
