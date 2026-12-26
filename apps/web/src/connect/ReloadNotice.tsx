import { msg } from '@nb/i18n';
import { useState } from 'react';
import { desktop } from '../desktop/host';
import './connect.css';

/** A server was added that this window may not connect to until it is loaded again. */
export function ReloadNotice() {
  const [unsaved, setUnsaved] = useState(false);
  const reload = async () => {
    const app = desktop();
    // The join's reload refuses while anything would be lost by it.
    if (app?.join) setUnsaved(!(await app.join.reload()));
    else await app?.servers?.reload();
  };
  return (
    <div className="servers-prefs-reload" role="status">
      <span>{msg('Reload redcolumn to allow connections to the newly added server.')}</span>
      <button type="button" className="btn small primary" onClick={() => void reload()}>
        {msg('Reload now')}
      </button>
      {unsaved && (
        <div className="connect-error" role="alert">
          {msg('There are changes that are not saved yet. Save them, or sign in again so that they can be sent, then reload.')}
        </div>
      )}
    </div>
  );
}
