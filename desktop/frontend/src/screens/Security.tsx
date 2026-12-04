import { useCallback, useEffect, useReducer, useState, type FormEvent } from 'react';
import { toast } from 'sonner';
import * as api from '@webmail/api/client';
import { ApiError, type TwoFactorEnrollment } from '@webmail/api/client';
import { AuthenticatorSetup } from '@webmail/components/auth/AuthenticatorSetup';
import { appPasswordRefusal, appPasswordsReducer, formatCredentialDate, initialAppPasswords, type AppPasswordRefusal } from '@webmail/lib/appPasswords';
import { useAuthStore } from '@webmail/stores/authStore';
import { useMailStore } from '@webmail/stores/mailStore';
import { Failed, Field, reason } from './controls';
import { relativeDay } from './mailbox';

function codeRefusal(error: unknown): string {
  if (error instanceof ApiError && error.code === 'invalid_totp') return 'That code is not right. Enter the newest one from your authenticator app.';
  if (error instanceof ApiError && error.code === 'invalid_recovery_code') return 'That recovery code is not right, or somebody used it already.';
  return reason(error, 'That code did not work.');
}

async function copy(text: string) {
  try { await navigator.clipboard.writeText(text); toast.success('Copied'); } catch { toast.error('Could not copy. Select the text instead.'); }
}

