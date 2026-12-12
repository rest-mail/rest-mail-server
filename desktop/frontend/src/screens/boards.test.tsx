import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
vi.mock('@wailsio/runtime', () => ({ Call: { ByName: vi.fn(async () => null) }, Events: { On: vi.fn(), Emit: vi.fn() } }));
vi.mock('../About', () => ({ AboutRelease: () => null }));
vi.mock('@webmail/api/client', async original => ({ ...await original<object>(), listThreads: vi.fn(async () => ({ data: [] })), listQuarantine: vi.fn(async () => ({ data: [] })), listScheduled: vi.fn(async () => ({ data: [] })), updateMessage: vi.fn(async () => ({})), deleteMessage: vi.fn(async () => ({})) }));
import * as api from '@webmail/api/client';
import type { MessageSummary } from '@webmail/types';
import { useMailStore } from '@webmail/stores/mailStore';
import { useUIStore } from '@webmail/stores/uiStore';
import { layoutPreferences } from '../layout';
import { LayoutPictures } from './Looks';
import { commands } from './Night';
import { listState } from './mailbox';
import { searchState } from './search';
import { Shell } from './Shell';
import { settled } from './turnRules';

const hour = 3_600_000;
const message = (id: number, patch: Partial<MessageSummary> = {}): MessageSummary => ({ class: 'person', id, mailbox_id: 1, thread_id: `t${id}`, folder: 'INBOX', message_id: `<${id}>`, sender: 'priya@nairsurveys.example', sender_name: 'Priya Nair', recipients_to: ['sam@oakyard.example'], subject: `Subject ${id}`, body_text: 'Can you tell me by Wednesday?', size_bytes: 1, has_attachments: false, is_read: true, is_flagged: false, is_starred: false, is_draft: false, received_at: new Date(Date.now() - id * hour).toISOString(), ...patch });
const session = {} as never;
const mail = () => useMailStore.getState();

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  settled.set({ ids: [] });
  listState.set({ dueOnly: false, asList: false, picked: [] });
  searchState.close();
  useUIStore.setState({ view: 'mail', composeState: null });
  useMailStore.setState({ accounts: [{ id: 1, address: 'sam@oakyard.example', display_name: 'Sam Harper', is_primary: true }], activeAccountId: 1, activeFolder: 'INBOX', folders: [{ name: 'INBOX', unread: 1, total: 3 }, { name: 'Archive', unread: 0, total: 0 }, { name: 'Workshop', unread: 0, total: 0 }] as never, messages: [message(1), message(2, { class: 'newsletter', sender_name: 'Field Notes', body_text: 'Five boats.' })], waitingMessages: null, searchResults: null, searchQuery: '', selectedMessage: null, selectedMessageId: null, loadingMessages: false, loadingMessage: false, refresh: vi.fn(async () => {}), selectMessage: vi.fn(async () => {}), selectFolder: vi.fn(async () => {}), loadFolders: vi.fn(async () => {}) } as never);
  layoutPreferences.select('columns');
});

describe('Turns', () => {
  it('shows the Inbox as a board and takes settled conversations off it', async () => {
    layoutPreferences.select('turns');
    render(<Shell session={session} />);
    expect(await screen.findByText('One conversation needs your answer.')).toBeTruthy();
    expect(screen.getByText('Can you tell me by Wednesday?')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /^No reply needed/ }));
    expect(await screen.findByText('All answered. Nothing needs you.')).toBeTruthy();
  });
  it('goes back to the ordinary list for other folders, searches and lists', () => {
    layoutPreferences.select('turns');
    const { container } = render(<Shell session={session} />);
    const shown = () => container.querySelector('.rm-shell')?.getAttribute('data-screen');
    expect(shown()).toBe('turns');
    act(() => useMailStore.setState({ activeFolder: 'Archive' }));
    expect(shown()).toBe('mail');
    act(() => { useMailStore.setState({ activeFolder: 'INBOX' }); listState.set({ dueOnly: true }); });
    expect(shown()).toBe('mail');
  });
});

describe('Night desk', () => {
  it('opens the command box with Command K and runs what it finds', async () => {
    layoutPreferences.select('night');
    render(<Shell session={session} />);
    fireEvent.keyDown(window, { key: 'k', metaKey: true });
    fireEvent.change(await screen.findByTestId('night-command-text'), { target: { value: 'go to arch' } });
    fireEvent.keyDown(screen.getByTestId('night-command-text'), { key: 'Enter' });
    await waitFor(() => expect(mail().selectFolder).toHaveBeenCalledWith('Archive'));
    expect(screen.queryByTestId('night-command-text')).toBeNull();
  });
  it('lists what can be done with the message first', async () => {
    const list = commands(message(1), ['INBOX', 'Archive', 'Workshop'], '');
    expect(list.slice(0, 2).map(item => item.label)).toEqual(['Reply to Priya', 'Archive']);
    list[1].run();
    await waitFor(() => expect(api.updateMessage).toHaveBeenCalledWith(1, { folder: 'Archive' }));
    expect(commands(message(1, { is_read: false }), [], 'mark').map(item => item.label)).toEqual(['Mark as read', 'Search mail for “mark”']);
    expect(commands(message(1), ['INBOX', 'Workshop'], 'move').map(item => item.label)).toEqual(['Move to Workshop', 'Search mail for “move”']);
    expect(commands(undefined, [], 'reply').map(item => item.label)).toEqual(['Search mail for “reply”']);
  });
});

describe('layout pictures', () => {
  it('shows which layout is on and switches it', () => {
    render(<LayoutPictures />);
    expect(screen.getByTestId('look-columns').getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(screen.getByTestId('look-night'));
    expect(layoutPreferences.get().layout).toBe('night');
    expect(screen.getByTestId('look-night').getAttribute('aria-pressed')).toBe('true');
  });
});
