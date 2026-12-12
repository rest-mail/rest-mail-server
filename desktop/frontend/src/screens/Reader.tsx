import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { toast } from 'sonner';
import { Check, FileText, MoreHorizontal, OctagonAlert, Paperclip } from 'lucide-react';
import * as api from '@webmail/api/client';
import { CalendarInvite } from '@webmail/components/mail/CalendarInvite';
import { DeliveryStatus } from '@webmail/components/mail/DeliveryStatus';
import { HtmlMessageBody } from '@webmail/components/mail/HtmlMessageBody';
import { ThreadSnoozeControl } from '@webmail/components/mail/ThreadSnoozeControl';
import { UnsubscribeControl } from '@webmail/components/mail/UnsubscribeControl';
import { SenderReplyTime } from '@webmail/components/contacts/SenderReplyTime';
import type { RecipientStatus } from '@webmail/lib/deliveryStatus';
import { displayAddress } from '@webmail/lib/addressDisplay';
import type { TrustVerdict } from '@webmail/lib/mailTrust';
import { SEAL_LABELS, type SealState } from '@webmail/lib/messageSeal';
import { trustFromStoredResults } from '@webmail/lib/messageTrust';
import { draftState, forwardState, replyAllState, replyState } from '@webmail/lib/reply';
import { dueInstant, dueLocalInput, isDueSuggestion } from '@webmail/lib/threadDue';
import { mailPlatform } from '@webmail/platform';
import { useMailStore } from '@webmail/stores/mailStore';
import { useUIStore } from '@webmail/stores/uiStore';
import type { Attachment, MessageDetail, MessageSummary } from '@webmail/types';
import { fileSize, firstName, folderLabel, howLong, initialsOf, listState, longDate, relativeDay, senderName } from './mailbox';
import { Menu } from './Menu';

const failed = (fallback: string) => (error: unknown) => { toast.error(error instanceof Error ? error.message : fallback); };

/** What somebody can do with the open message, shared by every layout and the native menus. */
export function useMessageTools(message: MessageDetail) {
  const { accounts, activeAccountId, markRead, markFlagged, deleteMsg, refresh } = useMailStore();
  const startCompose = useUIStore(state => state.startCompose);
  const own = (accounts.find(account => account.id === activeAccountId) ?? accounts[0])?.address ?? '';
  const move = (folder: string) => { void api.updateMessage(message.id, { folder }).then(async () => { toast.success(`Moved to ${folderLabel(folder)}`); await refresh(); }).catch(failed('Failed to move message')); };
  const star = () => { void api.updateMessage(message.id, { is_starred: !message.is_starred }).then(async () => {
    useMailStore.setState(state => state.selectedMessage?.id === message.id ? { selectedMessage: { ...state.selectedMessage, is_starred: !message.is_starred } } : {});
    await refresh();
  }).catch(failed('Failed to star message')); };
  return {
    reply: () => startCompose(replyState(message)),
    replyAll: () => startCompose(replyAllState(message, own)),
    forward: () => startCompose(forwardState(message, true)),
    archive: () => move('Archive'),
    remove: () => { void deleteMsg(message.id).catch(failed('Failed to delete message')); },
    flag: () => { void markFlagged(message.id, !message.is_flagged); },
    read: () => { void markRead(message.id, !message.is_read).then(() => useMailStore.getState().loadFolders()); },
    star, move,
  };
}

/** The native Message menu runs the same code as the buttons. */
export function useNativeActions(message: MessageDetail, tools: ReturnType<typeof useMessageTools>) {
  useEffect(() => {
    const register = mailPlatform().registerMessageAction;
    if (!register || message.is_draft) return;
    const stops = [register('Reply', tools.reply), register('Reply all', tools.replyAll), register('Forward', tools.forward), register('Archive', tools.archive), register('Delete', tools.remove), register(message.is_flagged ? 'Unflag' : 'Flag', tools.flag)];
    return () => stops.forEach(stop => stop());
  });
}

export function trustLine(verdict: TrustVerdict): { text: string; tone: 'ok' | 'bad' | 'quiet' } {
  const domain = verdict.signedBy ?? verdict.auth?.checks.find(check => check.result === 'pass' && check.domain)?.domain;
  if (verdict.state === 'unchecked') return { text: 'Sender not checked', tone: 'quiet' };
  if (verdict.tone === 'ok') return { text: domain ? `Sender checked: ${domain}` : 'Sender checked', tone: 'ok' };
  if (verdict.tone === 'danger') return { text: 'Not checked: the sender could not be confirmed', tone: 'bad' };
  if (verdict.state === 'unsigned') return { text: 'Sender not confirmed: this mail is not signed', tone: 'quiet' };
  if (verdict.state === 'forwarded') return { text: 'Forwarded: the first sender could not be checked', tone: 'quiet' };
  return { text: domain ? `Partly checked: ${domain}` : verdict.label, tone: 'quiet' };
}

