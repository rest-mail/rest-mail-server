import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { toast } from 'sonner';
import * as api from '@webmail/api/client';
import { formatListDate } from '@webmail/lib/listDate';
import { messagePreview } from '@webmail/lib/messagePreview';
import { mailPlatform } from '@webmail/platform';
import { useMailStore } from '@webmail/stores/mailStore';
import { useUIStore } from '@webmail/stores/uiStore';
import type { MessageSummary } from '@webmail/types';
import { appearanceSettings } from '../appearance/engine';
import { reason } from './controls';
import { counts, dayGroup, dueMessages, firstName, folderLabel, listState, senderName, typing, useShownMessages } from './mailbox';
import { listTitle, rowMark } from './MailList';
import { Menu } from './Menu';
import { Reader } from './Reader';
import { searchState } from './search';
import { AccountMenu, openAccountSettings, openDue, openFolder, openWaiting } from './Side';
import { startReply } from './Turns';
import { laterTimes } from './turnRules';

const failed = (fallback: string) => (error: unknown) => { toast.error(reason(error, fallback)); };
const inWords = (name: string) => name.startsWith('Monday') ? name : name.toLowerCase();
const mail = () => useMailStore.getState();
const closeMessage = () => useMailStore.setState({ selectedMessageId: null, selectedMessage: null });
const change = (ids: number[], update: Record<string, unknown> | 'delete') => (async () => {
  for (const id of ids) await (update === 'delete' ? api.deleteMessage(id) : api.updateMessage(id, update));
  await mail().refresh();
})().catch(failed('That did not work'));

interface Command { label: string; keys?: string; run: () => void }

/** Everything the command box can do, for the message under the cursor and for the whole app. */
export function commands(message: MessageSummary | undefined, folders: string[], text: string): Command[] {
  const ui = useUIStore.getState();
  const about: Command[] = message ? [
    { label: `Reply to ${firstName(message)}`, keys: 'R', run: () => void startReply(message).catch(failed('Could not open a reply')) },
    { label: 'Archive', keys: 'E', run: () => void change([message.id], { folder: 'Archive' }) },
    ...laterTimes().map(([name, at]) => ({ label: `Snooze: ${inWords(name)}`, run: () => void mail().snoozeThread(message.mailbox_id, message.thread_id, at.toISOString()).then(() => toast.success(`Comes back ${inWords(name)}`)).catch(failed('Could not snooze')) })),
    ...laterTimes().filter(([name]) => name !== 'This evening').map(([name, at]) => ({ label: `Due: ${inWords(name)}`, run: () => void mail().setThreadDue(message.mailbox_id, message.thread_id, at.toISOString()).catch(failed('Could not set the date')) })),
    ...(message.due ? [{ label: 'Due: clear the date', run: () => void mail().setThreadDue(message.mailbox_id, message.thread_id, null).catch(failed('Could not clear the date')) }] : []),
    { label: message.is_read ? 'Mark as unread' : 'Mark as read', run: () => void mail().markRead(message.id, !message.is_read) },
    { label: message.is_flagged ? 'Remove flag' : 'Flag', run: () => void mail().markFlagged(message.id, !message.is_flagged) },
    { label: 'Delete', run: () => void change([message.id], 'delete') },
    ...folders.filter(folder => folder !== message.folder && folder !== 'Archive').map(folder => ({ label: `Move to ${folderLabel(folder)}`, run: () => void change([message.id], { folder }) })),
  ] : [];
  const app: Command[] = [
    { label: 'New message', keys: 'C', run: () => ui.startCompose() },
    ...folders.map(folder => ({ label: `Go to ${folderLabel(folder)}`, run: () => void openFolder(folder) })),
    { label: 'Go to Waiting on others', run: () => void openWaiting() }, { label: 'Go to Due soon', run: () => void openDue() },
    { label: 'Go to Scheduled', run: () => ui.setView('scheduled') }, { label: 'Go to Held for review', run: () => ui.setView('quarantine') },
    { label: 'Open settings', run: () => openAccountSettings(mail().activeAccountId ?? mail().accounts[0]?.id ?? 0) }, { label: 'Open Appearance', run: appearanceSettings.open },
  ];
  const words = text.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const found = [...about, ...app].filter(command => words.every(word => command.label.toLowerCase().includes(word)));
  const search: Command = { label: `Search mail for “${text.trim()}”`, run: () => searchState.open(text.trim()) };
  return words.length ? [...found.slice(0, 7), search] : found.slice(0, 8);
}

