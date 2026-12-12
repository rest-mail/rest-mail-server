import { useEffect, useState, type FormEvent } from 'react';
import { toast } from 'sonner';
import * as api from '@webmail/api/client';
import { displayAddress } from '@webmail/lib/addressDisplay';
import { useMailStore } from '@webmail/stores/mailStore';
import { Braces } from './Braces';
import { Failed, Field, Switch, reason } from './controls';

const day = (value: string) => new Date(`${value}T12:00:00`).toLocaleDateString([], { day: 'numeric', month: 'long' });
export function awayLine(on: boolean, from: string, until: string): string {
  if (!on) return 'Off';
  if (from && until) return `On from ${day(from)} to ${day(until)}`;
  if (from) return `On from ${day(from)}`;
  return until ? `On until ${day(until)}` : 'On until you turn it off';
}

export function Away() {
  const { activeAccountId, accounts } = useMailStore();
  const account = accounts.find(item => item.id === activeAccountId);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [on, setOn] = useState(false);
  const [subject, setSubject] = useState('');
  const [body, setBody] = useState('');
  const [from, setFrom] = useState('');
  const [until, setUntil] = useState('');
  useEffect(() => {
    if (!activeAccountId) return;
    let active = true;
    setLoaded(false); setError('');
    api.getVacation(activeAccountId).then(({ data }) => {
      if (!active) return;
      if (data) { setOn(data.enabled); setSubject(data.subject || ''); setBody(data.body || ''); setFrom(data.start_date?.split('T')[0] || ''); setUntil(data.end_date?.split('T')[0] || ''); }
      setLoaded(true);
    }).catch(problem => { if (active) setError(reason(problem, 'Could not load your away reply.')); });
    return () => { active = false; };
  }, [activeAccountId, attempt]);
  const store = async (enabled: boolean) => {
    if (!activeAccountId) return;
    setBusy(true);
    try {
      await api.setVacation(activeAccountId, { enabled, subject, body, start_date: from || undefined, end_date: until || undefined });
      toast.success(enabled ? 'Away reply is on' : 'Away reply is saved and off');
    } catch (error) { toast.error(reason(error, 'Could not save your away reply')); }
    finally { setBusy(false); }
  };
  const clear = async () => {
    if (!activeAccountId) return;
    setBusy(true);
    try {
      await api.disableVacation(activeAccountId);
      setOn(false); setSubject(''); setBody(''); setFrom(''); setUntil('');
      toast.success('Away reply deleted');
    } catch (error) { toast.error(reason(error, 'Could not delete your away reply')); }
    finally { setBusy(false); }
  };
  const submit = (event: FormEvent) => { event.preventDefault(); void store(on); };
  const name = account?.display_name || displayAddress(account?.address ?? '');
  if (error) return <main className="rm-page rm-settings-main" data-testid="settings-away-page"><h1>Away reply</h1><Failed retry={() => setAttempt(attempt + 1)}>{error}</Failed></main>;
  return <main className="rm-page rm-settings-main rm-away" data-testid="settings-away-page">
    <form onSubmit={submit} aria-busy={!loaded}>
      <h1>Away reply</h1>
      <div className="rm-away-state" data-on={on}><b>{awayLine(on, from, until)}</b><Switch label="Away reply" testId="away-enabled" checked={on} disabled={!loaded} onChange={setOn} /></div>
      <div className="rm-two"><Field label="First day"><input className="rm-input" type="date" data-testid="away-from" value={from} max={until || undefined} onChange={event => setFrom(event.target.value)} /></Field><Field label="Last day"><input className="rm-input" type="date" data-testid="away-until" value={until} min={from || undefined} onChange={event => setUntil(event.target.value)} /></Field></div>
      <Field label="Subject"><input className="rm-input" data-testid="away-subject" value={subject} onChange={event => setSubject(event.target.value)} /></Field>
      <Field label="Message"><textarea className="rm-input rm-area" data-testid="away-body" rows={6} value={body} onChange={event => setBody(event.target.value)} /></Field>
      <div className="rm-buttons"><button className="rm-solid rm-button" data-testid="away-save" disabled={busy || !loaded}>{busy ? 'Saving…' : 'Save'}</button>{(subject || body || from || until) && <button type="button" className="rm-quiet rm-button" data-testid="away-delete" disabled={busy} onClick={() => void clear()}>Delete</button>}</div>
    </form>
    <aside aria-label="Preview"><p>This is what people get</p>
      <Braces><b>{name}</b>{account?.display_name && <small>{displayAddress(account.address)}</small>}<h2>{subject || 'Your subject'}</h2><div className="rm-text">{body || 'Your message shows here.'}</div></Braces>
    </aside>
  </main>;
}