export function useSeal(message: MessageDetail) {
  const [seal, setSeal] = useState<{ id: number; state: SealState; hash?: string } | null>(null);
  useEffect(() => {
    if (message.is_draft) return;
    let active = true;
    Promise.resolve(api.verifyMessageSeal(message.id)).then(response => { if (active) setSeal({ id: message.id, state: response.data.state, hash: response.data.sealed_hash }); })
      .catch(() => { if (active) setSeal({ id: message.id, state: 'unavailable' }); });
    return () => { active = false; };
  }, [message.id, message.is_draft]);
  return seal?.id === message.id ? seal : { id: message.id, state: 'checking' as SealState, hash: message.sealed_hash };
}

/** The sender check in one line. Opening it shows what was tested. */
export function Trust({ message }: { message: MessageDetail }) {
  const [open, setOpen] = useState(false);
  const verdict = trustFromStoredResults(message.auth_results);
  const seal = useSeal(message);
  const line = trustLine(verdict);
  return <>
    <button className="rm-trust" data-tone={line.tone} data-testid="reader-sender-trust" data-trust-state={verdict.state} aria-expanded={open} onClick={() => setOpen(value => !value)}>
      {line.tone === 'ok' ? <Check size={15} strokeWidth={2.4} aria-hidden="true" /> : line.tone === 'bad' ? <OctagonAlert size={15} aria-hidden="true" /> : null}<span>{line.text}</span>
    </button>
    {open && <div className="rm-proof" data-testid="reader-proof">
      <p>{verdict.detail}</p>
      <dl>
        {verdict.auth?.checks.map((check, index) => <div key={`${check.method}-${index}`}><dt>{check.method.toUpperCase()}</dt><dd data-result={check.result}>{check.result}{check.domain ? `, ${check.domain}` : check.reason ? `, ${check.reason}` : ''}</dd></div>)}
        <div><dt>Arrived</dt><dd>{new Date(message.received_at).toLocaleString()}</dd></div>
        <div><dt>Seal</dt><dd data-seal-state={seal.state}>{SEAL_LABELS[seal.state]}{seal.hash && <small title={seal.hash}> {seal.hash.slice(0, 8)}…{seal.hash.slice(-4)}</small>}</dd></div>
      </dl>
      <small>A seal only shows that this mail did not change since it reached your server. It does not prove who wrote it.</small>
    </div>}
  </>;
}