function CommandBox({ start, message, onClose }: { start: string; message?: MessageSummary; onClose: () => void }) {
  const folders = useMailStore(state => state.folders);
  const [text, setText] = useState(start);
  const [at, setAt] = useState(0);
  const list = useMemo(() => commands(message, folders.map(folder => folder.name), text), [message, folders, text]);
  const choose = (command?: Command) => { if (!command) return; onClose(); command.run(); };
  return <div className="rm-command-back" onPointerDown={event => { if (event.target === event.currentTarget) onClose(); }}>
    <section className="rm-command" role="dialog" aria-modal="true" aria-label="Commands" data-testid="night-commands">
      <div><input autoFocus role="combobox" aria-expanded="true" aria-controls="night-command-list" aria-activedescendant={list[at] ? `night-command-${at}` : undefined} aria-label="Search or run a command" placeholder="Search or run a command" data-testid="night-command-text" value={text} onChange={event => { setText(event.target.value); setAt(0); }}
        onKeyDown={event => {
          if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onClose(); }
          else if (event.key === 'ArrowDown') { event.preventDefault(); setAt(Math.min(at + 1, list.length - 1)); }
          else if (event.key === 'ArrowUp') { event.preventDefault(); setAt(Math.max(at - 1, 0)); }
          else if (event.key === 'Enter') { event.preventDefault(); choose(list[at]); }
          else if (event.key === 'Tab') event.preventDefault();
        }} /><button aria-label="Close commands" onClick={onClose}><kbd>Esc</kbd></button></div>
      <ul id="night-command-list" role="listbox" aria-label="Commands">{list.map((command, index) => <li key={command.label} id={`night-command-${index}`} role="option" aria-selected={index === at} onPointerMove={() => setAt(index)} onClick={() => choose(command)}><span>{command.label}</span>{command.keys && <small>{command.keys}</small>}</li>)}</ul>
    </section>
  </div>;
}

function NightRow({ message, cursor, picked, narrow }: { message: MessageSummary; cursor: boolean; picked: boolean; narrow: boolean }) {
  const row = useRef<HTMLDivElement>(null);
  useEffect(() => { if (cursor) row.current?.scrollIntoView?.({ block: 'nearest' }); }, [cursor]);
  const pick = () => listState.set({ picked: picked ? listState.get().picked.filter(id => id !== message.id) : [...listState.get().picked, message.id] });
  const mark = rowMark(message) || (message.has_attachments ? 'Files' : '');
  return <div className="rm-night-row" ref={row} data-unread={!message.is_read} data-on={cursor} data-picked={picked}>
    <label><input type="checkbox" data-testid={`message-select-${message.id}`} aria-label={`Select ${message.subject}`} checked={picked} onChange={pick} /><span aria-hidden="true" /></label>
    <button data-testid={`message-${message.id}`} aria-current={cursor ? 'true' : undefined} onClick={event => { if (event.metaKey || event.ctrlKey) pick(); else void mail().selectMessage(message.id); }}>
      <b>{senderName(message)}</b>
      <span><b>{message.subject || '(no subject)'}</b>{!narrow && <em>{messagePreview(message)}</em>}</span>
      {!narrow && <i data-quiet={mark === 'Files'}>{mark}</i>}
      <time dateTime={message.received_at}>{formatListDate(message.received_at, new Date(), true)}</time>
    </button>
  </div>;
}

