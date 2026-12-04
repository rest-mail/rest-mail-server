import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@webmail/api/client', () => ({ getVacation: vi.fn(), setVacation: vi.fn(), listScheduledMessages: vi.fn(), listQuarantine: vi.fn(), getTwoFactorStatus: vi.fn(), listAppPasswords: vi.fn() }));
import * as api from '@webmail/api/client';
import { useMailStore } from '@webmail/stores/mailStore';
import { Away } from './Away';
import { Held } from './Held';
import { Scheduled } from './Scheduled';
import { Security } from './Security';
import { reason } from './controls';

const offline = new Error('Could not reach your mail server. Check your connection and try again.');
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  useMailStore.setState({ accounts: [{ id: 1, address: 'sam@oakyard.example', display_name: 'Sam', is_primary: true } as never], activeAccountId: 1 });
});

describe('pages that could not load', () => {
  it('keeps the away reply form away, so an empty one is never saved over the real one', async () => {
    vi.mocked(api.getVacation).mockRejectedValueOnce(offline).mockResolvedValueOnce({ data: { enabled: true, subject: 'On holiday', body: 'Back soon' } } as never);
    render(<Away />);
    expect((await screen.findByRole('alert')).textContent).toContain(offline.message);
    expect(screen.queryByTestId('away-save')).toBeNull();
    fireEvent.click(screen.getByTestId('try-again'));
    expect((await screen.findByDisplayValue('On holiday'))).toBeTruthy();
    expect((screen.getByTestId('away-save') as HTMLButtonElement).disabled).toBe(false);
  });
  it('tries scheduled and held mail again', async () => {
    vi.mocked(api.listScheduledMessages).mockRejectedValueOnce(offline).mockResolvedValueOnce({ data: [] } as never);
    const scheduled = render(<Scheduled />);
    fireEvent.click(await screen.findByTestId('try-again'));
    expect(await screen.findByText(/Nothing is waiting to go out/)).toBeTruthy();
    scheduled.unmount();
    vi.mocked(api.listQuarantine).mockRejectedValueOnce(offline).mockResolvedValueOnce({ data: [] } as never);
    render(<Held />);
    fireEvent.click(await screen.findByTestId('try-again'));
    expect(await screen.findByText('Nothing to review')).toBeTruthy();
  });
  it('does not say there are no app passwords when it could not look', async () => {
    vi.mocked(api.getTwoFactorStatus).mockRejectedValue(offline);
    vi.mocked(api.listAppPasswords).mockRejectedValueOnce(offline).mockResolvedValueOnce({ data: [] } as never);
    render(<Security />);
    expect(await screen.findByText('Could not load your app passwords.')).toBeTruthy();
    expect(screen.queryByText('No app has its own password yet.')).toBeNull();
    fireEvent.click(screen.getAllByTestId('try-again')[1]);
    expect(await screen.findByText('No app has its own password yet.')).toBeTruthy();
  });
  it('replaces bare status words and keeps real explanations', () => {
    expect(reason(new Error('Bad Gateway'), 'Could not load.')).toBe('Could not load.');
    expect(reason(new Error('API error 502: Bad Gateway'), 'Could not load.')).toBe('Could not load.');
    expect(reason(new Error(''), 'Could not load.')).toBe('Could not load.');
    expect(reason(new Error('Only for admins'), 'Could not load.')).toBe('Only for admins');
  });
});
