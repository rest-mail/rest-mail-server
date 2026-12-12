import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import * as api from '@webmail/api/client';
import type { QuarantineItem } from '@webmail/api/client';
import { displayAddress } from '@webmail/lib/addressDisplay';
import { formatListDate } from '@webmail/lib/listDate';
import { useMailStore } from '@webmail/stores/mailStore';
import { BraceDivider } from './BraceDivider';
import { counts, longDate } from './mailbox';
import { Failed, reason } from './controls';

/** Why the server held a message, said so that nobody needs to know what DMARC is. */
export function heldReason(item: Pick<QuarantineItem, 'quarantine_reason' | 'sender'>): { short: string; long: string; tone: 'bad' | 'warn' } {
  const why = item.quarantine_reason.toLowerCase(), domain = displayAddress(item.sender).split('@')[1] ?? 'the sender';
  if (/virus|malware/.test(why)) return { short: 'Contains a virus', long: 'The virus scanner found something harmful in this mail. Delete it unless you are certain that the scanner is wrong.', tone: 'bad' };
  if (/dmarc|spf|dkim|auth|spoof/.test(why)) return { short: 'Sender could not be confirmed', long: `This mail says it comes from ${domain}, but that domain did not vouch for it. Somebody else may have written it.`, tone: 'bad' };
  if (/spam/.test(why)) return { short: 'Looks like spam', long: 'The spam filter thinks this is unwanted mail. If you know the sender, move it to your inbox.', tone: 'warn' };
  return { short: `Held: ${item.quarantine_reason.replace(/_/g, ' ')}`, long: 'A filter on your server held this mail back.', tone: 'warn' };
}

export function Held() {
  const account = useMailStore(state => state.activeAccountId);
  const list = useRef<HTMLElement>(null);
  const [items, setItems] = useState<QuarantineItem[] | null>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!account) return;
    let active = true;
    setItems(null); setError('');
    api.listQuarantine(account).then(({ data }) => { if (active) { setItems(data ?? []); setSelected(data?.[0]?.id ?? null); } }).catch(problem => { if (active) { setItems([]); setError(reason(problem, 'Could not load held mail.')); } });
    return () => { active = false; };
  }, [account, attempt]);
  const item = items?.find(entry => entry.id === selected) ?? null;
  const gone = (id: number) => setItems(current => {
    const index = (current ?? []).findIndex(entry => entry.id === id), next = (current ?? []).filter(entry => entry.id !== id);
    counts.set({ held: next.length });
    setSelected((next[index] ?? next[index - 1])?.id ?? null);
    return next;
  });
  const act = async (entry: QuarantineItem, release: boolean) => {
    if (!account || !release && !window.confirm(`Delete “${entry.subject || '(no subject)'}” forever?`)) return;
    setBusy(true);
    try {
      await (release ? api.releaseQuarantine(account, entry.id) : api.deleteQuarantine(account, entry.id));
      gone(entry.id);
      toast.success(release ? 'Moved to your inbox' : 'Deleted');
      if (release) void useMailStore.getState().refresh();
    } catch (problem) { toast.error(reason(problem, release ? 'Could not move it' : 'Could not delete it')); }
    finally { setBusy(false); }
  };
  const why = item && heldReason(item);
  return <div className="rm-panes" data-testid="held-page">
    <section className="rm-list rm-held-list" aria-label="Held for review" ref={list}>
      <div className="rm-held-head"><h1>Held for review</h1><p>{items && !items.length && !error ? 'Nothing is held. Your filters let everything through.' : 'These did not reach your inbox.'}</p></div>
      {error && <div className="rm-empty"><Failed retry={() => setAttempt(attempt + 1)}>{error}</Failed></div>}
      <div className="rm-rows">{(items ?? []).map(entry => { const held = heldReason(entry); return <div className="rm-row" key={entry.id} data-selected={entry.id === selected}><button className="rm-held-row" data-testid={`held-${entry.id}`} aria-current={entry.id === selected ? 'true' : undefined} onClick={() => setSelected(entry.id)}>
        <b>{entry.subject || '(no subject)'}</b><time>{formatListDate(entry.received_at, new Date(), true)}</time><span>{displayAddress(entry.sender)}</span><small data-tone={held.tone}>{held.short}</small></button></div>; })}</div>
    </section>
    <BraceDivider list={list} horizontal={false} follow={`${selected} ${items?.length}`} />
    <main className="rm-reader rm-held">{item && why && <div className="rm-held-body" data-testid="held-detail">
      <p className="rm-held-why" data-tone={why.tone}>{why.short}</p>
      <h2>{item.subject || '(no subject)'}</h2>
      <p>{why.long}</p>
      <div className="rm-held-preview"><p><span>From {displayAddress(item.sender)}</span><time>{longDate(item.received_at)}</time></p><blockquote>{item.body_preview || 'No text to show.'}</blockquote></div>
      <div className="rm-buttons"><button className="rm-solid rm-button" data-testid="held-delete" disabled={busy} onClick={() => void act(item, false)}>Delete forever</button><button className="rm-chip-button rm-button" data-testid="held-release" disabled={busy} onClick={() => void act(item, true)}>Move to inbox</button>{item.spam_score != null && <span className="rm-muted">Spam score {item.spam_score.toFixed(1)}</span>}</div>
    </div>}{items && !items.length && !error && <div className="rm-held-body"><h2>Nothing to review</h2></div>}</main>
  </div>;
}