function NightList({ shown, cursor, narrow }: { shown: MessageSummary[]; cursor: number | null; narrow: boolean }) {
  const { loadingMessages, hasMore, loadMoreMessages, waitingMessages, waitingHasMore, loadMoreWaiting, searchResults, searchQuery } = useMailStore();
  const { dueOnly, picked } = listState.use();
  const waiting = waitingMessages !== null, searching = searchResults !== null;
  let group = '';
  return <div className="rm-night-list" data-testid="mail-list" aria-busy={loadingMessages}>
    {!shown.length && <p className="rm-night-empty">{loadingMessages ? 'Loading…' : searching ? `Nothing found for “${searchQuery}”.` : waiting ? 'You wait for nobody.' : dueOnly ? 'Nothing is due.' : 'Nothing here.'}</p>}
    {shown.map(message => {
      const label = dueOnly || narrow ? '' : dayGroup(message.received_at), heading = label !== group;
      group = label;
      return <div key={message.id}>{heading && <h2>{label}</h2>}<NightRow message={message} cursor={cursor === message.id} picked={picked.includes(message.id)} narrow={narrow} /></div>;
    })}
    {!searching && (waiting ? waitingHasMore : hasMore) && <button className="rm-night-more" data-testid="messages-load-more" onClick={() => void (waiting ? loadMoreWaiting() : loadMoreMessages())}>Load more messages</button>}
  </div>;
}

function NightHead({ onCommand }: { onCommand: () => void }) {
  const { folders, messages, activeFolder, waitingMessages, searchResults } = useMailStore();
  const view = useUIStore(state => state.view);
  const { dueOnly } = listState.use();
  const { held, scheduled, waiting } = counts.use();
  const unread = folders.find(folder => folder.name === 'INBOX')?.unread ?? 0;
  const due = activeFolder === 'INBOX' ? dueMessages(messages).length : 0;
  const plain = view === 'mail' && waitingMessages === null && searchResults === null && !dueOnly;
  const tab = (id: string, label: string, count: number | string | undefined, current: boolean, run: () => void) => <button key={id} data-testid={id} aria-current={current ? 'page' : undefined} onClick={run}>{label}{!!count && count !== '0' && <span>{count}</span>}</button>;
  const rest = folders.filter(folder => !['INBOX', 'Sent'].includes(folder.name));
  return <header className="rm-night-head">
    <nav aria-label="Folders">
      {tab('night-inbox', 'Inbox', unread, plain && activeFolder === 'INBOX', () => void openFolder('INBOX'))}
      {tab('nav-waiting', 'Waiting', waiting, view === 'mail' && waitingMessages !== null, () => void openWaiting())}
      {tab('nav-due', 'Due', due, view === 'mail' && dueOnly, () => void openDue())}
      {tab('nav-held', 'Held', held, view === 'quarantine', () => useUIStore.getState().setView('quarantine'))}
      {tab('night-sent', 'Sent', undefined, plain && activeFolder === 'Sent', () => void openFolder('Sent'))}
      <Menu label="Folders" testId="night-folders" trigger={plain && rest.some(folder => folder.name === activeFolder) ? folderLabel(activeFolder) : 'Folders'}>
        {rest.map(folder => <button key={folder.name} data-testid={`night-folder-${folder.name}`} onClick={() => void openFolder(folder.name)}>{folderLabel(folder.name)}</button>)}
        <button data-testid="nav-scheduled" onClick={() => useUIStore.getState().setView('scheduled')}><span>Scheduled</span>{!!scheduled && <small>{scheduled}</small>}</button>
        <hr /><button data-testid="nav-settings" onClick={() => openAccountSettings(mail().activeAccountId ?? mail().accounts[0]?.id ?? 0)}>Settings</button>
      </Menu>
    </nav>
    <span className="rm-fill" />
    <button className="rm-night-ask" data-testid="night-command" onClick={onCommand}><span>Search or run a command</span><kbd>⌘K</kbd></button>
  </header>;
}

const hints: [string, string, string][] = [['↵', 'Open', 'open'], ['R', 'Reply', 'r'], ['E', 'Archive', 'e'], ['S', 'Snooze', 's'], ['D', 'Set due date', 'd'], ['C', 'New message', 'c']];

