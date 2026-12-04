import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { toast } from 'sonner';
import { Check, Search } from 'lucide-react';
import * as api from '@webmail/api/client';
import type { QuarantineItem } from '@webmail/api/client';
import { CalendarInvite } from '@webmail/components/mail/CalendarInvite';
import { SenderReplyTime } from '@webmail/components/contacts/SenderReplyTime';
import { displayAddress } from '@webmail/lib/addressDisplay';
import { formatListDate } from '@webmail/lib/listDate';
import { messageClassLabel } from '@webmail/lib/messageClass';
import { replyState } from '@webmail/lib/reply';
import { useMailStore } from '@webmail/stores/mailStore';
import { useUIStore } from '@webmail/stores/uiStore';
import type { AwaitingThread, MessageDetail, MessageSummary } from '@webmail/types';
import { heldReason } from './Held';
import { Menu } from './Menu';
import { Attachments, Body, Draft, Due, MoveTo, Trust, useMessageTools, useNativeActions } from './Reader';
import { AccountMenu, openAccountSettings, openDue, openFolder, openWaiting } from './Side';
import { reason } from './controls';
import { counts, folderLabel, firstName, howLong, listState, longDate, relativeDay, senderName } from './mailbox';
import { searchState } from './search';
import { countLine, keyLine, laterTimes, settle, settled, splitTurns, waitBar } from './turnRules';

const failed = (fallback: string) => (error: unknown) => { toast.error(reason(error, fallback)); };
const close = () => useMailStore.setState({ selectedMessageId: null, selectedMessage: null });
const open = (id: number) => void useMailStore.getState().selectMessage(id);

function useTurns() {
  const { messages, accounts } = useMailStore();
  const { ids } = settled.use();
  return splitTurns(messages, ids, accounts.map(account => account.address));
}

/** Settles a message: it leaves "Your turn" and counts as read. */
function noReply(message: MessageSummary) {
  settle(message.id);
  if (!message.is_read) void useMailStore.getState().markRead(message.id, true);
}

/** Opens the conversation and, once it has loaded, a reply in the full editor. */
export async function startReply(message: MessageSummary, text = '') {
  const { data } = await api.getMessage(message.id);
  const state = replyState(data);
  const typed = text.trim() && `<p>${text.trim().replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/\n{2,}/g, '</p><p>').replace(/\n/g, '<br>')}</p>`;
  useUIStore.getState().startCompose({ ...state, quoteHtml: `${typed}${state.quoteHtml ?? ''}` });
}

export function Later({ message, label = 'Later', testId }: { message: MessageSummary; label?: string; testId: string }) {
  const snooze = (until: string) => void useMailStore.getState().snoozeThread(message.mailbox_id, message.thread_id, until).then(() => { toast.success(`Comes back ${relativeDay(until)}`); if (useMailStore.getState().selectedMessageId === message.id) close(); }).catch(failed('Could not set a reminder'));
  return <Menu className="rm-later" label={`${label}: ${senderName(message)}`} testId={testId} trigger={label}>{laterTimes().map(([name, at]) => <button key={name} data-testid={`${testId}-${name.toLowerCase().replace(/ /g, '-')}`} onClick={() => snooze(at.toISOString())}>{name}</button>)}</Menu>;
}

const dueText = (message: MessageSummary) => message.due ? `Due ${relativeDay(message.due)}` : '';

function Mine({ messages }: { messages: MessageSummary[] }) {
  return <section className="rm-mine" aria-labelledby="turns-mine"><h1 id="turns-mine">Your turn</h1><p>{countLine(messages.length)}</p>
    <div className="rm-cards">{messages.map(message => <article key={message.id}>
      <button className="rm-card-open" data-testid={`turn-${message.id}`} onClick={() => open(message.id)}>
        <span className="rm-card-top"><b>{senderName(message)}</b><span>{message.subject || '(no subject)'}</span><time dateTime={message.received_at}>{formatListDate(message.received_at, new Date(), true)}</time></span>
        <span className="rm-card-line">{keyLine(message.body_text) || message.subject}</span>
      </button>
      <div className="rm-card-do"><button data-testid={`turn-reply-${message.id}`} onClick={() => void startReply(message).catch(failed('Could not open a reply'))}><b>Reply</b></button>
        <button data-testid={`turn-done-${message.id}`} onClick={() => noReply(message)}>No reply needed</button>
        <Later message={message} testId={`turn-later-${message.id}`} />
        {message.due && <span className="rm-card-due">{dueText(message)}</span>}</div>
    </article>)}</div>
  </section>;
}

