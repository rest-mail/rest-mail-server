import { useMailStore } from '@webmail/stores/mailStore';
import { createStore } from './mailbox';

export interface SearchDraft { open: boolean; text: string; everywhere: boolean; from: string; after: string; files: boolean; unread: boolean }
const empty: SearchDraft = { open: false, text: '', everywhere: true, from: '', after: '', files: false, unread: false };
const store = createStore<SearchDraft>(empty);
let timer: ReturnType<typeof setTimeout> | undefined;

/** The search words plus every filter, in the syntax the server and the local index share. */
export function searchQuery({ text, from, after, files, unread }: Omit<SearchDraft, 'open' | 'everywhere'>): string {
  const quoted = from.trim().replace(/"/g, '');
  return [text.trim(), quoted && `from:${/\s/.test(quoted) ? `"${quoted}"` : quoted}`, after && `after:${after}`, files && 'has:attachment', unread && 'is:unread'].filter(Boolean).join(' ');
}

function run() {
  clearTimeout(timer);
  const draft = store.get(), query = searchQuery(draft);
  timer = setTimeout(() => {
    const mail = useMailStore.getState();
    if (!store.get().open || !query) { if (mail.searchQuery) mail.clearSearch(); return; }
    useMailStore.setState({ selectedMessageId: null, selectedMessage: null });
    void mail.searchMessages(query, draft.everywhere ? '' : mail.activeFolder);
  }, 300);
}

export const searchState = {
  get: store.get, use: store.use,
  open: (text = '') => { store.set({ ...store.get(), open: true, text }); run(); },
  change: (patch: Partial<SearchDraft>) => { store.set(patch); run(); },
  close: () => {
    clearTimeout(timer);
    if (!store.get().open && !useMailStore.getState().searchQuery) return;
    store.set(empty);
    useMailStore.getState().clearSearch();
  },
};
