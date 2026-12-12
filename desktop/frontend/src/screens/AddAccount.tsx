import { useState, type FormEvent } from 'react';
import { toast } from 'sonner';
import * as api from '@webmail/api/client';
import { useMailStore } from '@webmail/stores/mailStore';
import { useUIStore } from '@webmail/stores/uiStore';
import { IMAPAccountForm } from '../IMAPAccounts';
import type { SessionBinding } from '../session';
import { Field, reason } from './controls';

/** Links another REST Mail account: the same proof as signing in to it, its phone code included. */
function RestAccount({ onClose }: { onClose: () => void }) {
  const [address, setAddress] = useState('');
  const [password, setPassword] = useState('');
  const [name, setName] = useState('');
  const [code, setCode] = useState('');
  const [needsCode, setNeedsCode] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true); setError('');
    try {
      await api.linkAccount({ address: address.trim(), password, display_name: name.trim(), ...(needsCode ? { totp_code: code.trim() } : {}) });
      toast.success('Account added');
      await useMailStore.getState().loadAccounts();
      onClose();
    } catch (problem) {
      const why = problem instanceof api.ApiError ? problem.code : '';
      if (why === 'totp_required') { setNeedsCode(true); setError('That account has a second lock. Type the code from its phone.'); }
      else if (why === 'invalid_totp') { setNeedsCode(true); setCode(''); setError('That code is not right. Type the newest one.'); }
      else if (why === 'invalid_credentials') setError('That address and password do not belong together.');
      else setError(reason(problem, 'Could not add the account.'));
    } finally { setBusy(false); }
  };
  return <form className="rm-add-form" onSubmit={submit} aria-label="Add REST Mail account">
    <div className="rm-two">
      <Field label="Email address"><input className="rm-input" type="email" required autoComplete="username" data-testid="link-address" value={address} onChange={event => setAddress(event.target.value)} /></Field>
      <Field label="Password"><input className="rm-input" type="password" required data-ui-sensitive autoComplete="current-password" data-testid="link-password" value={password} onChange={event => setPassword(event.target.value)} /></Field>
      <Field label="Your name" hint="Optional. Shown to people you write to."><input className="rm-input" data-testid="link-name" value={name} onChange={event => setName(event.target.value)} /></Field>
      {needsCode && <Field label="Code from that account's phone"><input className="rm-input" required inputMode="numeric" autoComplete="one-time-code" data-testid="link-code" value={code} onChange={event => setCode(event.target.value)} /></Field>}
    </div>
    {error && <p className="rm-error" role="alert">{error}</p>}
    <div className="rm-buttons"><button className="rm-solid rm-button" data-testid="link-submit" disabled={busy}>{busy ? 'Adding…' : 'Add account'}</button><button type="button" className="rm-quiet rm-button" disabled={busy} onClick={onClose}>Cancel</button></div>
  </form>;
}

export function AddAccount({ session }: { session: SessionBinding }) {
  const [kind, setKind] = useState<'rest' | 'imap'>('rest');
  const close = () => useUIStore.getState().setView('mail');
  return <main className="rm-page rm-settings-main" data-testid="settings-add-page">
    <h1>Add an account</h1>
    <div className="rm-kinds" role="radiogroup" aria-label="Account type">
      <button type="button" role="radio" data-testid="add-rest" aria-checked={kind === 'rest'} onClick={() => setKind('rest')}><b>REST Mail</b><span>Your server runs REST Mail</span></button>
      <button type="button" role="radio" data-testid="add-imap" aria-checked={kind === 'imap'} onClick={() => setKind('imap')}><b>Any other mail</b><span>Uses IMAP and SMTP</span></button>
    </div>
    {kind === 'rest' ? <RestAccount onClose={close} /> : <IMAPAccountForm session={session} onClose={close} />}
  </main>;
}