/** Dark, tight rows and a command box: mail from the keyboard. */
export function Night({ children }: { children?: ReactNode }) {
  const { shown } = useShownMessages();
  const { selectedMessageId, searchQuery, searchResults, waitingMessages, activeFolder } = useMailStore();
  const { picked, dueOnly } = listState.use();
  const [at, setAt] = useState<number | null>(null);
  const [command, setCommand] = useState<string | null>(null);
  const reading = !children && selectedMessageId !== null;
  const cursor = reading ? selectedMessageId : shown.some(message => message.id === at) ? at : shown[0]?.id ?? null;
  const target = children ? undefined : shown.find(message => message.id === cursor);
  useEffect(() => { if (selectedMessageId !== null) setAt(selectedMessageId); }, [selectedMessageId]);
  const act = useRef<(key: string) => boolean>(() => false);
  act.current = key => {
    const index = shown.findIndex(message => message.id === cursor);
    const go = (by: number) => { const next = shown[Math.max(0, Math.min(shown.length - 1, index + by))]; if (!next) return false; if (reading) void mail().selectMessage(next.id); else setAt(next.id); return true; };
    switch (key) {
      case 'c': useUIStore.getState().startCompose(); return true;
      case '/': setCommand(''); return true;
      case 'arrowdown': case 'j': return !children && go(1);
      case 'arrowup': case 'k': return !children && go(-1);
      case 'escape': if (!reading) return false; closeMessage(); return true;
    }
    if (!target) return false;
    switch (key) {
      case 'enter': case 'open': void mail().selectMessage(target.id); return true;
      case 'r': void startReply(target).catch(failed('Could not open a reply')); return true;
      case 's': setCommand('snooze '); return true;
      case 'd': setCommand('due '); return true;
      case 'e': case 'delete': {
        const next = shown[index + 1] ?? shown[index - 1];
        void change([target.id], key === 'delete' ? 'delete' : { folder: 'Archive' }).then(() => { if (!next) return; if (reading) void mail().selectMessage(next.id); else setAt(next.id); });
        return true;
      }
    }
    return false;
  };
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (mailPlatform().mailboxActive?.() === false || appearanceSettings.get()) return;
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') { event.preventDefault(); setCommand(''); return; }
      if (event.metaKey || event.ctrlKey || event.altKey || typing(event.target)) return;
      if (event.key === 'Enter' && event.target instanceof HTMLButtonElement) return;
      if (act.current(event.key.toLowerCase())) event.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  const title = listTitle({ waiting: waitingMessages !== null, searching: searchResults !== null, dueOnly, folder: activeFolder });
  return <div className="rm-night" data-testid="night" data-reading={reading}>
    <NightHead onCommand={() => setCommand('')} />
    {children ? <div className="rm-night-page">{children}</div> : <>
      <h1 className="rm-sr">{title}</h1>
      {searchResults !== null && <p className="rm-night-found"><b>{searchResults.length} found for “{searchQuery}”</b><button data-testid="search-clear" onClick={searchState.close}>Clear the search</button></p>}
      <div className="rm-night-body"><NightList shown={shown} cursor={cursor} narrow={reading} />{reading && <Reader />}</div>
      {!reading && <footer className="rm-night-foot">{picked.length ? <>
        <b>{picked.length} picked</b><button data-testid="bulk-archive" onClick={() => void change(picked, { folder: 'Archive' }).then(() => listState.set({ picked: [] }))}>Archive</button><button data-testid="bulk-read" onClick={() => void change(picked, { is_read: true }).then(() => listState.set({ picked: [] }))}>Mark as read</button><button data-testid="bulk-delete" onClick={() => void change(picked, 'delete').then(() => listState.set({ picked: [] }))}>Delete</button><button data-testid="messages-clear-picks" onClick={() => listState.set({ picked: [] })}>Clear</button>
      </> : hints.map(([key, label, action]) => <button key={key} data-testid={`night-key-${action}`} disabled={action !== 'c' && !target} onClick={() => act.current(action)}><kbd>{key}</kbd>{label}</button>)}
        <span className="rm-fill" /><AccountMenu /></footer>}
    </>}
    {command !== null && <CommandBox start={command} message={target} onClose={() => setCommand(null)} />}
  </div>;
}
