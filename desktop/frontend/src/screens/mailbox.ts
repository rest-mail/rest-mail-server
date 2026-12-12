import { useEffect, useMemo, useSyncExternalStore } from 'react';
import * as api from '@webmail/api/client';
import { visibleMessages } from '@webmail/lib/messageClass';
import { displayAddress } from '@webmail/lib/addressDisplay';
import { useAuthStore } from '@webmail/stores/authStore';
import { useMailStore } from '@webmail/stores/mailStore';
import { useUIStore } from '@webmail/stores/uiStore';
import type { MessageSummary } from '@webmail/types';

export type Sort = 'newest' | 'oldest' | 'subject' | 'sender';

/** A tiny external store: the desktop bundle has no state library of its own. */
export function createStore<State extends object>(initial: State) {
  let state = initial;
  const listeners = new Set<() => void>();
  const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
  const get = () => state;
  return {
    get, subscribe,
    set: (patch: Partial<State>) => { state = { ...state, ...patch }; listeners.forEach(listener => listener()); },
    use: () => useSyncExternalStore(subscribe, get),
  };
}

/** What the message list is showing besides the folder itself. */
export const listState = createStore({ sort: 'newest' as Sort, threaded: false, hideLists: false, dueOnly: false, asList: false, picked: [] as number[] });

/** Numbers beside the folder names. A missing number means the server did not answer. */
export const counts = createStore<{ held?: number; scheduled?: number; waiting?: string }>({});

export async function refreshCounts(account: number | null) {
  if (!account) { counts.set({ held: undefined, scheduled: undefined, waiting: undefined }); return; }
  const [held, scheduled, waiting] = await Promise.allSettled([api.listQuarantine(account), api.listScheduledMessages(), api.listAwaitingThreads(account)]);
  if (useMailStore.getState().activeAccountId !== account) return;
  counts.set({
    held: held.status === 'fulfilled' ? held.value.data?.length : undefined,
    scheduled: scheduled.status === 'fulfilled' ? scheduled.value.data?.length : undefined,
    waiting: waiting.status === 'fulfilled' && waiting.value.data ? `${waiting.value.data.length}${waiting.value.pagination?.has_more ? '+' : ''}` : undefined,
  });
}

/** Loads the account, its folders and its messages once somebody is signed in. */
export function useMailbox() {
  const user = useAuthStore(state => state.user);
  const account = useMailStore(state => state.activeAccountId);
  const folder = useMailStore(state => state.activeFolder);
  const query = useMailStore(state => state.searchQuery);
  const view = useUIStore(state => state.view);
  useEffect(() => { if (user) void useMailStore.getState().loadAccounts(); }, [user]);
  useEffect(() => {
    if (!account) return;
    void useMailStore.getState().loadFolders();
    void useMailStore.getState().loadMessages();
  }, [account]);
  useEffect(() => { void refreshCounts(account).catch(() => {}); }, [account, view]);
  useEffect(() => listState.set({ picked: [] }), [account, folder, query]);
}

export const folderLabel = (name: string) => name === 'INBOX' ? 'Inbox' : name;
export const senderName = (message: Pick<MessageSummary, 'sender' | 'sender_name'>) => message.sender_name || displayAddress(message.sender);
export const initialsOf = (name: string) => name.split(/[\s@._-]+/).filter(Boolean).slice(0, 2).map(word => [...word][0]!.toUpperCase()).join('') || '?';
export const firstName = (message: Pick<MessageSummary, 'sender' | 'sender_name'>) => (message.sender_name || displayAddress(message.sender).split('@')[0]).split(/\s+/)[0];

const startOfDay = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
export function dayGroup(value: string, now = new Date()): string {
  const days = Math.round((startOfDay(now) - startOfDay(new Date(value))) / 86_400_000);
  if (days <= 0) return 'Today';
  if (days === 1) return 'Yesterday';
  if (days < 7) return 'This week';
  if (days < 14) return 'Last week';
  return 'Earlier';
}

export function relativeDay(value: string, now = new Date()): string {
  const date = new Date(value), days = Math.round((startOfDay(date) - startOfDay(now)) / 86_400_000);
  if (days === 0) return 'today';
  if (days === 1) return 'tomorrow';
  if (days === -1) return 'yesterday';
  if (days > 1 && days < 7) return date.toLocaleDateString([], { weekday: 'long' });
  return date.toLocaleDateString([], { day: 'numeric', month: 'long' });
}

