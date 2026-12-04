import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@webmail/api/client', () => ({ listPipelines: vi.fn(), updatePipeline: vi.fn(), testPipeline: vi.fn(), listTLSReports: vi.fn() }));
import * as api from '@webmail/api/client';
import { Delivery, safeLine } from './Delivery';
import { Filters, filterName, stepResult, verdict } from './Filters';

const flows = [{ id: 1, domain_id: 1, direction: 'inbound', active: true, filters: [{ name: 'size_check', enabled: true }, { name: 'spf_check', enabled: true }, { name: 'home_made', enabled: false }] }, { id: 2, domain_id: 1, direction: 'outbound', active: false, filters: [] }];
const report = (id: number, patch: object) => ({ id, domain_id: 1, reporting_org: 'Google', policy_type: 'sts', policy_domain: 'home.example', start_date: '2026-12-02T00:00:00Z', end_date: '', total_successful: 1840, total_failure: 0, received_at: '', ...patch });

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api.listPipelines).mockImplementation(async () => ({ data: structuredClone(flows) }) as never);
  vi.mocked(api.updatePipeline).mockResolvedValue({} as never);
});

describe('mail filters', () => {
  it('names every step in plain words and shows unknown ones as they are', async () => {
    render(<Filters />);
    expect(await screen.findByRole('heading', { name: 'Incoming mail' })).toBeTruthy();
    expect(screen.getByText('Refuses mail that is too big')).toBeTruthy();
    expect(screen.getByText('Is this server allowed to send? (SPF)')).toBeTruthy();
    expect(filterName('home_made')).toEqual(['Home made', 'Server filter “home_made”']);
    expect(screen.getByTestId('flow-2').textContent).toContain('Outgoing mail, off');
  });
  it('saves switched, moved and removed steps only when asked', async () => {
    render(<Filters />);
    const save = await screen.findByTestId('flow-save') as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.click(screen.getByTestId('step-1'));
    fireEvent.click(screen.getByTestId('step-menu-1'));
    fireEvent.click(screen.getByTestId('step-up-1'));
    fireEvent.click(screen.getByTestId('step-menu-2'));
    fireEvent.click(screen.getByTestId('step-remove-2'));
    expect(api.updatePipeline).not.toHaveBeenCalled();
    fireEvent.click(save);
    await waitFor(() => expect(api.updatePipeline).toHaveBeenCalledWith(1, { filters: [{ name: 'spf_check', enabled: false }, { name: 'size_check', enabled: true }] }));
  });
  it('asks before it drops changes', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    render(<Filters />);
    fireEvent.click(await screen.findByTestId('step-0'));
    fireEvent.click(screen.getByTestId('flow-2'));
    expect(confirm).toHaveBeenCalledOnce();
    expect(screen.getByRole('heading', { name: 'Incoming mail' })).toBeTruthy();
    confirm.mockReturnValue(true);
    fireEvent.click(screen.getByTestId('flow-2'));
    expect(screen.getByRole('heading', { name: 'Outgoing mail, off' })).toBeTruthy();
    confirm.mockRestore();
  });
  it('turns a whole flow off and on', async () => {
    render(<Filters />);
    fireEvent.click(await screen.findByTestId('flow-active'));
    await waitFor(() => expect(api.updatePipeline).toHaveBeenCalledWith(1, { active: false }));
  });
  it('tries a message and marks where it stopped', async () => {
    vi.mocked(api.testPipeline).mockResolvedValue({ data: { action: 'quarantine', logs: [{ filter: 'size_check', action: 'continue', message: '1 KB', duration_ms: 2 }, { filter: 'spf_check', action: 'quarantine', message: 'fail', duration_ms: 22 }] } } as never);
    render(<Filters />);
    fireEvent.change(await screen.findByTestId('filter-test-subject'), { target: { value: 'Try this' } });
    fireEvent.click(screen.getByTestId('filter-test-run'));
    expect((await screen.findByTestId('filter-test-result')).textContent).toBe('Held for reviewStopped at step 2, in 24 ms.');
    expect(api.testPipeline).toHaveBeenCalledWith(1, expect.objectContaining({ subject: 'Try this', to: ['you@example.com'], body: { content_type: 'text/plain', content: 'This is a test.' } }));
    expect(screen.getByText('Passed, 2 ms')).toBeTruthy();
    expect(screen.getByText('Held, 22 ms')).toBeTruthy();
  });
  it('refuses broken JSON without calling the server', async () => {
    render(<Filters />);
    fireEvent.click(await screen.findByTestId('filter-test-mode'));
    fireEvent.change(screen.getByTestId('filter-test-json'), { target: { value: '{' } });
    fireEvent.click(screen.getByTestId('filter-test-run'));
    expect(api.testPipeline).not.toHaveBeenCalled();
  });
  it('words every outcome', () => {
    expect(stepResult({ name: 'a', enabled: true }, undefined, true).text).toBe('Not reached');
    expect(stepResult({ name: 'a', enabled: false }, undefined, true).text).toBe('Off');
    expect(stepResult({ name: 'a', enabled: true }, undefined, false).text).toBe('');
    expect(verdict({ action: 'continue', logs: [{ filter: 'a', action: 'continue', message: '', duration_ms: 3 }] })).toEqual({ title: 'Delivered', detail: 'Went through 1 step, in 3 ms.' });
  });
  it('says when the server has none or does not answer', async () => {
    vi.mocked(api.listPipelines).mockResolvedValue({ data: [] } as never);
    const { unmount } = render(<Filters />);
    expect(await screen.findByText('This server has no mail filters.')).toBeTruthy();
    unmount();
    vi.mocked(api.listPipelines).mockRejectedValue(new Error('Not allowed'));
    render(<Filters />);
    expect((await screen.findByRole('alert')).textContent).toContain('Not allowed');
    vi.mocked(api.listPipelines).mockResolvedValue({ data: structuredClone(flows) } as never);
    fireEvent.click(screen.getByTestId('try-again'));
    expect(await screen.findByRole('heading', { name: 'Incoming mail' })).toBeTruthy();
  });
});

