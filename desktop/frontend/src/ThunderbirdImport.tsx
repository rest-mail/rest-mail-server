import { Call } from '@wailsio/runtime';
import { useEffect, useRef, useState } from 'react';
import { useMailStore } from '@webmail/stores/mailStore';
import { useAuthStore } from '@webmail/stores/authStore';
import { importSheet, useImportSheet } from './importSheet';
import { TallBrace } from './screens/Braces';
import { Field } from './screens/controls';
import { SettingsNav } from './screens/SettingsNav';
import './thunderbird-import.css';

export interface ImportFolder { id: string; account: string; name: string; destination: string; bytes: number; messages: number; expunged: number; problem?: string }
export interface ImportProfile { id: string; name: string; folders: ImportFolder[] }
export interface ImportCatalog { profiles: ImportProfile[]; scanning: boolean; running: boolean; problem?: string }
export interface ImportSelection { profile_id: string; folders: string[]; account_id: number }
export interface ImportProgress { state: string; selection: ImportSelection; folder: string; messages: number; total_messages: number; bytes: number; total_bytes: number; imported: number; duplicates: number; expunged: number; failed: number; failures: { folder: string; message?: number; reason: string }[] }

export const thunderbird = {
  profiles: () => Call.ByName('main.Imports.Profiles') as Promise<ImportCatalog>,
  refreshProfiles: () => Call.ByName('main.Imports.RefreshProfiles') as Promise<ImportCatalog>,
  start: (selection: ImportSelection) => Call.ByName('main.Imports.Start', selection) as Promise<ImportProgress>,
  status: (cancel = false) => Call.ByName('main.Imports.Status', cancel) as Promise<ImportProgress>,
};

export function formatImportBytes(value: number): string {
  if (value < 1024) return `${value} B`;
  const unit = value < 1024 ** 2 ? 1 : value < 1024 ** 3 ? 2 : 3;
  return `${(value / 1024 ** unit).toFixed(1)} ${['B', 'KB', 'MB', 'GB'][unit]}`;
}

export function ThunderbirdImport() {
  const open = useImportSheet();
  const signedIn = useAuthStore(state => state.isAuthenticated);
  useEffect(() => { window.addEventListener('desktop:import-thunderbird', importSheet.open); return () => window.removeEventListener('desktop:import-thunderbird', importSheet.open); }, []);
  useEffect(() => { if (!signedIn) importSheet.close(); }, [signedIn]);
  return open && signedIn ? <ThunderbirdImportSheet onClose={importSheet.close} /> : null;
}

