import { msg } from '@nb/i18n';
import type { Dispatch, Ref, SetStateAction } from 'react';
import './connect.css';

export type MfaCodeMode = 'authenticator' | 'recovery';

export interface MfaCodeFieldProps {
  mode: MfaCodeMode;
  onModeChange: Dispatch<SetStateAction<MfaCodeMode>>;
  value: string;
  onChange: (value: string) => void;
  autoFocus?: boolean;
  inputRef?: Ref<HTMLInputElement>;
  /** For a place that only takes the authenticator's code, such as confirming a new setup. */
  hideModeSwitch?: boolean;
}

/**
 * The second sign-in step's code box: six digits from an authenticator app, or (on request) one
 * of the recovery codes, which have letters and so need the full keyboard.
 */
export function MfaCodeField({ mode, onModeChange, value, onChange, autoFocus = true, inputRef, hideModeSwitch = false }: MfaCodeFieldProps) {
  const authenticator = mode === 'authenticator';
  return (
    <div className="connect-stack">
      <label className="connect-field">
        <span>{authenticator ? msg('Authentication code') : msg('Recovery code')}</span>
        <input
          ref={inputRef}
          type="text"
          name="code"
          inputMode={authenticator ? 'numeric' : 'text'}
          autoComplete="one-time-code"
          autoCapitalize="characters"
          spellCheck={false}
          required
          autoFocus={autoFocus}
          maxLength={authenticator ? 7 : 12}
          placeholder={authenticator ? '123456' : undefined}
          value={value}
          onChange={(e) => onChange(e.target.value)}
        />
      </label>
      <p className="connect-muted">
        {authenticator
          ? msg('Enter the 6-digit code from your authenticator app.')
          : msg('Enter one of the recovery codes you saved when you turned on two-factor authentication. Each works once.')}
      </p>
      {!hideModeSwitch && (
      <button
        type="button"
        className="btn connect-link"
        onClick={() => {
          onChange('');
          onModeChange(authenticator ? 'recovery' : 'authenticator');
        }}
      >
        {authenticator ? msg('Use a recovery code instead') : msg('Use an authenticator code instead')}
      </button>
      )}
    </div>
  );
}
