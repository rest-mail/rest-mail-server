import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import * as api from '@webmail/api/client';
import type { QuietHoursSetting, QuotaData } from '@webmail/api/client';
import { WebPushToggle } from '@webmail/components/settings/WebPushToggle';
import { timeZoneRefusal } from '@webmail/lib/accountTimeZone';
import { displayAddress } from '@webmail/lib/addressDisplay';
import { isVCardFile } from '@webmail/lib/contactsVCard';
import { mailPlatform } from '@webmail/platform';
import { useAuthStore } from '@webmail/stores/authStore';
import { useMailStore } from '@webmail/stores/mailStore';
import { useSettingsStore } from '@webmail/stores/settingsStore';
import { useUIStore } from '@webmail/stores/uiStore';
import { LocalStorageSettings } from '../localMail';
import { SettingRow, Switch, reason } from './controls';
import { initialsOf } from './mailbox';

const localZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
export function timeZones(...extra: (string | null | undefined)[]): string[] {
  const known = (Intl as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf?.('timeZone') ?? [];
  return [...new Set([...extra.filter((zone): zone is string => !!zone), ...known, 'UTC'])].sort();
}

/** 1.4 GB, 11.4 MB: what a person reads, in the steps the quota uses. */
export function storage(bytes: number): string {
  const megabytes = bytes / (1024 * 1024);
  return megabytes >= 1024 ? `${(megabytes / 1024).toFixed(1)} GB` : `${megabytes.toFixed(1)} MB`;
}

function Quota({ account }: { account: number }) {
  const [quota, setQuota] = useState<QuotaData | null>(null);
  useEffect(() => {
    let active = true;
    setQuota(null);
    api.getAccountQuota(account).then(response => { if (active) setQuota(response.data); }).catch(() => {});
    return () => { active = false; };
  }, [account]);
  if (!quota) return <div />;
  const limited = quota.quota_bytes > 0;
  const tone = quota.percent_used >= 95 ? 'full' : quota.percent_used >= 80 ? 'high' : 'fine';
  return <div className="rm-quota" data-tone={tone} data-testid="account-quota">
    <p><b>{storage(quota.quota_used_bytes)} used</b>{limited && <span>of {storage(quota.quota_bytes)}</span>}</p>
    {limited && <div className="rm-meter" role="meter" aria-label="Storage used" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(quota.percent_used)}><i style={{ width: `${Math.min(100, quota.percent_used)}%` }} /></div>}
    {tone !== 'fine' && <small>{tone === 'full' ? 'Almost full. Delete mail or ask your administrator for more.' : 'Filling up. Delete mail you do not need.'}</small>}
  </div>;
}

function NewMail() {
  const { desktopNotifications, newMailSound, update } = useSettingsStore();
  const alert = async (on: boolean) => {
    if (on && typeof Notification !== 'undefined' && !mailPlatform().nativeNotifications && Notification.permission !== 'granted' && await Notification.requestPermission() !== 'granted') return;
    update({ desktopNotifications: on });
  };
  return <SettingRow title="New mail" note={<>Tell me when mail arrives<WebPushToggle /></>}>
    <span className="rm-pair">Alert<Switch label="Alert" testId="account-alert" checked={desktopNotifications} onChange={on => void alert(on)} /></span>
    <span className="rm-pair">Sound<Switch label="Sound" testId="account-sound" checked={newMailSound} onChange={on => update({ newMailSound: on })} /></span>
  </SettingRow>;
}

