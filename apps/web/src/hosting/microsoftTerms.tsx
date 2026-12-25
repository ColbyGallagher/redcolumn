// ┌──────────────────────────────────────────────────────────────────────────────────────────────┐
// │ WORDING THE MAINTAINER MUST APPROVE before hosting is released.                              │
// │ Microsoft's licence lets its runtime files be passed on only to people who agree to terms    │
// │ that protect them (apps/desktop/scripts/package-postgres.mjs). This is the one place that    │
// │ text is written.                                                                             │
// └──────────────────────────────────────────────────────────────────────────────────────────────┘
import { msg } from '@nb/i18n';

const MICROSOFT_TERMS_URL = 'https://visualstudio.microsoft.com/license-terms/';

export function MicrosoftTerms({ agreed, onAgree }: { agreed: boolean; onAgree: (agreed: boolean) => void }) {
  return (
    <fieldset className="host-terms">
      <legend>{msg('Files made by Microsoft')}</legend>
      <p id="host-terms-text">
        {msg('The download includes three files made by Microsoft that the database needs. They remain Microsoft’s. You may use them only to run this software, you may not change them, take them apart or pass them on by themselves, and Microsoft gives no warranty for them.')}
      </p>
      <p>
        <a href={MICROSOFT_TERMS_URL} target="_blank" rel="noopener noreferrer">
          {msg('Read Microsoft’s licence terms')}
        </a>
      </p>
      <label className="host-check">
        <input type="checkbox" checked={agreed} aria-describedby="host-terms-text" onChange={(e) => onAgree(e.target.checked)} />
        <span>{msg('I agree to these terms for Microsoft’s files')}</span>
      </label>
    </fieldset>
  );
}