describe('delivery security', () => {
  it('sums up the reports and calls out failures', async () => {
    vi.mocked(api.listTLSReports).mockResolvedValue({ data: [report(1, {}), report(2, { reporting_org: 'Yahoo', start_date: '2026-12-01T00:00:00Z', total_successful: 304, total_failure: 6, policy_type: 'tlsa' })], pagination: { total: 2 } } as never);
    render(<Delivery />);
    expect(await screen.findByRole('heading', { level: 1, name: '2,144 of 2,150 connections were safe' })).toBeTruthy();
    expect(screen.getByText('Yahoo could not reach you safely')).toBeTruthy();
    expect(screen.getByText(/6 of 310 tries failed on (1 December|December 1)\. The other 304 worked\./)).toBeTruthy();
    expect(screen.getByText('DNS record (TLSA)')).toBeTruthy();
    expect(screen.getByTestId('delivery-home.example').getAttribute('aria-pressed')).toBe('true');
  });
  it('pages through many reports', async () => {
    vi.mocked(api.listTLSReports).mockResolvedValue({ data: [report(1, {})], pagination: { total: 41 } } as never);
    render(<Delivery />);
    fireEvent.click(await screen.findByTestId('delivery-older'));
    await waitFor(() => expect(api.listTLSReports).toHaveBeenLastCalledWith({ limit: 20, offset: 20 }));
  });
  it('explains an empty list and reports errors', async () => {
    vi.mocked(api.listTLSReports).mockResolvedValueOnce({ data: [] } as never);
    const { unmount } = render(<Delivery />);
    expect(await screen.findByRole('heading', { name: 'No reports yet' })).toBeTruthy();
    unmount();
    vi.mocked(api.listTLSReports).mockRejectedValueOnce(new Error('Only for admins'));
    render(<Delivery />);
    expect((await screen.findByRole('alert')).textContent).toContain('Only for admins');
    fireEvent.click(screen.getByTestId('try-again'));
    await waitFor(() => expect(api.listTLSReports).toHaveBeenCalledTimes(3));
    expect(safeLine([])).toBe('No connections were reported');
    expect(safeLine([{ total_successful: 5, total_failure: 0 }])).toBe('All 5 connections were safe');
  });
});
