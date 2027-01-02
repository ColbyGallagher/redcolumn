import { msg } from '@nb/i18n';
import { openServerChooser } from '../connect/chooserRequest';
import type { ServerModeConfig } from '../connect/config';
import { useServerDirectory } from './serverDirectory';
import { cleanServerName, serverAddressText, serverNames } from './serverGroups';
import type { ServerWorkspace } from './serverWorkspace';
import './review.css';

/** Which server a sign-in is for: its name, its address, and in the desktop app the way to another. */
export function SignInHeading({ config, workspace, level: Heading }: { config: ServerModeConfig; workspace: ServerWorkspace; level: 'h1' | 'h3' }) {
  const { servers, own, known } = useServerDirectory();
  const key = workspace.storageKey;
  const listed = serverNames(servers, { key, name: known[key] ?? config.name }).get(key);
  // Not listed: a browser, which is on the server that sent the page.
  const name = listed?.name ?? (config.name ? cleanServerName(config.name) : serverAddressText(config.origin));
  return (
    <div className="sign-in-heading">
      <Heading>
        {msg('Sign in to {name}', { name })}
      </Heading>
      {listed && listed.address !== name && (
        <p className="sign-in-address">
          <bdi>{listed.address}</bdi>
        </p>
      )}
      {own === key && <p className="sign-in-address">{msg('Hosted on this computer')}</p>}
      {listed && (
        <button type="button" className="link" onClick={openServerChooser}>
          {msg('Choose another server')}
        </button>
      )}
    </div>
  );
}
