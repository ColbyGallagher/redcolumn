import { msg } from '@nb/i18n';
import { FolderIcon } from '../components/studio/chrome';
import type { MouseEvent } from 'react';
import { viewTitle } from './serverText';
import { viewKey, type ServerView, type ServerViewTabs as ViewTabsState } from './serverViews';
import { serverWorkspace, type ServerWorkspace } from './serverWorkspace';
import { useServerLabel } from './useServerGroups';
import { useServerWorkspace } from './useServerWorkspace';
import './review.css';

export interface ServerViewTabsProps {
  views: ViewTabsState;
  onClose: (key: string) => void;
  onContextMenu: (e: MouseEvent, key: string) => void;
  workspace?: ServerWorkspace;
}

/** Four tiles: every project, where one project's tab has a folder. */
const OverviewIcon = () => (
  <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
    <path fill="none" stroke="currentColor" strokeWidth="1.2" d="M2 2h5v5H2zM9 2h5v5H9zM2 9h5v5H2zM9 9h5v5H9z" />
  </svg>
);

/** The overview's and the project views' tabs, in the left pane's row before the documents'. */
export function ServerViewTabs({ views, onClose, onContextMenu, workspace = serverWorkspace }: ServerViewTabsProps) {
  const { list } = useServerWorkspace(workspace);
  const server = useServerLabel();
  const tab = (view: ServerView) => {
    const key = viewKey(view);
    const front = views.front === key;
    const title = viewTitle(view, list?.projects);
    return (
      <div
        key={key}
        role="tab"
        tabIndex={0}
        aria-selected={front}
        className={`doc-tab view-tab${front ? ' active' : ''}`}
        title={server ? msg('{title} on {server}', { title, server }) : title}
        onClick={() => workspace.showView(view)}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget || (e.key !== 'Enter' && e.key !== ' ')) return;
          // Not for the app's shortcuts too.
          e.preventDefault();
          e.stopPropagation();
          workspace.showView(view);
        }}
        onContextMenu={(e) => onContextMenu(e, key)}
        onMouseDown={(e) => {
          // Middle-click closes, as in browsers.
          if (e.button === 1) e.preventDefault();
        }}
        onAuxClick={(e) => {
          if (e.button === 1) onClose(key);
        }}
      >
        {view.kind === 'projects' ? <OverviewIcon /> : <FolderIcon />}
        <span className="name">{title}</span>
        <button
          type="button"
          className="close"
          title={msg('Close')}
          aria-label={msg('Close {name}', { name: title })}
          onClick={(e) => {
            e.stopPropagation();
            onClose(key);
          }}
        >
          ×
        </button>
      </div>
    );
  };
  return <>{views.tabs.map(tab)}</>;
}