interface Waiting { thread: AwaitingThread; address: string; name: string; usual?: number }
function useWaiting() {
  const account = useMailStore(state => state.activeAccountId);
  const [waiting, setWaiting] = useState<Waiting[] | 'failed' | null>(null);
  const loaded = useMailStore(state => state.messages);
  useEffect(() => {
    if (!account) return;
    let active = true;
    void (async () => {
      const { data } = await api.listAwaitingThreads(account);
      const rows = await Promise.all((data ?? []).slice(0, 20).map(async thread => {
        const address = thread.last_message.recipients_to?.[0] ?? thread.last_message.sender;
        const contact = await Promise.resolve(api.suggestContacts(account, address)).then(response => response.data.find(row => row.email.toLowerCase() === address.toLowerCase())).catch(() => undefined);
        return { thread, address, name: contact?.name || displayAddress(address), usual: contact?.usual_reply_seconds ?? undefined };
      }));
      if (active) setWaiting(rows);
    })().catch(() => { if (active) setWaiting('failed'); });
    return () => { active = false; };
  }, [account, loaded]);
  return waiting;
}

function Theirs({ waiting: found }: { waiting: Waiting[] | 'failed' | null }) {
  const waiting = found === 'failed' ? null : found;
  return <section className="rm-theirs" aria-labelledby="turns-theirs"><h2 id="turns-theirs">Their turn</h2>
    <p>{found === 'failed' ? 'Could not load this. Your server did not answer.' : waiting?.length === 0 ? 'You wait for nobody.' : 'You wrote last. The dark mark is their usual reply time.'}</p>
    <div className="rm-turn-lines">{waiting?.map(({ thread, address, name, usual }) => { const bar = waitBar(thread.awaiting_since, usual); return <button key={thread.thread_id} data-testid={`waiting-${thread.thread_id}`} title={address} onClick={() => open(thread.last_message.id)}>
      <span className="rm-turn-top"><b>{name}</b><span data-late={bar.late}>{howLong(thread.awaiting_since)}</span></span>
      <span className="rm-turn-cut">{thread.last_message.subject || '(no subject)'}</span>
      <span className="rm-wait" data-late={bar.late} aria-hidden="true"><i style={{ width: `${bar.fill * 100}%` }} />{bar.mark !== undefined && <em style={{ left: `${bar.mark * 100}%` }} />}</span>
      <small>{bar.note}</small>
    </button>; })}</div>
  </section>;
}

const kind = (message: MessageSummary) => ({ list: 'Newsletter', receipt: 'Receipt', automated: 'Notice' } as Record<string, string>)[messageClassLabel(message.class) ?? ''] ?? 'Message';

function JustRead({ messages }: { messages: MessageSummary[] }) {
  const account = useMailStore(state => state.activeAccountId);
  const { held } = counts.use();
  const [first, setFirst] = useState<QuarantineItem | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!account || !held) { setFirst(null); return; }
    let active = true;
    api.listQuarantine(account).then(response => { if (active) setFirst(response.data?.[0] ?? null); }).catch(() => {});
    return () => { active = false; };
  }, [account, held]);
  const archive = async () => {
    setBusy(true);
    try { for (const message of messages) await api.updateMessage(message.id, { folder: 'Archive' }); toast.success(`Archived ${messages.length}`); }
    catch (error) { failed('Could not archive everything')(error); }
    finally { await useMailStore.getState().refresh(); setBusy(false); }
  };
  const bare = first && displayAddress(first.sender).split('@')[0];
  return <section className="rm-just-read" aria-labelledby="turns-read"><h2 id="turns-read">Just to read</h2><p>{messages.length ? 'Nobody waits for you here.' : 'Nothing new to read.'}</p>
    <div className="rm-turn-lines">{messages.map(message => <button key={message.id} data-testid={`read-${message.id}`} data-unread={!message.is_read} onClick={() => open(message.id)}><span className="rm-turn-top"><b>{senderName(message)}</b><small>{kind(message)}</small></span><span className="rm-turn-cut">{message.subject || '(no subject)'}</span></button>)}</div>
    {messages.length > 1 && <button className="rm-turn-all" data-testid="turns-archive-all" disabled={busy} onClick={() => void archive()}>Archive all {messages.length}</button>}
    <span className="rm-fill" />
    {!!held && <div className="rm-turn-held"><b>{held} {held === 1 ? 'message' : 'messages'} held</b><p>{first ? `“${first.subject || bare}”: ${heldReason(first).short.replace(/^./, letter => letter.toLowerCase())}.` : 'The server was not sure about them.'}</p><button data-testid="turns-held" onClick={() => useUIStore.getState().setView('quarantine')}>Review {held === 1 ? 'it' : 'them'}</button></div>}
  </section>;
}

