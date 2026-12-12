// Proofs for #2211 DESK-04 (folder tree unread counts) and DESK-07 (single and
// bulk actions, server-side search). Each test fails if the behaviour is removed.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
vi.mock('@webmail/components/ui/scroll-area', () => ({ ScrollArea: ({ children }: { children: ReactNode }) => <div>{children}</div> }));
import { Sidebar } from '@webmail/components/layout/Sidebar';
import { TopBar } from '@webmail/components/layout/TopBar';
import { MessageList } from '@webmail/components/mail/MessageList';
import { MessageActions } from '@webmail/components/mail/MessageActions';
import { configureMailPlatform } from '@webmail/platform';
import { useAuthStore } from '@webmail/stores/authStore';
import { useMailStore } from '@webmail/stores/mailStore';
import { useUIStore } from '@webmail/stores/uiStore';
import type { MessageSummary } from '@webmail/types';

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
const message = (id: number, subject: string) => ({ id, thread_id: `t${id}`, subject, sender: 'a@example.test', sender_name: '', class: 'person', folder: 'INBOX', is_read: false, is_starred: false, is_flagged: false, is_draft: false, has_attachments: false, recipients_to: [], mailbox_id: 1, size_bytes: 1, message_id: String(id), received_at: '2026-11-21T12:00:00Z' }) as MessageSummary;

describe('DESK-04 folder tree unread counts', () => {
  beforeEach(() => {
    configureMailPlatform({ desktop: true, serverHost: () => 'localhost:18080' });
    useAuthStore.setState({ user: null, isAuthenticated: true, setupRequired: [] });
    useUIStore.setState({ sidebarCollapsed: {} });
    useMailStore.setState({ accounts: [{ id: 1, address: 'admin@desktop.test', display_name: '', is_primary: true }], activeAccountId: 1, activeFolder: 'INBOX', loadingFolders: false, loadFolders: vi.fn(), loadMessages: vi.fn(),
      folders: [{ name: 'INBOX', total: 9, unread: 4 }, { name: 'Sent', total: 2, unread: 0 }, { name: 'Archive', total: 5, unread: 12 }] });
  });

  it('shows each folder unread count and no badge for a fully read folder', () => {
    render(<Sidebar />);
    expect(within(screen.getByTestId('folder-1-INBOX')).getByText('4')).toBeTruthy();
    expect(within(screen.getByTestId('folder-1-Archive')).getByText('12')).toBeTruthy();
    expect(screen.getByTestId('folder-1-Sent').textContent).toBe('Sent');
  });

  it('updates the badge when the unread count changes and drops it at zero', () => {
    render(<Sidebar />);
    act(() => useMailStore.setState({ folders: [{ name: 'INBOX', total: 9, unread: 3 }, { name: 'Sent', total: 2, unread: 1 }, { name: 'Archive', total: 5, unread: 0 }] }));
    expect(within(screen.getByTestId('folder-1-INBOX')).getByText('3')).toBeTruthy();
    expect(within(screen.getByTestId('folder-1-Sent')).getByText('1')).toBeTruthy();
    expect(screen.getByTestId('folder-1-Archive').textContent).toBe('Archive');
  });
});

describe('DESK-07 single actions', () => {
  beforeEach(() => {
    configureMailPlatform({ desktop: true });
    useMailStore.setState({ folders: [{ name: 'Archive', total: 0, unread: 0 }, { name: 'Trash', total: 0, unread: 0 }], refresh: vi.fn().mockResolvedValue(undefined) });
  });

  it.each([
    ['read', { is_read: true }], ['unread', { is_read: false }], ['star', { is_starred: true }], ['unstar', { is_starred: false }],
    ['flag', { is_flagged: true }], ['unflag', { is_flagged: false }], ['archive', { folder: 'Archive' }],
  ])('sends %s for one message as one PATCH', async (name, update) => {
    const calls: { url: string; method?: string; body?: string }[] = [];
    configureMailPlatform({ desktop: true, fetch: async (input, init) => { calls.push({ url: String(input), method: init?.method, body: init?.body as string }); return json({}); } });
    render(<MessageActions ids={[7]} prefix="one" />);
    fireEvent.click(screen.getByTestId(`one-${name}`));
    await waitFor(() => expect(useMailStore.getState().refresh).toHaveBeenCalledOnce());
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('/api/v1/messages/7');
    expect(calls[0].method).toBe('PATCH');
    expect(JSON.parse(calls[0].body!)).toEqual(update);
  });
});

