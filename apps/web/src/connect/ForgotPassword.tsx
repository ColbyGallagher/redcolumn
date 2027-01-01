import { msg } from '@nb/i18n';
import { useState } from 'react';
import { hostBridge, openHostingReset } from '../hosting/bridge';

/** On the sign-in screen: this computer resets passwords for its own server only. */
export function ForgotPassword({ server }: { server: string | null }) {
  const [elsewhere, setElsewhere] = useState(false);
  const ask = async () => {
    const own = await hostBridge()
      ?.accountState()
      .then((a) => a.server, () => undefined);
    if (own && own === server) openHostingReset();
    else setElsewhere(true);
  };
  return (
    <>
      <button type="button" className="btn small" onClick={() => void ask()}>
        {msg('Forgot your password?')}
      </button>
      {elsewhere && (
        <p className="connect-muted" role="status">
          {msg('Ask the person who hosts or runs this server to reset it.')}
        </p>
      )}
    </>
  );
}
