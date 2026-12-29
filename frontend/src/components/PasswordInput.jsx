/** Password field with a show/hide button. Takes the props of <input>; the caller renders the label. */

import { useState } from 'react';
import { Icon } from './Icon';

export function PasswordInput(props) {
  const [shown, setShown] = useState(false);
  const label = shown ? 'Hide password' : 'Show password';
  return (
    <span className="password-field">
      <input {...props} className="input" type={shown ? 'text' : 'password'} spellCheck={false} autoCapitalize="none" />
      <button type="button" className="btn btn-icon" aria-label={label} title={label} onClick={() => setShown(s => !s)}>
        <Icon name={shown ? 'eyeOff' : 'eye'} />
      </button>
    </span>
  );
}
