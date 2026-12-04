import { beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('@wailsio/runtime', () => ({ Call: { ByName: vi.fn() }, Events: { On: vi.fn(), Emit: vi.fn() } }));
import { configureMailPlatform, mailPlatform } from '@webmail/platform';
import { useMailStore } from '@webmail/stores/mailStore';
import { useUIStore } from '@webmail/stores/uiStore';
import { appearanceSettings } from '../appearance/engine';
import { importSheet } from '../importSheet';
import { currentRoute, goTo } from './routes';

const places = ['/settings/account', '/settings/away', '/settings/security', '/settings/appearance', '/add-account', '/import', '/filters', '/delivery', '/scheduled', '/held', '/mail', '/search'];

describe('screen routes', () => {
  beforeEach(() => {
    configureMailPlatform({ ...mailPlatform(), importThunderbird: importSheet.open });
    appearanceSettings.close(); importSheet.close();
    useMailStore.setState({ accounts: [{ id: 1, address: 'sam@oakyard.example', display_name: 'Sam', is_primary: true }], activeAccountId: 1, selectFolder: vi.fn(async () => {}), showWaiting: vi.fn(async () => {}), selectMessage: vi.fn(async () => {}), searchMessages: vi.fn(async () => {}), clearSearch: vi.fn() } as never);
    useUIStore.setState({ view: 'mail', selectedAccountId: null });
  });
  it('opens every screen and reports it back, in any order', async () => {
    for (const from of places) for (const to of places) {
      await goTo(from);
      await goTo(to);
      expect(currentRoute(), `${from} then ${to}`).toBe(to);
    }
  });
  it('opens folders, messages, waiting, due mail and a search', async () => {
    const mail = useMailStore.getState();
    await goTo('/folder/Receipts%202026');
    expect(mail.selectFolder).toHaveBeenLastCalledWith('Receipts 2026');
    await goTo('/message/12');
    expect(mail.selectMessage).toHaveBeenLastCalledWith(12);
    await goTo('/waiting');
    expect(mail.showWaiting).toHaveBeenCalledOnce();
    await goTo('/due');
    expect(mail.selectFolder).toHaveBeenLastCalledWith('INBOX');
    vi.useFakeTimers();
    await goTo('/search/boat%20quote');
    vi.runAllTimers();
    vi.useRealTimers();
    expect(mail.searchMessages).toHaveBeenCalledWith('boat quote', '');
  });
  it('picks the account whose settings it shows', async () => {
    await goTo('/settings/account');
    expect(useUIStore.getState().selectedAccountId).toBe(1);
  });
  it('refuses an unknown route', async () => {
    await expect(goTo('/nowhere')).rejects.toThrow('Unknown route');
  });
});
