import { forwardRef, useCallback } from 'react';
import { ArrowLeft, MoreHorizontal, Paperclip, Search, Star, X } from 'lucide-react';
import { messagePreview } from '@webmail/lib/messagePreview';
import { formatListDate } from '@webmail/lib/listDate';
import { mailPlatform } from '@webmail/platform';
import { useMailStore } from '@webmail/stores/mailStore';
import type { MessageSummary } from '@webmail/types';
import { dayGroup, folderLabel, howLong, listState, relativeDay, senderName, useListKeys, useShownMessages, type Sort } from './mailbox';
import { searchState } from './search';
import { Menu } from './Menu';

export function listTitle(state: { waiting: boolean; searching: boolean; dueOnly: boolean; folder: string }) {
  return state.searching ? 'Results' : state.waiting ? 'Waiting on others' : state.dueOnly ? 'Due soon' : folderLabel(state.folder);
}

export function rowMark(message: MessageSummary): string {
  if (message.due && message.due_source !== 'parsed') return `Due ${relativeDay(message.due)}`;
  if (message.awaiting_since) return `Waiting ${howLong(message.awaiting_since)}`;
  return '';
}

function Row({ message, selected, picked, picking }: { message: MessageSummary; selected: boolean; picked: boolean; picking: boolean }) {
  const pick = () => listState.set({ picked: picked ? listState.get().picked.filter(id => id !== message.id) : [...listState.get().picked, message.id] });
  const mark = rowMark(message);
  return <div className="rm-row" data-unread={!message.is_read} data-selected={selected && !picking} data-picked={picked} data-picking={picking}>
    <label className="rm-row-pick"><input type="checkbox" data-testid={`message-select-${message.id}`} aria-label={`Select ${message.subject}`} checked={picked} onChange={pick} /><span aria-hidden="true" /></label>
    <button data-testid={`message-${message.id}`} className="rm-row-open" aria-current={selected ? 'true' : undefined} onClick={event => { if (event.metaKey || event.ctrlKey) { pick(); return; } void useMailStore.getState().selectMessage(message.id); }}>
      <span className="rm-row-from"><span>{senderName(message)}</span>{(message.is_flagged || message.is_starred) && <Star size={13} aria-label={message.is_flagged ? 'Flagged' : 'Starred'} className="rm-row-star" />}{message.has_attachments && <Paperclip size={13} aria-label="Has attachments" />}</span>
      <span className="rm-row-time">{formatListDate(message.received_at, new Date(), true)}</span>
      <span className="rm-row-subject">{message.subject || '(no subject)'}</span>
      <span className="rm-row-preview desktop-message-preview">{messagePreview(message)}</span>
      {mark && <span className="rm-row-mark">{mark}</span>}
    </button>
  </div>;
}

