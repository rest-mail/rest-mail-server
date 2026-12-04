import { useState } from 'react';
import { toast } from 'sonner';
import { Check, MoreHorizontal, Plus, SquarePen } from 'lucide-react';
import * as api from '@webmail/api/client';
import { displayAddress } from '@webmail/lib/addressDisplay';
import { mailPlatform } from '@webmail/platform';
import { useAuthStore } from '@webmail/stores/authStore';
import { useMailStore } from '@webmail/stores/mailStore';
import { useUIStore, type View } from '@webmail/stores/uiStore';
import { appearanceSettings } from '../appearance/engine';
import { searchState } from './search';
import { counts, dueMessages, folderLabel, initialsOf, listState } from './mailbox';
import { Menu } from './Menu';

const systemFolders = ['INBOX', 'Drafts', 'Sent', 'Archive', 'Junk', 'Trash'];
const order = (name: string) => ({ Drafts: 0, Sent: 1, Archive: 2, Junk: 9, Trash: 10 } as Record<string, number>)[name] ?? 5;

export async function openFolder(name: string) {
  searchState.close();
  listState.set({ dueOnly: false, asList: false });
  useUIStore.getState().setView('mail');
  await useMailStore.getState().selectFolder(name);
}
export async function openWaiting() {
  searchState.close();
  listState.set({ dueOnly: false });
  useUIStore.getState().setView('mail');
  useMailStore.setState({ selectedMessageId: null, selectedMessage: null });
  await useMailStore.getState().showWaiting();
}
export async function openDue() {
  await openFolder('INBOX');
  listState.set({ dueOnly: true });
}

function NavRow({ label, count, current, testId, onClick }: { label: string; count?: number | string; current?: boolean; testId: string; onClick: () => void }) {
  return <button className="rm-nav" data-testid={testId} aria-current={current ? 'page' : undefined} onClick={onClick}><span>{label}</span>{!!count && count !== '0' && <span className="rm-nav-count">{count}</span>}</button>;
}

function FolderRow({ account, name, current }: { account: number; name: string; current: boolean }) {
  const { activeFolder, loadFolders, selectFolder } = useMailStore();
  const [renaming, setRenaming] = useState(false);
  const [value, setValue] = useState(name);
  const report = (error: unknown, fallback: string) => toast.error(error instanceof Error ? error.message : fallback);
  const rename = async () => {
    const next = value.trim();
    setRenaming(false);
    if (!next || next === name) return;
    try {
      await api.renameFolder(account, name, next);
      await loadFolders();
      if (activeFolder === name) await selectFolder(next);
      toast.success(`Folder renamed to "${next}"`);
    } catch (error) { report(error, 'Failed to rename folder'); }
  };
  const remove = async () => {
    if (!window.confirm(`Delete folder "${name}"? Messages in this folder will be lost.`)) return;
    try {
      await api.deleteFolder(account, name);
      await loadFolders();
      if (activeFolder === name) await selectFolder('INBOX');
      toast.success(`Folder "${name}" deleted`);
    } catch (error) { report(error, 'Failed to delete folder'); }
  };
  if (renaming) return <input autoFocus className="rm-nav-input" aria-label={`New name for ${name}`} value={value} onChange={event => setValue(event.target.value)} onBlur={() => void rename()}
    onKeyDown={event => { if (event.key === 'Enter') void rename(); if (event.key === 'Escape') setRenaming(false); }} />;
  return <div className="rm-nav-row">
    <NavRow label={folderLabel(name)} testId={`folder-${account}-${name}`} current={current} onClick={() => void openFolder(name)} />
    {!systemFolders.includes(name) && <Menu className="rm-nav-more" label={`${name} folder actions`} testId={`folder-actions-${name}`} trigger={<MoreHorizontal size={15} aria-hidden="true" />}>
      <button data-testid={`folder-rename-${name}`} onClick={() => { setValue(name); setRenaming(true); }}>Rename</button>
      <button data-testid={`folder-delete-${name}`} className="rm-danger" onClick={() => void remove()}>Delete</button>
    </Menu>}
  </div>;
}

function NewFolder({ account }: { account: number }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const create = async () => {
    const wanted = name.trim();
    setOpen(false);
    setName('');
    if (!wanted) return;
    try {
      await api.createFolder(account, wanted);
      await useMailStore.getState().loadFolders();
      toast.success(`Folder "${wanted}" created`);
    } catch (error) { toast.error(error instanceof Error ? error.message : 'Failed to create folder'); }
  };
  if (!open) return <button className="rm-nav rm-nav-quiet" data-testid="folder-new" onClick={() => setOpen(true)}><Plus size={15} aria-hidden="true" /><span>New folder</span></button>;
  return <input autoFocus className="rm-nav-input" aria-label="Folder name" data-testid="folder-new-name" placeholder="Folder name" value={name} onChange={event => setName(event.target.value)} onBlur={() => void create()}
    onKeyDown={event => { if (event.key === 'Enter') void create(); if (event.key === 'Escape') { setName(''); setOpen(false); } }} />;
}

