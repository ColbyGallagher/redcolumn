import { msg } from '@nb/i18n';
import './olderSharingNote.css';

/** Over the sessions and folder Projects somebody already has, where this computer could host instead. */
export function OlderSharingNote() {
  return (
    <div className="older-sharing">
      <h3>{msg('The older way of sharing')}</h3>
      <p>{msg('This will be removed. What you have here still opens, but nothing new can be started.')}</p>
    </div>
  );
}
