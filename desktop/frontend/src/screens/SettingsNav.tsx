import { useEffect, useRef } from 'react';
import { mailPlatform } from '@webmail/platform';
import { useMailStore } from '@webmail/stores/mailStore';
import { useUIStore, type View } from '@webmail/stores/uiStore';
import { AboutRelease } from '../About';
import { appearanceSettings } from '../appearance/engine';

export type SettingsPlace = 'account' | 'away' | 'security' | 'appearance' | 'add' | 'import' | 'filters' | 'delivery';

const views: Partial<Record<SettingsPlace, View>> = { account: 'accountSettings', away: 'vacation', security: 'security', add: 'addAccount', filters: 'pipelineConfig', delivery: 'tlsReports' };

/** Goes to one settings page and leaves whichever one is open now. */
export function openSettings(place: SettingsPlace) {
  if (place === 'import') { appearanceSettings.close(); mailPlatform().importThunderbird?.(); return; }
  if (place === 'appearance') { appearanceSettings.open(); return; }
  appearanceSettings.close();
  const { accounts, activeAccountId } = useMailStore.getState();
  const { selectedAccountId, setSelectedAccountId, setView } = useUIStore.getState();
  if (place === 'account' && !accounts.some(account => account.id === selectedAccountId)) setSelectedAccountId((accounts.find(account => account.id === activeAccountId) ?? accounts[0])?.id ?? null);
  setView(views[place]!);
}

export function SettingsNav({ active, onLeave, backTestId = 'settings-back', focusBack = false }: { active: SettingsPlace; onLeave?: () => void; backTestId?: string; focusBack?: boolean }) {
  const back = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (focusBack) back.current?.focus(); }, [focusBack]);
  const item = (place: SettingsPlace, label: string) => <button className="rm-nav" data-testid={`settings-${place}`} aria-current={active === place ? 'page' : undefined} onClick={() => { if (active !== place) { onLeave?.(); openSettings(place); } }}><span>{label}</span></button>;
  return <nav className="rm-side rm-settings-nav" aria-label="Settings" data-testid="settings-nav">
    <div className="rm-side-top" aria-hidden="true" />
    <p className="rm-settings-title">Settings</p>
    {item('account', 'Account')}{item('away', 'Away reply')}{item('security', 'Security')}{item('appearance', 'Appearance')}
    <span className="rm-nav-gap" />
    {item('add', 'Add an account')}{mailPlatform().importThunderbird && item('import', 'Import mail')}
    <span className="rm-nav-gap" />
    {item('filters', 'Mail filters')}{item('delivery', 'Delivery security')}
    <span className="rm-fill" />
    <AboutRelease />
    <button className="rm-nav rm-nav-back" ref={back} data-testid={backTestId} onClick={() => { onLeave?.(); if (!onLeave) useUIStore.getState().setView('mail'); }}>Back to mail</button>
  </nav>;
}
