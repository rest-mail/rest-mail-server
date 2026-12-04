import { useEffect, useRef, type ReactNode } from 'react';
import { Search } from 'lucide-react';
import { messagePreview } from '@webmail/lib/messagePreview';
import { useMailStore } from '@webmail/stores/mailStore';
import type { MessageSummary } from '@webmail/types';
import { highlightedSnippet, type SearchHit } from '../localMail';
import { folderLabel, longDate, senderName } from './mailbox';
import { searchQuery, searchState } from './search';

/** The plain words of a search, without its filters, for marking them in the results. */
export function searchWords(text: string): string[] {
  return [...text.matchAll(/(\w+:)?"([^"]+)"|(\S+)/g)].map(match => match[1] ? '' : match[2] ?? (/^\w+:/.test(match[3]) ? '' : match[3])).filter(word => word.length > 1);
}

export function marked(text: string, words: string[]): ReactNode {
  if (!words.length) return text;
  const pattern = new RegExp(`(${words.map(word => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'gi');
  return text.split(pattern).map((part, index) => index % 2 ? <mark key={index}>{part}</mark> : part);
}

function around(text: string, words: string[]): string {
  const at = words.reduce((first, word) => { const index = text.toLowerCase().indexOf(word.toLowerCase()); return index >= 0 && (first < 0 || index < first) ? index : first; }, -1);
  return at > 60 ? `…${text.slice(at - 40)}` : text;
}

function Hit({ message, words }: { message: SearchHit; words: string[] }) {
  return <button className="rm-hit" data-testid={`message-${message.id}`} data-unread={!message.is_read} onClick={() => void useMailStore.getState().selectMessage(message.id)}>
    <b>{message.folder === 'Sent' ? `To ${(message.recipients_to ?? []).join(', ')}` : senderName(message)}</b>
    <span><b>{marked(message.subject || '(no subject)', words)}</b><span>{message.snippet ? highlightedSnippet(message.snippet) : marked(around(messagePreview(message), words), words)}</span>{message.has_attachments && <small>Has files</small>}</span>
    <time dateTime={message.received_at}>{longDate(message.received_at)}</time>
  </button>;
}

const dates = [['', 'Any date'], ['1', 'Since yesterday'], ['7', 'Last 7 days'], ['30', 'Last 30 days'], ['365', 'Last year']] as const;
const since = (days: string) => { const date = new Date(Date.now() - Number(days) * 86_400_000); return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`; };

export function SearchScreen() {
  const draft = searchState.use();
  const { searchResults, isSearching, activeFolder } = useMailStore();
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { const field = input.current; field?.focus(); field?.setSelectionRange(field.value.length, field.value.length); }, []);
  const words = searchWords(draft.text);
  const hits = searchResults as MessageSummary[] | null;
  const groups = new Map<string, SearchHit[]>();
  hits?.forEach(hit => groups.set(hit.folder, [...groups.get(hit.folder) ?? [], hit]));
  const people = [...new Set((hits ?? []).map(hit => hit.sender))].slice(0, 12);
  const asked = !!searchQuery(draft);
  return <main className="rm-page rm-searching" data-testid="search-screen">
    <div className="rm-search-column">
      <label className="rm-search-field"><Search size={22} strokeWidth={2.2} aria-hidden="true" /><input ref={input} data-testid="search-input" aria-label="Search mail" placeholder="Search mail" value={draft.text} onChange={event => searchState.change({ text: event.target.value })} onKeyDown={event => { if (event.key === 'Escape') searchState.close(); }} />
        <button type="button" data-testid="search-clear" onClick={() => searchState.close()}>{draft.text ? 'Clear' : 'Close'}</button></label>
      <div className="rm-chips" role="group" aria-label="Search filters">
        <button data-testid="search-everywhere" aria-pressed={draft.everywhere} onClick={() => searchState.change({ everywhere: true })}>All folders</button>
        <button data-testid="search-here" aria-pressed={!draft.everywhere} onClick={() => searchState.change({ everywhere: false })}>Only {folderLabel(activeFolder)}</button>
        <label className="rm-chip-field" data-on={!!draft.from}><span className="rm-sr">From</span><input data-testid="search-from" list="search-people" placeholder="From anyone" value={draft.from} onChange={event => searchState.change({ from: event.target.value })} /><datalist id="search-people">{people.map(person => <option key={person} value={person} />)}</datalist></label>
        <select data-testid="search-date" aria-label="Date" data-on={!!draft.after} value={dates.find(([days]) => days && since(days) === draft.after)?.[0] ?? ''} onChange={event => searchState.change({ after: event.target.value ? since(event.target.value) : '' })}>{dates.map(([days, label]) => <option key={days} value={days}>{label}</option>)}</select>
        <button data-testid="search-files" aria-pressed={draft.files} onClick={() => searchState.change({ files: !draft.files })}>With files</button>
        <button data-testid="search-unread" aria-pressed={draft.unread} onClick={() => searchState.change({ unread: !draft.unread })}>Unread</button>
      </div>
      <h1 role="status">{!asked ? 'What are you looking for?' : hits === null || isSearching && !hits.length ? 'Searching' : hits.length ? `${hits.length} ${hits.length === 1 ? 'message' : 'messages'} found` : 'Nothing found'}</h1>
      {!asked && <p className="rm-muted">Type a word, a name or part of an address.</p>}
      {asked && hits?.length === 0 && !isSearching && <p className="rm-muted">No results for “{draft.text || searchQuery(draft)}”. Try fewer words, or search all folders.</p>}
      {[...groups].map(([folder, found]) => <section key={folder} aria-label={folderLabel(folder)}><h2>{folderLabel(folder)}</h2>{found.map(message => <Hit key={message.id} message={message} words={words} />)}</section>)}
    </div>
  </main>;
}
