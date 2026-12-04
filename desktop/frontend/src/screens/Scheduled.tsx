import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import * as api from '@webmail/api/client';
import { displayAddress } from '@webmail/lib/addressDisplay';
import { CANCELLED_OUTCOME, canCancel, cancelPrompt, recipientsOf, withoutCancelled, type ScheduledMessage } from '@webmail/lib/scheduledSend';
import { counts } from './mailbox';
import { Failed, reason } from './controls';

const startOfDay = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
const clock = (date: Date) => date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const fullDay = (date: Date) => date.toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long' });

export function whenLabel(at: Date, now = new Date()): string {
  const days = Math.round((startOfDay(at) - startOfDay(now)) / 86_400_000);
  return days === 0 ? 'Today' : days === 1 ? 'Tomorrow' : days === -1 ? 'Yesterday' : days > 1 ? `In ${days} days` : `${-days} days ago`;
}

const words = ['No', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine'];
const count = (number: number) => words[number] ?? String(number);
export function scheduledLine(waiting: number, stuck: number): string {
  if (!waiting && !stuck) return '';
  const going = waiting ? `${count(waiting)} ${waiting === 1 ? 'message goes' : 'messages go'} out on time.` : '';
  const need = stuck ? `${going ? count(stuck) : `${count(stuck)} ${stuck === 1 ? 'message' : 'messages'}`} ${stuck === 1 ? 'needs' : 'need'} you.` : '';
  return [going, need].filter(Boolean).join(' ');
}

const people = (message: ScheduledMessage) => {
  const all = recipientsOf(message).map(displayAddress);
  return all.length > 1 ? `${all.slice(0, -1).join(', ')} and ${all[all.length - 1]}` : all[0] ?? 'nobody yet';
};

export function Scheduled() {
  const [items, setItems] = useState<ScheduledMessage[] | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState<number | null>(null);
  const load = async () => {
    setError('');
    try { setItems((await api.listScheduledMessages()).data ?? []); } catch (problem) { setItems([]); setError(reason(problem, 'Could not load scheduled messages.')); }
  };
  useEffect(() => { void load(); }, []);
  const cancel = async (item: ScheduledMessage) => {
    if (!window.confirm(cancelPrompt(item))) return;
    setBusy(item.id);
    try {
      await api.cancelScheduledMessage(item.id);
      setItems(current => { const next = withoutCancelled(current ?? [], item.id); counts.set({ scheduled: next.length }); return next; });
      toast.success('It will not be sent', { description: CANCELLED_OUTCOME });
    } catch (problem) { toast.error(reason(problem, 'Could not cancel it')); void load(); }
    finally { setBusy(null); }
  };
  const stuck = (items ?? []).filter(item => item.status === 'held');
  const going = (items ?? []).filter(item => item.status !== 'held');
  const button = (item: ScheduledMessage, className: string) => canCancel(item) && <button className={className} data-testid={`scheduled-cancel-${item.id}`} disabled={busy === item.id} onClick={() => void cancel(item)}>{busy === item.id ? 'Cancelling…' : 'Cancel sending'}</button>;
  return <main className="rm-page rm-scheduled" data-testid="scheduled-page">
    <h1>Scheduled</h1>
    <p className="rm-lead" hidden={!!error}>{items === null ? 'Loading…' : scheduledLine(going.length, stuck.length) || 'Nothing is waiting to go out. Use Send later while you write to add one.'}</p>
    {error && <Failed retry={() => void load()}>{error}</Failed>}
    {stuck.map(item => { const at = new Date(item.scheduled_at); return <section className="rm-callout" key={item.id} data-testid={`scheduled-${item.id}`}>
      <div><h2>{item.subject || '(no subject)'} did not go out</h2><p>To {people(item)}, planned for {fullDay(at)} at {clock(at)}. {item.last_error ? `Your server says: ${item.last_error}.` : 'Your server’s send limit is holding it back.'}</p></div>
      {button(item, 'rm-callout-button')}
    </section>; })}
    <ol className="rm-timeline">{going.map((item, index) => { const at = new Date(item.scheduled_at); return <li key={item.id} data-testid={`scheduled-${item.id}`} data-next={index === 0}>
      <div><b>{whenLabel(at)}</b><span>{fullDay(at)}</span></div><i aria-hidden="true" />
      <div><h2>{clock(at)}</h2><b>{item.subject || '(no subject)'}</b><span>To {people(item)}{item.status === 'sending' ? ', sending now' : ''}</span>{item.last_error && <span className="rm-error">{item.last_error}</span>}</div>
      {button(item, 'rm-quiet')}
    </li>; })}</ol>
    {!!items?.length && <p className="rm-muted">Times are shown for {Intl.DateTimeFormat().resolvedOptions().timeZone}.</p>}
  </main>;
}