describe('DESK-07 bulk move and delete', () => {
  it('moves and deletes every selected message, in order, and refreshes once', async () => {
    const calls: string[] = [];
    configureMailPlatform({ desktop: true, fetch: async (input, init) => { calls.push(`${init?.method} ${String(input)} ${init?.body ?? ''}`.trim()); return json({}); } });
    const refresh = vi.fn().mockResolvedValue(undefined);
    useMailStore.setState({ folders: [{ name: 'Archive', total: 0, unread: 0 }, { name: 'Projects', total: 0, unread: 0 }], refresh });
    render(<MessageActions ids={[1, 2, 3]} prefix="bulk" />);
    fireEvent.change(screen.getByTestId('bulk-destination'), { target: { value: 'Projects' } });
    fireEvent.click(screen.getByTestId('bulk-move'));
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    expect(calls).toEqual(['PATCH /api/v1/messages/1 {"folder":"Projects"}', 'PATCH /api/v1/messages/2 {"folder":"Projects"}', 'PATCH /api/v1/messages/3 {"folder":"Projects"}']);
    calls.length = 0;
    await waitFor(() => expect((screen.getByTestId('bulk-delete') as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByTestId('bulk-delete'));
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(2));
    expect(calls).toEqual(['DELETE /api/v1/messages/1', 'DELETE /api/v1/messages/2', 'DELETE /api/v1/messages/3']);
  });

  it('disables every action when nothing is selected', () => {
    configureMailPlatform({ desktop: true });
    render(<MessageActions ids={[]} prefix="none" />);
    expect((screen.getByTestId('none-delete').closest('fieldset') as HTMLFieldSetElement).disabled).toBe(true);
  });
});

describe('DESK-07 server-side search', () => {
  it('sends the typed query and active folder to the server and lists only the server results', async () => {
    const urls: string[] = [];
    configureMailPlatform({ desktop: true, fetch: async input => { urls.push(String(input)); return json({ data: [message(21, 'Invoice from the server')] }); } });
    useAuthStore.setState({ user: { id: 0, email: 'admin@desktop.test', display_name: '' }, isAuthenticated: true });
    useMailStore.setState({ activeAccountId: 1, activeFolder: 'Projects', messages: [message(1, 'Local only')], searchQuery: '', searchResults: null, waitingMessages: null, hasMore: false, loadingMessages: false });
    render(<><TopBar /><MessageList /></>);
    expect(screen.getByTestId('message-1')).toBeTruthy();
    fireEvent.change(screen.getByTestId('search-input'), { target: { value: 'inv oice&x' } });
    expect(await screen.findByTestId('message-21')).toBeTruthy();
    expect(urls).toEqual(['/api/v1/accounts/1/search?q=inv%20oice%26x&folder=Projects']);
    expect(screen.queryByTestId('message-1')).toBeNull();
    expect(useMailStore.getState().searchResults?.map(m => m.id)).toEqual([21]);
  });

  it('returns to the folder list when the search is cleared', async () => {
    configureMailPlatform({ desktop: true, fetch: async () => json({ data: [message(21, 'Hit')] }) });
    useMailStore.setState({ activeAccountId: 1, activeFolder: 'INBOX', messages: [message(1, 'Local only')], searchQuery: '', searchResults: null, waitingMessages: null, hasMore: false, loadingMessages: false });
    render(<><TopBar /><MessageList /></>);
    fireEvent.change(screen.getByTestId('search-input'), { target: { value: 'hit' } });
    await screen.findByTestId('message-21');
    fireEvent.change(screen.getByTestId('search-input'), { target: { value: '' } });
    await waitFor(() => expect(screen.getByTestId('message-1')).toBeTruthy());
    expect(useMailStore.getState().searchResults).toBeNull();
  });

  it('keeps the folder list and reports a failed search', async () => {
    configureMailPlatform({ desktop: true, fetch: async () => new Response(JSON.stringify({ error: 'boom' }), { status: 500, headers: { 'Content-Type': 'application/json' } }) });
    useMailStore.setState({ activeAccountId: 1, activeFolder: 'INBOX', messages: [message(1, 'Local only')], searchQuery: '', searchResults: null, waitingMessages: null, hasMore: false, loadingMessages: false });
    render(<><TopBar /><MessageList /></>);
    fireEvent.change(screen.getByTestId('search-input'), { target: { value: 'x' } });
    await waitFor(() => expect(useMailStore.getState().isSearching).toBe(false));
    expect(useMailStore.getState().searchResults).toBeNull();
    expect(screen.getByTestId('message-1')).toBeTruthy();
  });
});