/** The date a message must be answered by: found in the text, or set by hand. */
export function Due({ message, editing, onEditing, compact = false }: { message: MessageDetail; editing: boolean; onEditing: (editing: boolean) => void; compact?: boolean }) {
  const setThreadDue = useMailStore(state => state.setThreadDue);
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const save = (due: string | null) => {
    setBusy(true);
    void setThreadDue(message.mailbox_id, message.thread_id, due).then(() => onEditing(false)).catch(failed('Could not save due date')).finally(() => setBusy(false));
  };
  const found = !!message.due && isDueSuggestion(message.due_source);
  if (editing) return <form className="rm-ask" data-testid="due-form" onSubmit={event => { event.preventDefault(); try { save(dueInstant(value)); } catch (error) { failed('Choose a valid due date')(error); } }}>
    <label>Due<input type="datetime-local" data-testid="due-value" required disabled={busy} value={value} onChange={event => setValue(event.target.value)} /></label>
    <button className="rm-solid" data-testid="due-save" disabled={busy || !value}>Set date</button>
    <button type="button" className="rm-quiet" data-testid="due-cancel" onClick={() => onEditing(false)}>Cancel</button>
  </form>;
  if (!message.due) return null;
  return <div className="rm-ask" data-testid="due-strip" data-compact={compact}>
    <span>{found ? <><b>Reply by {relativeDay(message.due)}?</b> Found in this message.</> : <><b>Due {relativeDay(message.due)}</b>, {new Date(message.due).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</>}</span>
    <button className="rm-solid" data-testid="due-accept" disabled={busy} onClick={() => found ? save(message.due!) : (setValue(dueLocalInput(message.due)), onEditing(true))}>{found ? 'Set date' : 'Change'}</button>
    <button className="rm-quiet" data-testid="due-clear" disabled={busy} onClick={() => save(null)}>{found ? 'Ignore' : 'Clear'}</button>
  </div>;
}

export function Attachments({ message }: { message: MessageDetail }) {
  const [files, setFiles] = useState<Attachment[] | null>(null);
  useEffect(() => {
    setFiles(null);
    if (!message.has_attachments) return;
    let active = true;
    Promise.resolve(api.listAttachments(message.id)).then(response => { if (active) setFiles(response.data); }).catch(() => { if (active) setFiles([]); });
    return () => { active = false; };
  }, [message.id, message.has_attachments]);
  if (!message.has_attachments) return null;
  if (files === null) return <p className="rm-muted" role="status"><Paperclip size={14} aria-hidden="true" /> Loading files</p>;
  return <div className="rm-files">{files.map(file => <a key={file.id} className="rm-file" href={api.getAttachmentUrl(file.id)} target="_blank" rel="noopener noreferrer" download={file.filename} data-testid={`attachment-${file.id}`}
    onClick={event => { const save = mailPlatform().saveAttachment; if (!save) return; event.preventDefault(); void save(api.getAttachmentUrl(file.id), file.filename).catch(failed('Download failed')); }}>
    <FileText size={18} aria-hidden="true" /><span>{file.filename}</span><small>{fileSize(file.size_bytes)}</small></a>)}</div>;
}

export function Body({ message }: { message: MessageDetail }) {
  return <div className="rm-body desktop-reader-content" data-html={!!message.body_html}>{message.body_html ? <HtmlMessageBody html={message.body_html} /> : <div className="rm-text">{message.body_text}</div>}</div>;
}

export function MoveTo({ message, testId = 'reader-move' }: { message: MessageDetail; testId?: string }) {
  const folders = useMailStore(state => state.folders);
  const { move } = useMessageTools(message);
  return <select className="rm-move" data-testid={testId} aria-label="Move to a folder" value="" onChange={event => { if (event.target.value) move(event.target.value); }}>
    <option value="">Move to a folder</option>{folders.filter(folder => folder.name !== message.folder).map(folder => <option key={folder.name} value={folder.name}>{folderLabel(folder.name)}</option>)}
  </select>;
}

function Conversation({ message }: { message: MessageDetail }) {
  const account = useMailStore(state => state.activeAccountId);
  const [others, setOthers] = useState<MessageSummary[] | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => setOthers(null), [message.id]);
  if (!message.thread_id || !account) return null;
  const toggle = () => {
    if (others) { setOthers(null); return; }
    setBusy(true);
    void Promise.resolve(api.getThread(account, message.thread_id)).then(response => setOthers(response.data.filter(item => item.id !== message.id))).catch(failed('Failed to load conversation')).finally(() => setBusy(false));
  };
  return <div className="rm-conversation">
    <button className="rm-quiet" data-testid="reader-conversation" aria-expanded={!!others} disabled={busy} onClick={toggle}>{busy ? 'Loading conversation…' : others ? 'Hide conversation' : 'Show conversation'}</button>
    {others && (others.length ? <ul>{others.map(item => <li key={item.id}><button data-testid={`conversation-${item.id}`} onClick={() => void useMailStore.getState().selectMessage(item.id)}><b>{senderName(item)}</b><span>{item.subject || '(no subject)'}</span><small>{longDate(item.received_at)}</small></button></li>)}</ul> : <p className="rm-muted">No other messages in this conversation.</p>)}
  </div>;
}

function Delivery({ message }: { message: MessageDetail }) {
  const [status, setStatus] = useState<{ id: number; recipients: RecipientStatus[] } | null>(null);
  useEffect(() => {
    if (message.folder !== 'Sent') return;
    let active = true;
    Promise.resolve(api.listMessageRecipients(message.id)).then(response => { if (active) setStatus({ id: message.id, recipients: response.data.recipients }); }).catch(() => {});
    return () => { active = false; };
  }, [message.id, message.folder]);
  return status?.id === message.id ? <DeliveryStatus recipients={status.recipients} className="rm-delivery" /> : null;
}