function QuietHours({ account }: { account: number }) {
  const [setting, setSetting] = useState<QuietHoursSetting | null>(null);
  const [error, setError] = useState('');
  const saved = useRef('');
  useEffect(() => {
    let active = true;
    api.getQuietHours(account).then(response => { if (active) { setSetting(response.data); saved.current = JSON.stringify(response.data); } }).catch(() => { if (active) setError('Could not load quiet hours.'); });
    return () => { active = false; };
  }, [account]);
  const save = async (next: QuietHoursSetting) => {
    const wanted = next.enabled && !next.time_zone ? { ...next, time_zone: localZone() } : next;
    setSetting(wanted);
    setError('');
    if (JSON.stringify(wanted) === saved.current) return;
    try {
      const { data } = await api.setQuietHours(account, wanted);
      setSetting(data);
      saved.current = JSON.stringify(data);
    } catch { setError('Could not save quiet hours. Check both times.'); }
  };
  const time = (key: 'start' | 'end', label: string) => <input type="time" aria-label={label} data-testid={`quiet-${key}`} disabled={!setting} value={setting?.[key] ?? ''} onChange={event => setting && setSetting({ ...setting, [key]: event.target.value })} onBlur={() => setting && void save(setting)} />;
  return <SettingRow title="Quiet hours" error={error} note={<>No alerts in this time{setting?.time_zone && <small className="rm-zone">Times in <select aria-label="Quiet hours time zone" data-testid="quiet-zone" value={setting.time_zone} onChange={event => void save({ ...setting, time_zone: event.target.value })}>{timeZones(setting.time_zone).map(zone => <option key={zone}>{zone}</option>)}</select></small>}</>}>
    <span className="rm-pair">{time('start', 'Quiet from')}to{time('end', 'Quiet until')}</span>
    <Switch label="Quiet hours" testId="quiet-enabled" checked={setting?.enabled ?? false} disabled={!setting} onChange={enabled => setting && void save({ ...setting, enabled })} />
  </SettingRow>;
}

function TimeZone({ account }: { account: number }) {
  const [zone, setZone] = useState<string | null>();
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    api.getAccountTimeZone(account).then(response => { if (active) setZone(response.data.time_zone); }).catch(() => { if (active) setError('Could not load the time zone.'); });
    return () => { active = false; };
  }, [account]);
  const save = async (next: string | null) => {
    setError('');
    try { setZone((await api.setAccountTimeZone(account, next)).data.time_zone); }
    catch (refusal) { setError(timeZoneRefusal(refusal)); }
  };
  return <SettingRow title="Time zone" note="Used when another mail app searches by date" error={error}>
    <select className="rm-select" aria-label="Time zone" data-testid="account-zone" disabled={zone === undefined} value={zone ?? ''} onChange={event => void save(event.target.value || null)}><option value="">None (UTC)</option>{timeZones(zone).map(name => <option key={name}>{name}</option>)}</select>
  </SettingRow>;
}

function ReplyTimes({ account }: { account: number }) {
  const [enabled, setEnabled] = useState<boolean>();
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    api.getContactReplyTimeSetting(account).then(response => { if (active) setEnabled(response.data.enabled); }).catch(() => { if (active) setError('Could not load this setting.'); });
    return () => { active = false; };
  }, [account]);
  const save = async (on: boolean) => {
    setError('');
    try { setEnabled((await api.setContactReplyTimeSetting(account, on)).data.enabled); }
    catch { setError('Could not save this setting.'); }
  };
  return <SettingRow title="Reply times" note="Show how fast somebody usually replies" error={error}><Switch label="Reply times" testId="account-reply-times" checked={enabled ?? false} disabled={enabled === undefined} onChange={on => void save(on)} /></SettingRow>;
}

function Contacts({ account }: { account: number }) {
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState('');
  const load = async (file: File | undefined) => {
    if (!file) return;
    setError(''); setResult('');
    if (!isVCardFile(file)) { setError('Choose a vCard file (.vcf).'); return; }
    setBusy(true);
    try {
      const { data } = await api.importContactsVCard(account, file);
      setResult(`Added ${data.imported}. Skipped ${data.skipped} you already have or without an address.`);
    } catch (problem) { setError(`Could not import contacts. ${reason(problem, '')}`.trim()); }
    finally { setBusy(false); if (input.current) input.current.value = ''; }
  };
  return <SettingRow title="Contacts" error={error} note={<span role={result ? 'status' : undefined}>{result || 'Add people from a vCard file. To export yours, use the web app.'}</span>}>
    <button className="rm-chip-button" data-testid="contacts-import" disabled={busy} onClick={() => input.current?.click()}>{busy ? 'Importing…' : 'Import'}</button>
    <input ref={input} hidden type="file" accept=".vcf,.vcard,text/vcard,text/x-vcard" aria-label="vCard file to import" onChange={event => void load(event.target.files?.[0])} />
  </SettingRow>;
}

