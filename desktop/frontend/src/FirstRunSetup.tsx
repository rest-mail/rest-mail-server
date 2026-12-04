import { useState, type FormEvent } from 'react';
import { AuthenticatorSetup } from '@webmail/components/auth/AuthenticatorSetup';
import { useAuthStore } from '@webmail/stores/authStore';
import { identity, type SessionBinding, type TwoFactorEnrollment } from './session';
import { Brace } from './Brace';
import './sign-in.css';

export function FirstRunSetup({ session, onFinished }: { session: SessionBinding; onFinished: () => void }) {
  const steps = useAuthStore(state => state.setupRequired);
  const [planned] = useState(steps);
  const [email] = useState(() => useAuthStore.getState().user?.email);
  const [current, setCurrent] = useState('');
  const [password, setPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [challenge, setChallenge] = useState(false);
  const [enrollment, setEnrollment] = useState<TwoFactorEnrollment | null>(null);
  const [savedCodes, setSavedCodes] = useState(false);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const changingPassword = !challenge && steps[0] === 'password';
  const addingAuthenticator = !challenge && steps[0] === 'two_factor';

  async function sync() {
    const status = await session.Status();
    const user = identity(status);
    useAuthStore.setState({ user, isAuthenticated: !!user, sessionChecked: true, setupRequired: status.SetupRequired ?? [] });
    if (status.SignedIn && !status.SetupRequired?.length) onFinished();
  }

  async function run(action: () => Promise<void>) {
    setBusy(true); setError('');
    try { await action(); }
    catch (failure) { setError(failure instanceof Error ? failure.message : typeof failure === 'string' ? failure : 'Could not finish account setup. Try again.'); }
    finally { setBusy(false); }
  }

  function changePassword(event: FormEvent) {
    event.preventDefault();
    if (password !== confirmation) { setError('The new passwords do not match.'); return; }
    if (new TextEncoder().encode(password).length < 12) { setError('Use at least 12 characters for your password.'); return; }
    void run(async () => {
      const result = await session.ChangePassword(current, password);
      setCurrent(''); setPassword(''); setConfirmation('');
      setCode(''); setChallenge(result.NeedsTOTP);
      if (!result.NeedsTOTP) await sync();
    });
  }

  function verify(event: FormEvent) {
    event.preventDefault();
    if (!challenge && !savedCodes) return;
    void run(async () => {
      if (challenge) await session.SubmitTOTP(code.trim());
      else await session.ConfirmTwoFactor(code.trim());
      setCode(''); setChallenge(false); setEnrollment(null); setSavedCodes(false);
      await sync();
    });
  }

  const plan = [...(planned.includes('password') ? ['New password'] : []), ...(planned.includes('two_factor') ? ['Phone app', 'Spare codes'] : [])];
  const done = planned.includes('password') && steps[0] !== 'password' ? 1 : 0;
  const reached = changingPassword ? 1 : done + (enrollment ? 2 : 1);

  return <main className="desktop-signin desktop-setup">
    <div className="desktop-braced-sheet">
    <aside>
      <span className="desktop-setup-mark"><Brace side="left" /><Brace side="right" /></span>
      <h1 id="setup-heading">Finish account setup</h1>
      <p className="desktop-signin-description">{email}</p>
      <ol>{plan.map((step, index) => <li key={step} data-state={index < done ? 'done' : index < reached ? 'now' : 'later'} aria-current={index >= done && index < reached ? 'step' : undefined}><span aria-hidden="true">{index < done ? '✓' : index + 1}</span>{step}</li>)}</ol>
      <button data-testid="setup-signout" className="desktop-signin-back" disabled={busy} onClick={() => void run(async () => { await session.SignOut(); useAuthStore.setState({ user: null, isAuthenticated: false, setupRequired: [] }); onFinished(); })}>Back to sign in</button>
    </aside>
    <section className="desktop-signin-sheet desktop-setup-sheet" aria-labelledby="setup-heading">
      {!enrollment && <h2>{changingPassword ? 'Choose a new password' : challenge ? 'Type the code from your phone' : addingAuthenticator ? 'Add your phone as a second lock' : 'Almost there'}</h2>}
      {!enrollment && <p className="desktop-setup-intro">{changingPassword ? 'First, choose a password only you know.' : challenge ? 'Enter your current authenticator code to continue.' : addingAuthenticator ? 'Protect your account with an authenticator before opening your mail.' : busy ? 'Finishing account setup…' : 'This server requires an additional setup step. Contact your administrator.'}</p>}
      {changingPassword ? <form onSubmit={changePassword}>
        <label>Current password<input data-testid="setup-current-password" className="desktop-input" type="password" autoComplete="current-password" value={current} onChange={event => setCurrent(event.target.value)} required /></label>
        <label>New password<input data-testid="setup-new-password" className="desktop-input" type="password" autoComplete="new-password" minLength={12} value={password} onChange={event => setPassword(event.target.value)} required /></label>
        <label>Confirm new password<input data-testid="setup-confirm-password" className="desktop-input" type="password" autoComplete="new-password" minLength={12} value={confirmation} onChange={event => setConfirmation(event.target.value)} required /></label>
        <button data-testid="setup-change-password" className="desktop-primary" disabled={busy}>{busy ? 'Changing password…' : 'Change password'}</button>
      </form> : challenge || enrollment ? <form onSubmit={verify}>
        {enrollment && <div className="desktop-setup-parts">
          <div><h2>Scan with your phone</h2><p className="desktop-setup-intro">Any authenticator app works.</p><div data-ui-sensitive="true" data-testid="setup-authenticator"><AuthenticatorSetup secret={enrollment.Secret} otpauthUrl={enrollment.OTPAuthURL} qrSize={200} /></div></div>
          <div><h2>Save your spare codes</h2><p className="desktop-setup-intro">Each one lets you in once if you lose your phone. You see them only now.</p>
          <pre data-ui-sensitive="true" data-testid="setup-recovery-codes" className="desktop-recovery-codes">{enrollment.RecoveryCodes.join('\n')}</pre>
          <label className="desktop-setup-check"><input data-testid="setup-codes-saved" type="checkbox" checked={savedCodes} onChange={event => setSavedCodes(event.target.checked)} />I have saved my spare codes</label></div>
        </div>}
        <div className="desktop-setup-finish"><label>6-digit code from your phone app<input data-testid="setup-totp" data-ui-sensitive="true" className="desktop-input desktop-totp" autoComplete="one-time-code" inputMode="numeric" pattern="[0-9]{6}" maxLength={6} value={code} onChange={event => setCode(event.target.value)} required /></label>
        <button data-testid="setup-verify" className="desktop-primary" disabled={busy || (!challenge && !savedCodes)}>{busy ? 'Checking…' : 'Open my mail'}</button></div>
      </form> : addingAuthenticator ? <button data-testid="setup-enroll" className="desktop-primary" disabled={busy} onClick={() => void run(async () => { setEnrollment(await session.EnrollTwoFactor()); setCode(''); setSavedCodes(false); })}>{busy ? 'Starting…' : 'Add my phone'}</button> : null}
      {error && <p role="alert" className="desktop-signin-error">{error}</p>}
    </section>
    </div>
  </main>;
}
