// One field of a form: its label above, the box, what helps with it and what is wrong with it, linked to
// it. A password can be shown and hidden again. The look is forms.css.
import { msg } from '@nb/i18n';
import { useId, useState, type InputHTMLAttributes, type ReactNode, type Ref } from 'react';
import './connect.css';

export interface FormFieldProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'onChange' | 'value' | 'className'> {
  label: ReactNode;
  value: string;
  onChange: (value: string) => void;
  error?: ReactNode;
  /** The error is news, to be read out as it appears: what a server answered. */
  alert?: boolean;
  /** Changes with each answer, so that the same error a second time is a new element, and read out again. */
  errorKey?: number;
  hint?: ReactNode;
  inputRef?: Ref<HTMLInputElement>;
  /** `host-field` in the hosting window, which styles its hints and errors. */
  className?: 'connect-field' | 'host-field';
}

export function FormField({ label, value, onChange, error, alert, errorKey, hint, inputRef, id, type = 'text', className = 'connect-field', 'aria-describedby': also, ...input }: FormFieldProps) {
  const own = useId();
  const field = id ?? own;
  const [shown, setShown] = useState(false);
  const password = type === 'password';
  const described = [error && `${field}-error`, hint && `${field}-hint`, also].filter(Boolean).join(' ');
  const host = className === 'host-field';
  return (
    <div className={`rc-field ${className}`}>
      <label id={`${field}-label`} htmlFor={field}>
        {label}
      </label>
      <div className="rc-input">
        <input
          {...input}
          id={field}
          ref={inputRef}
          type={password && shown ? 'text' : type}
          autoCapitalize={password ? 'none' : input.autoCapitalize}
          spellCheck={password ? false : input.spellCheck}
          value={value}
          aria-invalid={error ? true : undefined}
          aria-describedby={described || undefined}
          onChange={(e) => onChange(e.target.value)}
        />
        {password && (
          // Named without the word "password", so that the box alone has its label's name.
          <button type="button" className="btn rc-reveal" aria-controls={field} aria-describedby={`${field}-label`} onClick={() => setShown((s) => !s)}>
            {shown ? msg('Hide') : msg('Show')}
          </button>
        )}
      </div>
      {hint && (
        <p id={`${field}-hint`} className={host ? 'host-hint' : 'rc-hint'}>
          {hint}
        </p>
      )}
      {error && (
        <p key={errorKey} id={`${field}-error`} className={host ? 'host-error' : 'connect-error'} role={alert ? 'alert' : undefined}>
          {error}
        </p>
      )}
    </div>
  );
}