export function ReaderBar({ message, tools, onDue, children }: { message: MessageDetail; tools: ReturnType<typeof useMessageTools>; onDue: () => void; children?: ReactNode }) {
  return <div className="rm-bar" role="toolbar" aria-label="Message actions">
    {children}
    <button className="rm-act" data-testid="reader-reply" title="Reply (⌘R)" onClick={tools.reply}>Reply</button>
    <button className="rm-act rm-act-wide" data-testid="reader-reply-all" onClick={tools.replyAll}>Reply all</button>
    <button className="rm-act" data-testid="reader-forward" onClick={tools.forward}>Forward</button>
    <span className="rm-fill" />
    <ThreadSnoozeControl key={`snooze-${message.id}`} message={message} />
    <button className="rm-act" data-testid="reader-archive" onClick={tools.archive}>Archive</button>
    <button className="rm-act" data-testid="reader-delete" onClick={tools.remove}>Delete</button>
    <Menu className="rm-bar-more" label="More actions" testId="reader-more-actions" trigger={<MoreHorizontal size={18} aria-hidden="true" />}>
      <button data-testid="reader-more-reply-all" className="rm-narrow-only" onClick={tools.replyAll}>Reply all</button>
      <button data-testid="reader-message-read" onClick={tools.read}>{message.is_read ? 'Mark as unread' : 'Mark as read'}</button>
      <button data-testid="reader-message-star" onClick={tools.star}>{message.is_starred ? 'Remove star' : 'Star'}</button>
      <button data-testid="reader-message-flag" onClick={tools.flag}>{message.is_flagged ? 'Remove flag' : 'Flag'}</button>
      {message.thread_id && <button data-testid="reader-message-due" onClick={onDue}>Set a due date</button>}
      <MoveTo message={message} testId="reader-message-destination" />
    </Menu>
  </div>;
}

export function ReaderHead({ message }: { message: MessageDetail }) {
  const account = useMailStore(state => state.activeAccountId);
  const name = senderName(message);
  const recipients = message.recipients_to ?? [];
  return <header className="rm-who">
    <span className="rm-mark" aria-hidden="true">{initialsOf(name)}</span>
    <div><b title={displayAddress(message.sender)}>{name}</b> {account && <span className="rm-usual"><SenderReplyTime key={`${account}:${message.sender}`} accountId={account} email={message.sender} /></span>}
      <Trust key={message.id} message={message} /></div>
    <time dateTime={message.received_at}>{longDate(message.received_at)}</time>
    <p className="rm-to">{message.sender_name && <span>{displayAddress(message.sender)}</span>}{recipients.length > 0 && <span>To {recipients.map(displayAddress).join(', ')}</span>}</p>
  </header>;
}

export function Draft({ message }: { message: MessageDetail }) {
  const startCompose = useUIStore(state => state.startCompose);
  return <main className="rm-reader rm-reader-note" data-testid="reader-draft"><h2>{message.subject || 'A draft with no subject'}</h2><p>This message is not finished. It stays in Drafts until you send it.</p>
    <button className="rm-accent" data-testid="reader-continue-draft" onClick={() => startCompose(draftState(message))}>Continue editing</button></main>;
}

export function Reader({ children }: { children?: ReactNode }) {
  const message = useMailStore(state => state.selectedMessage);
  const loading = useMailStore(state => state.loadingMessage);
  const { dueOnly } = listState.use();
  const unread = useMailStore(state => state.waitingMessages !== null || dueOnly ? 0 : state.folders.find(folder => folder.name === state.activeFolder)?.unread ?? 0);
  if (loading && !message) return <main className="rm-reader" aria-busy="true"><div className="rm-reader-loading" role="status" aria-label="Loading message"><i /><i /><i /></div></main>;
  if (!message) return <main className="rm-reader rm-reader-note" data-testid="reader-empty"><h2>Pick a message to read it</h2><p>{unread ? `${unread} unread ${unread === 1 ? 'message waits' : 'messages wait'} here. ` : ''}Use the arrow keys to move through the list.</p></main>;
  if (message.is_draft) return <Draft message={message} />;
  return <OpenMessage key={message.id} message={message}>{children}</OpenMessage>;
}

function OpenMessage({ message, children }: { message: MessageDetail; children?: ReactNode }) {
  const tools = useMessageTools(message);
  useNativeActions(message, tools);
  const [editingDue, setEditingDue] = useState(false);
  const openDue = useCallback(() => setEditingDue(true), []);
  const events = message.calendar_events ?? [];
  return <main className="rm-reader" data-testid="reader">
    <ReaderBar message={message} tools={tools} onDue={openDue}>{children}</ReaderBar>
    <div className="rm-reader-scroll">
      <h2 className="rm-subject">{message.subject || '(no subject)'}</h2>
      <ReaderHead message={message} />
      <Due message={message} editing={editingDue} onEditing={setEditingDue} />
      {message.awaiting_since && <p className="rm-muted">You wrote last. Waiting {howLong(message.awaiting_since)}.</p>}
      <Delivery message={message} />
      {events.length > 0 && <CalendarInvite events={events} messageId={message.id} />}
      <Body message={message} />
      <Attachments message={message} />
      <div className="rm-reader-foot"><Conversation message={message} /><UnsubscribeControl messageId={message.id} /></div>
    </div>
    <button className="rm-reply" data-testid="reader-reply-bar" onClick={tools.reply}>Reply to {firstName(message)}</button>
  </main>;
}
