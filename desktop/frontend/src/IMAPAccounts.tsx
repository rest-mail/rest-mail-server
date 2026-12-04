import { useState, type FormEvent } from 'react';
import { Call } from '@wailsio/runtime';
import { useAuthStore } from '@webmail/stores/authStore';
import { useMailStore } from '@webmail/stores/mailStore';
import { Field } from './screens/controls';
import { identity, type SessionBinding } from './session';

export interface IMAPAccount {
  id: number;
  type: 'imap' | 'restmail';
  address: string;
  host: string;
  port: number;
  username: string;
  smtp_host: string;
  smtp_port: number;
}

export interface IMAPAccountInput {
  host: string; port: number; username: string; password: string;
  smtp_host: string; smtp_port: number; address: string;
}

export const accounts = {
  add: (input: IMAPAccountInput) => Call.ByName('main.Accounts.AddIMAPAccount', input) as Promise<IMAPAccount>,
  list: () => Call.ByName('main.Accounts.ListAccounts') as Promise<IMAPAccount[]>,
  remove: (id: number) => Call.ByName('main.Accounts.RemoveIMAPAccount', id) as Promise<void>,
};

export function IMAPAccountForm({ session, onClose }: { session: SessionBinding; onClose: () => void }) {
  const [host, setHost] = useState('');
  const [port, setPort] = useState(993);
  const [smtpHost, setSMTPHost] = useState('');
  const [smtpPort, setSMTPPort] = useState(587);
  const [username, setUsername] = useState('');
  const [address, setAddress] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault(); setBusy(true); setError('');
    try {
      await accounts.add({ host: host.trim(), port, username: username.trim(), password, smtp_host: smtpHost.trim(), smtp_port: smtpPort, address: address.trim() });
      setPassword('');
      const user = identity(await session.Status());
      useAuthStore.setState({ user, isAuthenticated: !!user, sessionChecked: true, setupRequired: [] });
      await useMailStore.getState().loadAccounts();
      onClose();
    } catch {
      setPassword('');
      setError('Could not add account. Check server settings, credentials and system keychain access. Both servers must support verified TLS.');
    } finally { setBusy(false); }
  }

  const server = (label: 'IMAP' | 'SMTP', value: string, change: (value: string) => void) => <Field label={`${label} server`}><input aria-label={`${label} server`} className="rm-input" autoCapitalize="none" spellCheck={false} value={value} onChange={event => change(event.target.value)} required /></Field>;
  const security = (label: 'IMAP' | 'SMTP', value: number, change: (value: number) => void, choices: [number, string][]) => <Field label="Port and security"><select aria-label={`${label} port`} className="rm-select" value={value} onChange={event => change(Number(event.target.value))}>{choices.map(([number, name]) => <option key={number} value={number}>{number}, {name}</option>)}</select></Field>;
  return <form className="rm-add-form" aria-label="Add IMAP account" onSubmit={submit}>
    <div className="rm-two">
      <Field label="Email address"><input aria-label="IMAP email address" className="rm-input" type="email" value={address} onChange={event => setAddress(event.target.value)} required /></Field>
      <Field label="Password"><input aria-label="IMAP password" data-ui-sensitive className="rm-input" type="password" autoComplete="current-password" value={password} onChange={event => setPassword(event.target.value)} required /></Field>
      <Field label="Username"><input aria-label="IMAP username" className="rm-input" autoComplete="username" autoCapitalize="none" spellCheck={false} value={username} onChange={event => setUsername(event.target.value)} required /></Field>
      <p className="rm-beside">Your password stays in this computer’s keychain. Mail travels only over checked TLS.</p>
    </div>
    <div className="rm-ways">
      <fieldset><legend>Getting mail</legend>{server('IMAP', host, setHost)}{security('IMAP', port, setPort, [[993, 'TLS'], [143, 'STARTTLS']])}</fieldset>
      <fieldset><legend>Sending mail</legend>{server('SMTP', smtpHost, setSMTPHost)}{security('SMTP', smtpPort, setSMTPPort, [[587, 'STARTTLS'], [465, 'TLS']])}</fieldset>
    </div>
    {error && <p className="rm-error" role="alert">{error}</p>}
    <div className="rm-buttons"><button className="rm-solid rm-button" data-testid="imap-submit" disabled={busy}>{busy ? 'Connecting…' : 'Add account'}</button><button type="button" className="rm-quiet rm-button" disabled={busy} onClick={onClose}>Cancel</button></div>
  </form>;
}