function SecondLock() {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [enrollment, setEnrollment] = useState<TwoFactorEnrollment | null>(null);
  const [turningOff, setTurningOff] = useState(false);
  const [recovery, setRecovery] = useState(false);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const load = useCallback(async () => {
    setError('');
    try { setEnabled((await api.getTwoFactorStatus()).data.enabled); } catch (problem) { setError(reason(problem, 'Could not load your security settings.')); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  const attempt = async (work: () => Promise<void>) => {
    setBusy(true); setError('');
    try { await work(); } catch (problem) { setError(codeRefusal(problem)); } finally { setBusy(false); }
  };
  const start = () => attempt(async () => { setEnrollment((await api.enrollTwoFactor()).data); setCode(''); });
  const confirm = (event: FormEvent) => { event.preventDefault(); void attempt(async () => { await api.confirmTwoFactor(code.trim()); setEnrollment(null); setCode(''); await load(); }); };
  const turnOff = (event: FormEvent) => { event.preventDefault(); void attempt(async () => { await api.disableTwoFactor(recovery ? { recovery_code: code.trim() } : { totp_code: code.trim() }); setTurningOff(false); setRecovery(false); setCode(''); await load(); }); };
  const cancel = () => { setEnrollment(null); setTurningOff(false); setRecovery(false); setCode(''); setError(''); };
  const problem = error && <p className="rm-error" role="alert">{error}</p>;

  if (enrollment) return <section className="rm-lock-setup" data-testid="lock-setup">
    <div><h2>1. Scan this with your phone</h2><AuthenticatorSetup secret={enrollment.secret} otpauthUrl={enrollment.otpauth_url} qrSize={190} /></div>
    <div><h2>2. Keep your recovery codes</h2><p>Each one works once if you lose your phone. You see them only now.</p><ul className="rm-codes">{enrollment.recovery_codes.map(item => <li key={item}><code>{item}</code></li>)}</ul><button type="button" className="rm-chip-button" onClick={() => void copy(enrollment.recovery_codes.join('\n'))}>Copy all codes</button></div>
    <form onSubmit={confirm}><h2>3. Type the code your phone shows</h2><Field label="Code"><input className="rm-input" inputMode="numeric" autoComplete="one-time-code" data-testid="lock-code" value={code} onChange={event => setCode(event.target.value)} /></Field>{problem}<div className="rm-buttons"><button className="rm-solid rm-button" data-testid="lock-confirm" disabled={busy || !code.trim()}>{busy ? 'Checking…' : 'Turn on'}</button><button type="button" className="rm-quiet rm-button" onClick={cancel}>Cancel</button></div></form>
  </section>;
  if (enabled === null) return error ? <section className="rm-lock-failed"><Failed retry={() => void load()}>{error}</Failed></section> : <div className="rm-card-loading" role="status" aria-label="Loading" />;
  if (!enabled) return <section className="rm-callout" data-testid="lock-off">
    <div><h2>Only a password guards your mail</h2><p>Add your phone as a second lock. It takes about one minute.</p>{problem}</div>
    <button className="rm-callout-button" data-testid="lock-start" disabled={busy} onClick={() => void start()}>{busy ? 'Starting…' : 'Add my phone'}</button>
  </section>;
  return <section className="rm-card" data-testid="lock-on">
    <div><h2>Your phone guards your mail too</h2><p>Signing in asks for a code from your phone. Mail apps need an app password instead of your own.</p></div>
    {!turningOff ? <button className="rm-chip-button" data-testid="lock-stop" onClick={() => { setTurningOff(true); setError(''); }}>Turn off</button>
      : <form className="rm-lock-off" onSubmit={turnOff}><Field label={recovery ? 'Recovery code' : 'Code from your phone'}><input className="rm-input" inputMode={recovery ? 'text' : 'numeric'} autoComplete="one-time-code" data-testid="lock-off-code" value={code} onChange={event => setCode(event.target.value)} /></Field>{problem}
        <div className="rm-buttons"><button className="rm-button rm-chip-danger" data-testid="lock-off-confirm" disabled={busy || !code.trim()}>{busy ? 'Turning off…' : 'Turn off'}</button><button type="button" className="rm-quiet rm-button" onClick={() => { setRecovery(value => !value); setCode(''); }}>{recovery ? 'Use a code from my phone' : 'Use a recovery code'}</button><button type="button" className="rm-quiet rm-button" onClick={cancel}>Cancel</button></div></form>}
  </section>;
}

function AppPasswords() {
  const account = useMailStore(state => (state.accounts.find(item => item.is_primary) ?? state.accounts[0])?.id);
  const logout = useAuthStore(state => state.logout);
  const [state, dispatch] = useReducer(appPasswordsReducer, initialAppPasswords);
  const [listed, setListed] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<AppPasswordRefusal | null>(null);
  const [tries, setTries] = useState(0);
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  useEffect(() => {
    if (!account) { setListed('ready'); return; }
    let active = true;
    setListed('loading');
    api.listAppPasswords(account).then(({ data }) => { if (active) { dispatch({ type: 'loaded', items: data ?? [] }); setListed('ready'); } }).catch(error => { if (!active) return; const refused = appPasswordRefusal(error); if (refused.signIn) setRefusal(refused); else setListed('failed'); });
    return () => { active = false; };
  }, [account, tries]);
  const attempt = async (work: () => Promise<void>) => { setBusy(true); setRefusal(null); try { await work(); } catch (error) { setRefusal(appPasswordRefusal(error)); } finally { setBusy(false); } };
  const make = (event: FormEvent) => {
    event.preventDefault();
    if (!account || !name.trim() || !password) return;
    const given = password;
    setPassword('');
    void attempt(async () => { dispatch({ type: 'created', created: (await api.createAppPassword(account, { name: name.trim(), password: given })).data }); setName(''); });
  };
  const remove = (id: number) => void attempt(async () => { await api.revokeAppPassword(account!, id); dispatch({ type: 'revoked', id }); toast.success('App password removed'); });
  const used = (at: string | null | undefined, made: string) => at ? `Last used ${relativeDay(at)}` : `Made ${formatCredentialDate(made)}, not used yet`;
  return <section className="rm-apps" aria-labelledby="app-passwords">
    <h2 id="app-passwords">App passwords</h2>
    <p>For mail apps that cannot use your phone lock. Each app gets its own.</p>
    {state.created && <div className="rm-secret" data-testid="app-secret" role="status"><p><b>Your password for {state.created.name}</b> Copy it now. You cannot see it again.</p><code data-ui-sensitive>{state.created.password}</code><div className="rm-buttons"><button className="rm-solid rm-button" onClick={() => void copy(state.created!.password)}>Copy</button><button className="rm-quiet rm-button" data-testid="app-secret-done" onClick={() => dispatch({ type: 'dismissed' })}>Done</button></div></div>}
    <ul>{state.items.map(item => <li key={item.id} data-testid={`app-password-${item.id}`}>
      <b>{item.name}</b><span>{state.confirmingRevoke === item.id ? 'Apps using it will stop working.' : used(item.last_used_at, item.created_at)}</span>
      {state.confirmingRevoke === item.id ? <><button className="rm-chip-button" disabled={busy} onClick={() => dispatch({ type: 'confirmRevoke', id: null })}>Keep</button><button className="rm-chip-button rm-chip-danger" data-testid={`app-remove-confirm-${item.id}`} disabled={busy} onClick={() => remove(item.id)}>Remove now</button></>
        : <button className="rm-chip-button rm-chip-danger" data-testid={`app-remove-${item.id}`} disabled={busy} onClick={() => dispatch({ type: 'confirmRevoke', id: item.id })}>Remove</button>}
    </li>)}{listed === 'ready' && !state.items.length && <li><span>No app has its own password yet.</span></li>}</ul>
    {listed === 'failed' && <Failed retry={() => setTries(tries + 1)}>Could not load your app passwords.</Failed>}
    <form className="rm-app-form" onSubmit={make}>
      <Field label="Name the app"><input className="rm-input" data-testid="app-name" placeholder="Tablet" maxLength={64} value={name} onChange={event => setName(event.target.value)} /></Field>
      <Field label="Your account password"><input className="rm-input" data-testid="app-account-password" data-ui-sensitive type="password" autoComplete="current-password" value={password} onChange={event => setPassword(event.target.value)} /></Field>
      <button className="rm-solid rm-button" data-testid="app-make" disabled={busy || !name.trim() || !password}>{busy ? 'Working…' : 'Make password'}</button>
    </form>
    {refusal && <div role="alert" className="rm-error"><p>{refusal.message}</p>{refusal.signIn && <button className="rm-chip-button" data-testid="app-sign-in" onClick={() => void logout()}>Sign in again</button>}</div>}
  </section>;
}

export function Security() {
  return <main className="rm-page rm-settings-main" data-testid="settings-security-page"><h1>Security</h1><SecondLock /><AppPasswords /></main>;
}
