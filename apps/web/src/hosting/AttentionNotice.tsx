// The "needs your attention" notice: the same list wherever it is shown (attention.ts), each with the
// button that sees to it. Windows is asked for permission only when its button is pressed.
import { msg } from '@nb/i18n';
import { useId } from 'react';
import { attentionText, type Attention } from './attention';
import { answerText, askingText } from './networkText';
import type { HostNetworkControls } from './useHostNetwork';
import './attention.css';

interface Props {
  items: readonly Attention[];
  controls: HostNetworkControls;
  onFix: (id: Exclude<Attention['id'], 'network'>) => void;
  /** Offered beside the network item. */
  onOnlyThisComputer?: () => void;
  /** Said by nothing else here: what came of asking Windows. */
  sayAnswer?: boolean;
  id?: string;
}

export function AttentionNotice({ items, controls, onFix, onOnlyThisComputer, sayAnswer, id }: Props) {
  const own = useId();
  const heading = `${id ?? own}-heading`;
  if (!items.length) return null;
  const answer = sayAnswer && controls.answer ? answerText(controls.answer) : null;
  return (
    <section className="host-attention" id={id} aria-labelledby={heading} data-testid="host-attention">
      <p id={heading} className="host-attention-heading">
        {msg('Needs your attention')}
      </p>
      <ul>
        {items.map((item, index) => {
          const { title, fix } = attentionText(item);
          return (
            <li key={item.id} data-attention={item.id} data-certain={item.certain}>
              <span className="host-attention-title">{title}</span>
              <span className="host-attention-actions">
                <button
                  type="button"
                  className={index === 0 ? 'btn primary' : 'btn'}
                  disabled={item.id === 'network' && controls.asking}
                  onClick={() => (item.id === 'network' ? controls.allow() : onFix(item.id))}
                >
                  {fix}
                </button>
                {item.id === 'network' && onOnlyThisComputer && (
                  <button type="button" className="btn" disabled={controls.asking} onClick={onOnlyThisComputer}>
                    {msg('Only this computer for now')}
                  </button>
                )}
              </span>
            </li>
          );
        })}
      </ul>
      {sayAnswer && controls.asking && <p role="status">{askingText(false)}</p>}
      {answer && !controls.asking && (
        <p className="host-attention-answer" role="alert">
          {answer}
        </p>
      )}
    </section>
  );
}
