// Whether others on the network can use this computer's server, and the button that lets them. It is
// the last step of setup and part of the status screen.
import { msg } from '@nb/i18n';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { answerText, askingText, networkSituation, situationText } from './networkText';
import { refusalText } from './SetupScreens';
import type { HostNetworkControls } from './useHostNetwork';

interface Props {
  controls: HostNetworkControls;
  /** The last step of setup: allowing is the main button, and there is nobody to shut out yet. */
  step?: boolean;
  /** Who is connected now, for the question before shutting them out. */
  others?: { people: number; elsewhere: boolean };
  /** The notice above has the button that allows. */
  allowAbove?: boolean;
  /** The step's own buttons, beside the panel's. */
  children?: ReactNode;
}

export function NetworkPanel({ controls, step, others, allowAbove, children }: Props) {
  const { network, asking, closing, answer, copied, refused, allow, onlyThisComputer, copy } = controls;
  const situation = network && networkSituation(network);
  const said = refused ? refusalText(refused) : answer && answerText(answer);
  const [confirming, setConfirming] = useState(false);
  const keep = useRef<HTMLButtonElement>(null);
  useEffect(() => keep.current?.focus(), [confirming]);
  const connected = !!others && (others.people > 0 || others.elsewhere);

  if (confirming && others) {
    return (
      <div role="group" aria-labelledby="host-only-question" aria-describedby="host-only-effect">
        <p id="host-only-question" className="host-now">
          {others.people
            ? msg('{count, plural, one {# other person is connected.} other {# other people are connected.}} Stop letting others connect?', { count: others.people })
            : msg('Another device is connected. Stop letting others connect?')}
        </p>
        <p id="host-only-effect">{msg('They can keep working on documents they have opened. Their changes are kept on their computers and sync when you let them connect again.')}</p>
        <div className="host-network-actions">
          <button type="button" className="btn small" ref={keep} onClick={() => setConfirming(false)}>
            {msg('Keep letting them connect')}
          </button>
          <button
            type="button"
            className="btn small primary"
            onClick={() => {
              setConfirming(false);
              onlyThisComputer();
            }}
          >
            {msg('Stop letting others connect')}
          </button>
        </div>
      </div>
    );
  }
  return (
    <>
      {situation ? <p>{situationText(situation)}</p> : <p>{msg('Loading…')}</p>}
      {said && !asking && (
        <p className="host-error" role="alert">
          {said}
        </p>
      )}
      {asking && <p role="status">{askingText(closing)}</p>}
      {copied !== null && <p role="status">{copied ? msg('Copied.') : msg('That could not be done. Try again.')}</p>}
      <div className={step ? 'actions' : 'host-network-actions'}>
        {children}
        <button type="button" className={step ? 'btn' : 'btn small'} onClick={copy}>
          {msg('Copy details for IT')}
        </button>
        {!step && (network?.chosen || network?.listening) && (
          <button type="button" className="btn small" disabled={asking} onClick={() => (connected ? setConfirming(true) : onlyThisComputer())}>
            {msg('Stop letting others connect')}
          </button>
        )}
        {(situation !== 'open' || network?.rule === 'unknown') && !allowAbove && (
          <button type="button" className={step ? 'btn primary' : 'btn small'} disabled={!network || asking} onClick={allow}>
            {msg('Allow on this network')}
          </button>
        )}
      </div>
    </>
  );
}