export function longDate(value: string, now = new Date()): string {
  const date = new Date(value), time = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const days = Math.round((startOfDay(now) - startOfDay(date)) / 86_400_000);
  if (days === 0) return `Today, ${time}`;
  if (days === 1) return `Yesterday, ${time}`;
  return `${date.toLocaleDateString([], { day: 'numeric', month: 'long', ...(date.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }) })}, ${time}`;
}

export function howLong(since: string, now = Date.now()): string {
  const hours = Math.max(0, (now - Date.parse(since)) / 3_600_000);
  if (hours < 1) return 'under an hour';
  if (hours < 24) { const whole = Math.round(hours); return `${whole} ${whole === 1 ? 'hour' : 'hours'}`; }
  const days = Math.round(hours / 24);
  return `${days} ${days === 1 ? 'day' : 'days'}`;
}

export function fileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Every message with a date, also one the server only found in the text: the list and its number agree. */
export const dueMessages = (messages: MessageSummary[]) => messages.filter(message => message.due);

export function shownMessages(messages: MessageSummary[], options: { sort: Sort; threaded: boolean; hideLists: boolean; dueOnly: boolean }, selected: number | null): MessageSummary[] {
  const { sort, threaded, hideLists, dueOnly } = options;
  const kept = dueOnly ? dueMessages(messages) : visibleMessages(messages, hideLists, selected);
  const ordered = [...kept].sort((first, second) => dueOnly ? Date.parse(first.due!) - Date.parse(second.due!)
    : sort === 'subject' ? first.subject.localeCompare(second.subject)
      : sort === 'sender' ? first.sender.localeCompare(second.sender)
        : (sort === 'oldest' ? 1 : -1) * (Date.parse(first.received_at) - Date.parse(second.received_at)));
  if (!threaded) return ordered;
  const seen = new Set<string>();
  return ordered.filter(message => {
    const thread = message.thread_id || String(message.id);
    if (seen.has(thread)) return false;
    seen.add(thread);
    return true;
  });
}

/** The messages on screen, whichever of the folder, search or waiting list is open. */
export function useShownMessages() {
  const { messages, searchResults, waitingMessages, selectedMessageId } = useMailStore();
  const options = listState.use();
  const all = waitingMessages ?? searchResults ?? messages;
  const special = waitingMessages !== null || searchResults !== null;
  const shown = useMemo(() => shownMessages(all, { ...options, hideLists: options.hideLists && !special, dueOnly: options.dueOnly && !special }, selectedMessageId), [all, options, selectedMessageId, special]);
  return { all, shown };
}

export const typing = (target: EventTarget | null) => target instanceof Element && (['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) || !!target.closest('[contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="dialog"], [role="slider"]'));

/** Arrow keys, J/K, Enter, E and Delete work on the open list without stealing typing. */
export function useListKeys(shown: MessageSummary[], active: () => boolean) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!active() || !shown.length || typing(event.target) || event.metaKey || event.ctrlKey || event.altKey) return;
      const { selectedMessageId, selectMessage, refresh } = useMailStore.getState();
      const index = shown.findIndex(message => message.id === selectedMessageId);
      if (selectedMessageId && (event.key === 'Delete' || event.key.toLowerCase() === 'e' || event.key === 'Enter')) {
        event.preventDefault();
        if (event.key === 'Enter') { void selectMessage(selectedMessageId); return; }
        const next = shown[index + 1] ?? shown[index - 1];
        void (event.key === 'Delete' ? api.deleteMessage(selectedMessageId) : api.updateMessage(selectedMessageId, { folder: 'Archive' }))
          .then(async () => { await refresh(); if (next) await selectMessage(next.id); });
      } else if (event.key === 'ArrowDown' || event.key === 'j') {
        event.preventDefault();
        void selectMessage(shown[Math.min(index + 1, shown.length - 1)].id);
      } else if (event.key === 'ArrowUp' || event.key === 'k') {
        event.preventDefault();
        void selectMessage(shown[Math.max(index - 1, 0)].id);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [shown, active]);
}