export const MailList = forwardRef<HTMLElement, { results?: boolean }>(function MailList({ results = false }, ref) {
  const { selectedMessageId, loadingMessages, activeFolder, hasMore, loadMoreMessages, waitingMessages, waitingHasMore, loadMoreWaiting, clearWaiting, searchResults, searchQuery, refresh } = useMailStore();
  const { sort, threaded, hideLists, dueOnly, picked } = listState.use();
  const { all, shown } = useShownMessages();
  const active = useCallback(() => mailPlatform().mailboxActive?.() !== false, []);
  useListKeys(shown, active);
  const waiting = waitingMessages !== null, searching = results || searchResults !== null;
  const lists = all.filter(message => message.class === 'newsletter').length;
  const grouped = !dueOnly && (sort === 'newest' || sort === 'oldest');
  const everyPicked = shown.length > 0 && shown.every(message => picked.includes(message.id));
  const title = listTitle({ waiting, searching, dueOnly, folder: activeFolder });
  let group = '';
  return <section className="rm-list" aria-label={title} ref={ref} data-testid="mail-list">
    {picked.length > 0 ? <div className="rm-list-head rm-list-head-picked">
      <label className="rm-check"><input type="checkbox" data-testid="messages-select-all" aria-label="Select all messages" checked={everyPicked} onChange={event => listState.set({ picked: event.target.checked ? shown.map(message => message.id) : [] })} /><span aria-hidden="true" /></label>
      <h1>{picked.length} picked</h1>
      <button className="rm-quiet" data-testid="messages-clear-picks" onClick={() => listState.set({ picked: [] })}>Clear</button>
    </div> : <div className="rm-list-head">
      {results && <button className="rm-icon" data-testid="search-back" aria-label="Back to results" onClick={() => useMailStore.setState({ selectedMessageId: null, selectedMessage: null })}><ArrowLeft size={18} aria-hidden="true" /></button>}
      <h1>{title}</h1>
      {!waiting && !dueOnly && <select className="rm-quiet" data-testid="messages-sort" aria-label="Sort messages" value={sort} onChange={event => listState.set({ sort: event.target.value as Sort })}><option value="newest">Newest first</option><option value="oldest">Oldest first</option><option value="subject">Subject</option><option value="sender">Sender</option></select>}
      <Menu className="rm-list-menu" label="List options" testId="messages-menu" trigger={<MoreHorizontal size={18} aria-hidden="true" />}>
        <label className="rm-menu-check"><input type="checkbox" data-testid="messages-select-all" aria-label="Select all messages" checked={everyPicked} onChange={event => listState.set({ picked: event.target.checked ? shown.map(message => message.id) : [] })} /> Pick all</label>
        <label className="rm-menu-check"><input type="checkbox" data-testid="messages-threaded" checked={threaded} onChange={event => listState.set({ threaded: event.target.checked })} /> Group conversations</label>
        {lists > 0 && <label className="rm-menu-check"><input type="checkbox" data-testid="messages-hide-lists" checked={hideLists} onChange={event => listState.set({ hideLists: event.target.checked })} /> Hide newsletters ({lists})</label>}
        <button data-testid="messages-refresh" onClick={() => void refresh()}>Check for new mail</button>
      </Menu>
    </div>}
    <div className="rm-list-search">{waiting ? <button className="rm-quiet" data-testid="waiting-clear" onClick={clearWaiting}><X size={15} aria-hidden="true" /> Back to {folderLabel(activeFolder)}</button>
      : results ? <span className="rm-list-query">{searchQuery}</span>
        : <label className="rm-search"><Search size={17} aria-hidden="true" /><input data-testid="search-input" aria-label="Search mail" placeholder="Search mail" value="" onChange={event => searchState.open(event.target.value)} onKeyDown={event => { if (event.key === 'Enter') searchState.open(); }} /></label>}</div>
    <div className="rm-rows" data-loading={loadingMessages}>
      {loadingMessages && !all.length ? <div className="rm-rows-loading" role="status" aria-label="Loading messages">{Array.from({ length: 7 }, (_, index) => <i key={index} />)}</div>
        : shown.length === 0 ? <div className="rm-empty"><p>{searching ? `No results for “${searchQuery}”.` : waiting ? 'No messages waiting for a reply.' : dueOnly ? 'Nothing is due.' : `No messages in ${folderLabel(activeFolder)}.`}</p></div>
          : shown.map(message => {
            const label = grouped ? dayGroup(message.received_at) : '';
            const heading = label !== group;
            group = label;
            return <div className="rm-row-slot" key={message.id}>
              {heading && <h2 className="rm-group">{label}</h2>}
              <Row message={message} selected={selectedMessageId === message.id} picked={picked.includes(message.id)} picking={picked.length > 0} />
            </div>;
          })}
      {!searching && (waiting ? waitingHasMore : hasMore) && <button className="rm-more" data-testid="messages-load-more" onClick={() => void (waiting ? loadMoreWaiting() : loadMoreMessages())}>Load more messages</button>}
    </div>
  </section>;
});