function FolderMenu() {
  const { folders } = useMailStore();
  const { scheduled, held } = counts.use();
  const rest = folders.filter(folder => folder.name !== 'INBOX');
  const go = (view: 'scheduled' | 'quarantine') => () => useUIStore.getState().setView(view);
  return <Menu label="All folders" testId="turns-folders" trigger="All folders" className="rm-turn-menu">
    <button data-testid="turns-inbox" onClick={() => { void openFolder('INBOX').then(() => listState.set({ asList: true })); }}>The whole inbox</button>
    <button data-testid="turns-waiting" onClick={() => void openWaiting()}>Waiting on others</button>
    <button data-testid="turns-due" onClick={() => void openDue()}>Due soon</button>
    <button data-testid="turns-scheduled" onClick={go('scheduled')}><span>Scheduled</span>{!!scheduled && <small>{scheduled}</small>}</button>
    <button data-testid="turns-quarantine" onClick={go('quarantine')}><span>Held for review</span>{!!held && <small>{held}</small>}</button>
    <hr />
    {rest.map(folder => <button key={folder.name} data-testid={`turns-folder-${folder.name}`} onClick={() => void openFolder(folder.name)}>{folderLabel(folder.name)}</button>)}
    <hr />
    <button data-testid="turns-settings" onClick={() => { const { accounts, activeAccountId } = useMailStore.getState(); openAccountSettings(activeAccountId ?? accounts[0]?.id ?? 0); }}>Settings</button>
  </Menu>;
}

function TurnsBoard() {
  const { mine, read } = useTurns();
  const waiting = useWaiting();
  const [text, setText] = useState('');
  return <div className="rm-turns" data-testid="turns-board">
    <header className="rm-turns-head">
      <form className="rm-search" role="search" onSubmit={event => { event.preventDefault(); if (text.trim()) searchState.open(text); }}><Search size={17} aria-hidden="true" /><input aria-label="Search all mail" placeholder="Search all mail" data-testid="turns-search" value={text} onChange={event => setText(event.target.value)} /></form>
      <span className="rm-fill" />
      <FolderMenu /><AccountMenu className="rm-turn-account" />
      <button className="rm-turn-new" data-testid="compose-open" onClick={() => useUIStore.getState().startCompose()}>New message</button>
    </header>
    <div className="rm-board"><Mine messages={mine} /><Theirs waiting={waiting} /><JustRead messages={read} /></div>
  </div>;
}

function Bubble({ message, mine, children }: { message: MessageSummary; mine: boolean; children: ReactNode }) {
  return <article className="rm-bubble" data-mine={mine} data-testid={`thread-${message.id}`}><header><b>{mine ? 'You' : senderName(message)}</b><time dateTime={message.received_at}>{longDate(message.received_at)}</time></header>{children}</article>;
}

function Thread({ message }: { message: MessageDetail }) {
  const { accounts, activeAccountId } = useMailStore();
  const own = accounts.map(account => account.address.toLowerCase());
  const [others, setOthers] = useState<MessageDetail[]>([]);
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!message.thread_id || !activeAccountId) return;
    let active = true;
    void (async () => {
      const { data } = await api.getThread(activeAccountId, message.thread_id);
      const rest = data.filter(item => item.id !== message.id && !item.is_draft).sort((first, second) => Date.parse(first.received_at) - Date.parse(second.received_at)).slice(-8);
      const details = await Promise.all(rest.map(item => api.getMessage(item.id).then(response => response.data)));
      if (active) setOthers(details);
    })().catch(() => {});
    return () => { active = false; };
  }, [message.id, message.thread_id, activeAccountId]);
  const all = [...others, message].sort((first, second) => Date.parse(first.received_at) - Date.parse(second.received_at));
  useEffect(() => { end.current?.scrollIntoView?.({ block: 'nearest' }); }, [others]);
  return <>{all.map(item => <Bubble key={item.id} message={item} mine={own.includes(item.sender.toLowerCase())}><Body message={item} /><Attachments message={item} /></Bubble>)}
    {(message.calendar_events ?? []).length > 0 && <CalendarInvite events={message.calendar_events!} messageId={message.id} />}<div ref={end} /></>;
}