export function openAccountSettings(id: number) {
  useUIStore.getState().setSelectedAccountId(id);
  useUIStore.getState().setView('accountSettings');
}

export function AccountMenu({ className = '' }: { className?: string }) {
  const { accounts, activeAccountId, setActiveAccount } = useMailStore();
  const user = useAuthStore(state => state.user);
  const setView = useUIStore(state => state.setView);
  const active = accounts.find(account => account.id === activeAccountId) ?? accounts[0];
  const address = displayAddress(active?.address ?? user?.email ?? '');
  const name = active?.display_name || user?.display_name || '';
  return <Menu className={`rm-account ${className}`} label="Account" testId="account-menu" placement="top"
    trigger={<><span className="rm-account-mark" aria-hidden="true">{initialsOf(name || address).slice(0, 1)}</span><span className="rm-account-text">{name && <b>{name}</b>}<small title={address}>{address}</small></span></>}>
    {accounts.length > 1 && accounts.map(account => <button key={account.id} data-testid={`account-${account.id}`} aria-pressed={account.id === activeAccountId} onClick={() => { setActiveAccount(account.id); void openFolder('INBOX'); }}><span>{displayAddress(account.address)}</span>{account.id === activeAccountId && <Check size={15} aria-hidden="true" />}</button>)}
    {accounts.length > 1 && <hr />}
    {active && <button data-testid="account-settings" onClick={() => openAccountSettings(active.id)}>Account settings</button>}
    <button data-testid="appearance-menu" onClick={() => appearanceSettings.open()}>Appearance</button>
    <button data-testid="account-add" onClick={() => setView('addAccount')}>Add an account</button>
    {mailPlatform().importThunderbird && <button data-testid="import-thunderbird" onClick={() => mailPlatform().importThunderbird?.()}>Import from Thunderbird…</button>}
    <hr />
    <button data-testid="session-signout" onClick={() => void useAuthStore.getState().logout()}>Sign out</button>
  </Menu>;
}

export function Side() {
  const { accounts, folders, messages, activeFolder, activeAccountId, loadingFolders, waitingMessages } = useMailStore();
  const { view, startCompose, setView } = useUIStore();
  const { dueOnly } = listState.use();
  const searching = searchState.use().open;
  const { held, scheduled, waiting } = counts.use();
  const inbox = folders.find(folder => folder.name === 'INBOX');
  const due = activeFolder === 'INBOX' ? dueMessages(messages).length : 0;
  const reading = view === 'mail' && !searching;
  const inFolder = reading && waitingMessages === null && !dueOnly;
  const rest = folders.filter(folder => folder.name !== 'INBOX').sort((first, second) => order(first.name) - order(second.name));
  const goTo = (next: View) => () => { searchState.close(); setView(next); };
  return <nav className="rm-side" aria-label="Folders" data-testid="side">
    <div className="rm-side-top" aria-hidden="true" />
    <button className="rm-new" data-testid="compose-open" onClick={() => startCompose()}><SquarePen size={18} aria-hidden="true" />New message</button>
    <div className="rm-side-scroll">
      {activeAccountId !== null && (loadingFolders && !folders.length ? <div className="rm-nav-loading" role="status" aria-label="Loading folders"><i /><i /><i /></div> : <>
        {inbox && <NavRow label="Inbox" count={inbox.unread} testId={`folder-${activeAccountId}-INBOX`} current={inFolder && activeFolder === 'INBOX'} onClick={() => void openFolder('INBOX')} />}
        <NavRow label="Waiting on others" count={waiting} testId="nav-waiting" current={reading && waitingMessages !== null} onClick={() => void openWaiting()} />
        <NavRow label="Due soon" count={due} testId="nav-due" current={reading && dueOnly} onClick={() => void openDue()} />
        <NavRow label="Scheduled" count={scheduled} testId="nav-scheduled" current={view === 'scheduled'} onClick={goTo('scheduled')} />
        <NavRow label="Held for review" count={held} testId="nav-held" current={view === 'quarantine'} onClick={goTo('quarantine')} />
        <div className="rm-side-line" />
        {rest.map(folder => <FolderRow key={folder.name} account={activeAccountId} name={folder.name} current={inFolder && activeFolder === folder.name} />)}
        <NewFolder account={activeAccountId} />
      </>)}
    </div>
    <NavRow label="Settings" testId="nav-settings" current={false} onClick={() => { const account = accounts.find(item => item.id === activeAccountId) ?? accounts[0]; if (account) openAccountSettings(account.id); else setView('settings'); }} />
    <AccountMenu />
  </nav>;
}