function Leave({ account, primary }: { account: number; primary: boolean }) {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const remove = async () => {
    setBusy(true);
    try {
      await useMailStore.getState().removeAccount(account);
      useUIStore.getState().setSelectedAccountId(null);
    } catch (error) { toast.error(reason(error, 'Could not remove this account')); }
    finally { setBusy(false); setAsking(false); }
  };
  if (primary) return <SettingRow title="Sign out" note="Your mail stays on the server."><button className="rm-chip-button rm-chip-danger" data-testid="account-signout" onClick={() => void useAuthStore.getState().logout()}>Sign out</button></SettingRow>;
  return <SettingRow title="Remove account" note={asking ? 'Remove it from this app? The mailbox itself is kept.' : 'Takes it out of this app. The mailbox itself is kept.'}>
    {asking && <button className="rm-chip-button" data-testid="account-remove-cancel" disabled={busy} onClick={() => setAsking(false)}>Keep</button>}
    <button className="rm-chip-button rm-chip-danger" data-testid="account-remove" disabled={busy} onClick={() => asking ? void remove() : setAsking(true)}>{busy ? 'Removing…' : asking ? 'Remove now' : 'Remove'}</button>
  </SettingRow>;
}

export function Account() {
  const { accounts, activeAccountId, setActiveAccount } = useMailStore();
  const { selectedAccountId, setSelectedAccountId } = useUIStore();
  const user = useAuthStore(state => state.user);
  const { autoSaveDrafts, update } = useSettingsStore();
  const account = accounts.find(item => item.id === selectedAccountId) ?? accounts.find(item => item.id === activeAccountId) ?? accounts[0];
  if (!account) return <main className="rm-page rm-settings-main"><h1>Account</h1><p className="rm-muted">No account is open.</p></main>;
  const server = mailPlatform().serverHost?.();
  const address = displayAddress(account.address);
  const primary = account.address === user?.email;
  return <main className="rm-page rm-settings-main" data-testid="settings-account-page">
    <h1>Account</h1>
    {accounts.length > 1 && <div className="rm-chips rm-accounts" role="group" aria-label="Accounts">{accounts.map(item => <button key={item.id} data-testid={`settings-account-${item.id}`} aria-pressed={item.id === account.id} onClick={() => { setSelectedAccountId(item.id); setActiveAccount(item.id); }}>{displayAddress(item.address)}</button>)}</div>}
    <section className="rm-account-card" aria-label="Account details">
      <span className="rm-account-tile" aria-hidden="true">{initialsOf(account.display_name || address).slice(0, 1)}</span>
      <div><h2>{address}</h2><p>{account.display_name && server ? `${account.display_name} on ${server}` : server ? `On ${server}` : account.display_name}</p></div>
      <Quota account={account.id} />
    </section>
    <div className="rm-sets">
      <NewMail />
      <QuietHours key={`quiet-${account.id}`} account={account.id} />
      <TimeZone key={`zone-${account.id}`} account={account.id} />
      <ReplyTimes key={`reply-${account.id}`} account={account.id} />
      <SettingRow title="Drafts" note="Save what I write as I type"><Switch label="Save drafts" testId="account-drafts" checked={autoSaveDrafts} onChange={on => update({ autoSaveDrafts: on })} /></SettingRow>
      <Contacts key={`contacts-${account.id}`} account={account.id} />
      <LocalStorageSettings />
      <Leave key={`leave-${account.id}`} account={account.id} primary={primary} />
    </div>
  </main>;
}
