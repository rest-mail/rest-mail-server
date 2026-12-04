import { useState } from 'react';
import { toast } from 'sonner';
import { deleteMessage, updateMessage } from '@webmail/api/client';
import { useMailStore } from '@webmail/stores/mailStore';
import type { MessageSummary } from '@webmail/types';
import { folderLabel, listState, senderName } from './mailbox';

const words = ['No', 'One', 'Both', 'All three', 'All four', 'All five'];

export function pickedSummary(messages: MessageSummary[]): string {
  const names = [...new Set(messages.map(senderName))];
  const people = names.length < 4 ? names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : `${names.slice(0, 3).join(', ')} and ${names.length - 3} more`;
  const unread = messages.filter(message => !message.is_read).length;
  if (!unread) return `${people}. ${messages.length === 1 ? 'It is read.' : 'All of them are read.'}`;
  if (unread === messages.length) return `${people}. ${messages.length === 1 ? 'It is unread.' : `${words[unread] ?? `All ${unread}`} are unread.`}`;
  return `${people}. ${unread} of ${messages.length} unread.`;
}

/** What to do with every picked message, in place of the reader. */
export function Picked({ messages }: { messages: MessageSummary[] }) {
  const { folders, refresh } = useMailStore();
  const [busy, setBusy] = useState(false);
  const act = async (change: Record<string, unknown> | 'delete') => {
    setBusy(true);
    try {
      for (const { id } of messages) await (change === 'delete' ? deleteMessage(id) : updateMessage(id, change));
      await refresh();
      listState.set({ picked: [] });
    } catch (error) { toast.error(error instanceof Error ? error.message : 'Message action failed'); }
    finally { setBusy(false); }
  };
  const unread = messages.some(message => !message.is_read), unstarred = messages.some(message => !message.is_starred), unflagged = messages.some(message => !message.is_flagged);
  return <main className="rm-reader rm-picked" data-testid="picked">
    <h2>{messages.length} {messages.length === 1 ? 'message' : 'messages'} picked</h2>
    <p>{pickedSummary(messages)}</p>
    <fieldset disabled={busy}>
      <button className="rm-big rm-solid" data-testid="bulk-archive" onClick={() => void act({ folder: 'Archive' })}>Archive</button>
      <select className="rm-big" data-testid="bulk-destination" aria-label="Move to a folder" value="" onChange={event => { if (event.target.value) void act({ folder: event.target.value }); }}><option value="">Move to a folder</option>{folders.map(folder => <option key={folder.name} value={folder.name}>{folderLabel(folder.name)}</option>)}</select>
      <button className="rm-big" data-testid={unread ? 'bulk-read' : 'bulk-unread'} onClick={() => void act({ is_read: unread })}>{unread ? 'Mark as read' : 'Mark as unread'}</button>
      <button className="rm-big" data-testid={unstarred ? 'bulk-star' : 'bulk-unstar'} onClick={() => void act({ is_starred: unstarred })}>{unstarred ? 'Star' : 'Remove star'}</button>
      <button className="rm-big" data-testid={unflagged ? 'bulk-flag' : 'bulk-unflag'} onClick={() => void act({ is_flagged: unflagged })}>{unflagged ? 'Flag' : 'Remove flag'}</button>
      <button className="rm-big rm-big-danger" data-testid="bulk-delete" onClick={() => void act('delete')}>Delete</button>
    </fieldset>
  </main>;
}