function ReplyBox({ message }: { message: MessageDetail }) {
  const { accounts, activeAccountId } = useMailStore();
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const own = accounts.map(account => account.address.toLowerCase());
  const mine = own.includes(message.sender.toLowerCase());
  const to = mine ? message.recipients_to ?? [] : [message.sender];
  const from = (accounts.find(account => account.id === activeAccountId) ?? accounts[0])?.address ?? '';
  const name = mine ? displayAddress(to[0] ?? '').split('@')[0] : firstName(message);
  const send = async (event: FormEvent) => {
    event.preventDefault();
    if (!text.trim()) return;
    setBusy(true);
    try {
      await api.sendMessage({ from, to, subject: message.subject.startsWith('Re:') ? message.subject : `Re: ${message.subject}`, body_text: text, in_reply_to: message.message_id });
      toast.success('Message sent');
      settle(message.id);
      setText('');
      close();
      await useMailStore.getState().refresh();
    } catch (error) { failed('Could not send the reply')(error); }
    finally { setBusy(false); }
  };
  const full = () => void (mine ? Promise.resolve(useUIStore.getState().startCompose({ to: to.join(', '), cc: '', bcc: '', subject: message.subject.startsWith('Re:') ? message.subject : `Re: ${message.subject}`, inReplyTo: message.message_id, bodyHtml: text ? `<p>${text.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</p>` : '' })) : startReply(message, text)).catch(failed('Could not open the editor'));
  return <form className="rm-reply-box" onSubmit={event => void send(event)}>
    <label htmlFor="turn-reply">Reply to {name}</label>
    <textarea id="turn-reply" data-testid="turn-reply-text" rows={2} placeholder="Write your answer" value={text} onChange={event => setText(event.target.value)} onKeyDown={event => { if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) void send(event); }} />
    <div><button type="button" className="rm-act" data-testid="turn-reply-full" onClick={full}>Open full editor</button><span className="rm-fill" /><button className="rm-solid rm-send" data-testid="turn-reply-send" disabled={busy || !text.trim()}>{busy ? 'Sending…' : 'Send'}</button></div>
  </form>;
}

function Conversation({ message }: { message: MessageDetail }) {
  const account = useMailStore(state => state.activeAccountId);
  const { mine } = useTurns();
  const tools = useMessageTools(message);
  useNativeActions(message, tools);
  const [editingDue, setEditingDue] = useState(false);
  return <div className="rm-turn-talk" data-testid="turns-conversation">
    <nav className="rm-turn-nav" aria-label="Your turn">
      <div className="rm-side-top" aria-hidden="true" />
      <button className="rm-turn-title" data-testid="turns-title" onClick={close}>Your turn</button>
      <div>{mine.map(item => <button key={item.id} className="rm-turn-next" data-testid={`turn-${item.id}`} aria-current={item.id === message.id || item.thread_id === message.thread_id ? 'page' : undefined} onClick={() => open(item.id)}><b>{senderName(item)}</b><span>{item.subject || '(no subject)'}</span>{item.due && <small>{dueText(item)}</small>}</button>)}</div>
      <button className="rm-turn-back" data-testid="turns-back" onClick={close}>Back to all turns</button>
    </nav>
    <main className="rm-page rm-turn-main">
      <div className="rm-turn-scroll" key={message.id}><h1>{message.subject || '(no subject)'}</h1><Thread message={message} /></div>
      <ReplyBox key={message.id} message={message} />
    </main>
    <aside className="rm-page rm-turn-about" aria-label="About this conversation">
      {(message.due || editingDue) && <section><h2>{message.due ? `Answer ${relativeDay(message.due) === 'today' ? 'today' : `by ${relativeDay(message.due)}`}` : 'Answer by'}</h2><Due message={message} editing={editingDue} onEditing={setEditingDue} compact /></section>}
      <section><h2>Sender</h2><Trust key={message.id} message={message} /></section>
      <section><h2>{senderName(message)}</h2><p>{displayAddress(message.sender)}</p>{account && <p><SenderReplyTime key={`${account}:${message.sender}`} accountId={account} email={message.sender} /></p>}</section>
      <span className="rm-fill" />
      <div className="rm-turn-do">
        <button className="rm-act" data-testid="turn-done" onClick={() => { noReply(message); close(); }}><Check size={16} aria-hidden="true" />No reply needed</button>
        <Later message={message} label="Remind me later" testId="turn-later" />
        {!message.due && !editingDue && message.thread_id && <button className="rm-act" data-testid="turn-due" onClick={() => setEditingDue(true)}>Set a due date</button>}
        <button className="rm-act" data-testid="reader-forward" onClick={tools.forward}>Forward</button>
        <button className="rm-act" data-testid="reader-archive" onClick={tools.archive}>Archive</button>
        <button className="rm-act" data-testid="reader-delete" onClick={tools.remove}>Delete</button>
        <MoveTo message={message} testId="turn-move" />
      </div>
    </aside>
  </div>;
}

/** Mail as a board: what you owe, what others owe you, and what only wants reading. */
export function Turns() {
  const id = useMailStore(state => state.selectedMessageId);
  const message = useMailStore(state => state.selectedMessage);
  if (id === null) return <TurnsBoard />;
  if (!message) return <main className="rm-page rm-reader rm-reader-note" aria-busy="true"><p role="status">Opening…</p></main>;
  return message.is_draft ? <Draft message={message} /> : <Conversation message={message} />;
}
