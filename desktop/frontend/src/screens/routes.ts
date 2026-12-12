import { useMailStore } from '@webmail/stores/mailStore';
import { useUIStore, type View } from '@webmail/stores/uiStore';
import { appearanceSettings } from '../appearance/engine';
import { importSheet } from '../importSheet';
import { searchState } from './search';
import { openDue, openFolder, openWaiting } from './Side';
import { openSettings, type SettingsPlace } from './SettingsNav';

const settings: Record<string, SettingsPlace> = {
  '/settings': 'appearance', '/settings/account': 'account', '/settings/away': 'away', '/settings/security': 'security', '/settings/appearance': 'appearance',
  '/add-account': 'add', '/import': 'import', '/filters': 'filters', '/delivery': 'delivery',
};
const lists: Record<string, View> = { '/scheduled': 'scheduled', '/held': 'quarantine' };
const names: Partial<Record<View, string>> = {
  scheduled: '/scheduled', quarantine: '/held', accountSettings: '/settings/account', accountDetails: '/settings/account', settings: '/settings/account',
  vacation: '/settings/away', security: '/settings/security', addAccount: '/add-account', pipelineConfig: '/filters', pipelineTester: '/filters', tlsReports: '/delivery',
};

/** Where the mail window is now, as one of the routes `goTo` accepts. */
export function currentRoute(): string {
  if (appearanceSettings.get()) return '/settings/appearance';
  if (importSheet.get()) return '/import';
  const { view } = useUIStore.getState();
  if (view === 'mail' && searchState.get().open) return '/search';
  return names[view] ?? `/${view}`;
}

/** Opens one screen of the mail window. Says no to anything it does not know. */
export async function goTo(route: string): Promise<void> {
  const place = settings[route];
  if (place !== 'import') importSheet.close();
  if (place) { openSettings(place); return; }
  appearanceSettings.close();
  const ui = useUIStore.getState();
  if (route === '/compose') ui.startCompose();
  else if (lists[route]) { searchState.close(); ui.setView(lists[route]); }
  else if (route === '/mail' || route === '/') { searchState.close(); ui.setView('mail'); }
  else if (route === '/waiting') await openWaiting();
  else if (route === '/due') await openDue();
  else if (route === '/search' || route.startsWith('/search/')) { ui.setView('mail'); searchState.open(decodeURIComponent(route.slice(8))); }
  else if (route.startsWith('/folder/')) await openFolder(decodeURIComponent(route.slice(8)));
  else if (route.startsWith('/message/')) { ui.setView('mail'); await useMailStore.getState().selectMessage(Number(route.slice(9))); }
  else throw new Error('Unknown route');
}