export function ThunderbirdImportSheet({ onClose }: { onClose: () => void }) {
  const accounts = useMailStore(state => state.accounts).filter(account => account.id > 0 && account.id < 2 ** 32);
  const activeAccount = useMailStore(state => state.activeAccountId);
  const [catalog, setCatalog] = useState<ImportCatalog | null>(null);
  const [profileID, setProfileID] = useState('');
  const [selected, setSelected] = useState<string[]>([]);
  const [filter, setFilter] = useState('');
  const [accountID, setAccountID] = useState(accounts.find(account => account.id === activeAccount)?.id ?? accounts[0]?.id ?? 0);
  const [status, setStatus] = useState<ImportProgress | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const dialog = useRef<HTMLDivElement>(null);
  const running = status?.state === 'running' || status?.state === 'cancelling';

  useEffect(() => {
    let alive = true;
    const initialFocus = document.activeElement as HTMLElement | null;
    dialog.current?.focus();
    void Promise.all([thunderbird.refreshProfiles(), thunderbird.status()]).then(([found, progress]) => {
      if (!alive) return;
      setCatalog(found); setStatus(progress);
      const previous = found.profiles.find(profile => profile.id === progress.selection?.profile_id);
      setProfileID(previous?.id ?? found.profiles[0]?.id ?? '');
      if (previous) setSelected(progress.selection.folders.filter(id => previous.folders.some(folder => folder.id === id)));
      if (accounts.some(account => account.id === progress.selection?.account_id)) setAccountID(progress.selection.account_id);
    }).catch(() => { if (alive) setError('Could not discover Thunderbird profiles. Check file permissions and try again.'); });
    return () => { alive = false; initialFocus?.focus(); };
  }, []);

  useEffect(() => {
    let alive = true;
    let pending = false;
    const timer = window.setInterval(async () => {
      if (pending) return; pending = true;
      try {
        const [found, progress] = await Promise.all([catalog?.scanning ? thunderbird.profiles() : Promise.resolve(null), thunderbird.status()]);
        if (alive) {
          if (found) setCatalog(found);
          setStatus(progress);
          if (progress.state === 'running' || progress.state === 'cancelling') { setProfileID(progress.selection.profile_id); setSelected(progress.selection.folders); setAccountID(progress.selection.account_id); }
          else if (running) void useMailStore.getState().loadFolders();
        }
      } catch { if (alive) setError('Could not read import progress. Reopen this sheet to reconnect; the import may still be running.'); }
      finally { pending = false; }
    }, 500);
    return () => { alive = false; window.clearInterval(timer); };
  }, [catalog?.scanning, running]);

  const profile = catalog?.profiles.find(item => item.id === profileID);
  const folders = profile?.folders ?? [];
  const selectedFolders = folders.filter(folder => selected.includes(folder.id));
  const countingSelection = selectedFolders.some(folder => folder.messages < 0);
  const totalBytes = selectedFolders.reduce((sum, folder) => sum + folder.bytes, 0);
  const totalMessages = selectedFolders.reduce((sum, folder) => sum + Math.max(0, folder.messages), 0);
  const visibleFolders = folders.filter(folder => `${folder.name} ${folder.account}`.toLowerCase().includes(filter.toLowerCase()));
  const groups = [...new Set(visibleFolders.map(folder => folder.account))];
  const toggle = (ids: string[]) => setSelected(current => ids.every(id => current.includes(id)) ? current.filter(id => !ids.includes(id)) : [...new Set([...current, ...ids])]);
  const begin = async () => {
    setBusy(true); setError('');
    try { setStatus(await thunderbird.start({ profile_id: profileID, folders: selected, account_id: accountID })); }
    catch { setError('Could not start import. Sign in to a REST Mail account, select folders, and try again.'); }
    finally { setBusy(false); }
  };
  const cancel = async () => { try { setStatus(await thunderbird.status(true)); } catch { setError('Could not cancel. Reopen this sheet to check the current import.'); } };
  const progress = status?.total_bytes ? Math.min(100, status.bytes / status.total_bytes * 100) : 0;
  const finished = status && !['idle', 'running', 'cancelling'].includes(status.state);
  const allVisible = visibleFolders.length > 0 && visibleFolders.every(folder => selected.includes(folder.id));
  const heading = !status ? '' : running ? status.state === 'cancelling' ? 'Cancelling…' : 'Importing your mail' : ({ completed: 'Import complete', cancelled: 'Import cancelled', interrupted: 'Previous import interrupted' } as Record<string, string>)[status.state] ?? 'Import finished with errors';

  return <div ref={dialog} tabIndex={-1} className="rm-shell thunderbird-sheet" role="dialog" aria-modal="true" aria-label="Import from Thunderbird" data-testid="thunderbird-sheet" onKeyDown={event => {
    if (event.key === 'Escape') { event.stopPropagation(); onClose(); }
    if (event.key === 'Tab') {
      const focusable = dialog.current?.querySelectorAll<HTMLElement>('button:not(:disabled), select:not(:disabled), input:not(:disabled), summary');
      if (!focusable?.length) return;
      if (event.shiftKey && (document.activeElement === focusable[0] || document.activeElement === dialog.current)) { event.preventDefault(); focusable[focusable.length - 1].focus(); }
      if (!event.shiftKey && document.activeElement === focusable[focusable.length - 1]) { event.preventDefault(); focusable[0].focus(); }
    }
  }}>
    <SettingsNav active="import" backTestId="thunderbird-close" onLeave={onClose} />
    <main className="rm-page rm-import">
      <h1>Import mail</h1><p className="rm-import-lead">Pick the Thunderbird folders to copy.</p>
      {error && <p role="alert" className="rm-error">{error}</p>}
      {catalog?.problem && <p role="alert" className="rm-error">{catalog.problem}</p>}
      {!catalog && !error && <p role="status">Looking for Thunderbird profiles…</p>}
      {catalog && !catalog.profiles.length && <p>No Thunderbird profile on this computer. Open Thunderbird here and download your mail for offline use first.</p>}
      {(running || finished) && status && <section className="rm-import-progress" aria-live="polite" data-testid="thunderbird-progress">
        <div><h2>{heading}</h2><b>{Math.round(progress)}%</b></div>
        <progress aria-label="Import byte progress" max={100} value={progress} />
        <div><span>{status.messages.toLocaleString()}{status.total_messages ? ` of ${status.total_messages.toLocaleString()}` : ''} messages{status.folder ? `, in ${status.folder}` : ''}</span><span>{formatImportBytes(status.bytes)} of {formatImportBytes(status.total_bytes)}</span></div>
        <ul><li><b>{status.imported.toLocaleString()}</b> imported</li><li><b>{status.duplicates.toLocaleString()}</b> already there</li><li><b>{status.failed.toLocaleString()}</b> failed</li>{status.expunged > 0 && <li>{status.expunged.toLocaleString()} deleted skipped</li>}</ul>
        {status.failures.length > 0 && <details><summary>Why {status.failed} failed</summary><ul>{status.failures.map((failure, index) => <li key={index}>{failure.folder}{failure.message ? `, message ${failure.message}` : ''}: {failure.reason}</li>)}</ul></details>}
        <p>To carry on later, import the same folders again. Mail that is already there is skipped.</p>
      </section>}
      {catalog && catalog.profiles.length > 0 && <fieldset disabled={running || busy} hidden={running}>
        <div className="rm-import-tools"><Field label="Thunderbird profile"><select className="rm-select" data-testid="thunderbird-profile" value={profileID} onChange={event => { setProfileID(event.target.value); setSelected([]); }}><option value="" disabled>Pick a profile</option>{catalog.profiles.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></Field>
          <Field label="Find a folder"><input className="rm-input" data-testid="thunderbird-filter" aria-label="Find Thunderbird folders" value={filter} onChange={event => setFilter(event.target.value)} /></Field>
          <button className="rm-chip-button" onClick={() => toggle(visibleFolders.map(folder => folder.id))} disabled={!visibleFolders.length}>{allVisible ? 'Pick none' : filter ? 'Pick matching' : 'Pick all'}</button></div>
        {groups.map(account => {
          const accountFolders = visibleFolders.filter(folder => folder.account === account);
          const whole = accountFolders.every(folder => selected.includes(folder.id));
          return <section key={account} className="rm-import-group"><div><h2>{account}</h2><button className="rm-link" aria-label={whole ? `Pick none of ${account}` : `Pick all of ${account}`} onClick={() => toggle(accountFolders.map(folder => folder.id))}>{whole ? 'Pick none' : 'Pick all'}</button></div>
            {accountFolders.map(folder => <label key={folder.id} data-on={selected.includes(folder.id)} title={folder.problem}><input data-testid={`thunderbird-folder-${folder.id}`} type="checkbox" checked={selected.includes(folder.id)} onChange={() => toggle([folder.id])} /><span><b>{folder.name}</b>{folder.destination.toLowerCase() !== folder.name.toLowerCase() && <small>→ {folder.destination}</small>}</span><em>{folder.problem ? 'could not count' : folder.messages < 0 ? 'counting…' : `${folder.messages.toLocaleString()} ${folder.messages === 1 ? 'message' : 'messages'}`}</em><em>{formatImportBytes(folder.bytes)}</em></label>)}
          </section>;
        })}
      </fieldset>}
    </main>
    <TallBrace flip />
    <aside className="rm-import-total" aria-label="Import">
      <p className="rm-import-count" data-testid="thunderbird-total"><b>{countingSelection ? '…' : totalMessages.toLocaleString()}</b><span>{totalMessages === 1 && !countingSelection ? 'message' : 'messages'}, {formatImportBytes(totalBytes)}</span></p>
      <Field label="Copy into"><select className="rm-select" data-ui-sensitive data-testid="thunderbird-destination" disabled={running || busy} value={accountID} onChange={event => setAccountID(Number(event.target.value))}>{!accounts.length && <option value={0}>Sign in to a REST Mail server</option>}{accounts.map(account => <option key={account.id} value={account.id}>{account.address}</option>)}</select></Field>
      {running ? <button className="rm-button rm-solid" data-testid="thunderbird-cancel" onClick={() => void cancel()} disabled={status?.state === 'cancelling'}>Cancel import</button> : <button className="rm-button rm-solid" data-testid="thunderbird-start" disabled={busy || !selected.length || !accountID} onClick={() => void begin()}>{busy ? 'Starting…' : finished ? 'Import again' : !selected.length ? 'Pick a folder' : `Import ${selected.length} ${selected.length === 1 ? 'folder' : 'folders'}`}</button>}
      {running ? <p className="rm-import-note">You can go back to mail. The import keeps going.</p> : <p className="rm-import-note" role={catalog?.running ? 'alert' : 'note'}><b>{catalog?.running ? 'Thunderbird is running.' : 'Quit Thunderbird first.'}</b>{catalog?.running ? ' Quit it first.' : ''} Your Thunderbird mail is never changed. Only mail stored on this computer can be copied.</p>}
    </aside>
  </div>;
}
