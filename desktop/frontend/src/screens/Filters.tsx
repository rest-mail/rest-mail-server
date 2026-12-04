import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { toast } from 'sonner';
import { MoreHorizontal } from 'lucide-react';
import * as api from '@webmail/api/client';
import type { FilterConfig, PipelineData, PipelineTestResult } from '@webmail/api/client';
import { DeepNav } from './DeepNav';
import { Menu } from './Menu';
import { Failed, Switch, reason } from './controls';

const known: Record<string, [name: string, about: string]> = {
  size_check: ['Size', 'Refuses mail that is too big'],
  spf_check: ['Sending server', 'Is this server allowed to send? (SPF)'],
  dkim_verify: ['Signature', 'Was the mail changed on its way? (DKIM)'],
  dkim_sign: ['Sign', 'Adds your signature to mail you send (DKIM)'],
  dmarc_check: ['Real sender', 'Does the From address check out? (DMARC)'],
  arc_verify: ['Forwarded mail', 'Can the forwarding servers be trusted? (ARC)'],
  arc_seal: ['Forwarding seal', 'Vouches for mail you pass on (ARC)'],
  arc_sealer: ['Forwarding seal', 'Vouches for mail you pass on (ARC)'],
  header_validate: ['Headers', 'Are date, sender and ID complete?'],
  header_cleanup: ['Clean headers', 'Removes private details from mail you send'],
  rate_limit: ['Too many at once', 'Slows down senders who flood you'],
  sender_verify: ['Own address', 'You may send only from your own addresses'],
  recipient_check: ['Address exists', 'Refuses mail for people who are not here'],
  greylist: ['Second try', 'Makes unknown senders knock twice'],
  clamav: ['Virus scan', 'Looks for harmful files (ClamAV)'],
  rspamd: ['Spam score', 'Asks Rspamd how much it looks like spam'],
  domain_allowlist: ['Allowed domains', 'Lets through the domains on your list'],
  contact_whitelist: ['Your contacts', 'Trusts people in your address book'],
  duplicate: ['Copies', 'Drops the same mail when it comes twice'],
  extract_attachments: ['Attachments', 'Stores files beside the message'],
  vacation: ['Away reply', 'Answers while somebody is away'],
  webhook: ['Webhook', 'Tells another program about the mail'],
  javascript: ['Script', 'Runs your own JavaScript'],
  sieve: ['Your own rules', 'Sorts mail with your Sieve script'],
  mail_rules: ['Your own rules', 'Sorts mail with the rules you made'],
  dmarc_reports_received: ['Sender reports', 'Files reports other servers send you (DMARC)'],
};
export function filterName(name: string): [string, string] {
  return known[name] ?? [name.replace(/_/g, ' ').replace(/^./, letter => letter.toUpperCase()), `Server filter “${name}”`];
}
export const flowName = (flow: Pick<PipelineData, 'direction' | 'active'>) => `${flow.direction === 'inbound' ? 'Incoming mail' : flow.direction === 'outbound' ? 'Outgoing mail' : flow.direction}${flow.active ? '' : ', off'}`;

type Tone = 'ok' | 'bad' | 'plain' | 'none';
export function stepResult(filter: FilterConfig, log: PipelineTestResult['logs'][number] | undefined, tested: boolean): { text: string; tone: Tone } {
  if (!filter.enabled) return { text: 'Off', tone: 'none' };
  if (!tested) return { text: '', tone: 'none' };
  if (!log) return { text: 'Not reached', tone: 'none' };
  const word: Record<string, [string, Tone]> = { continue: ['Passed', 'ok'], quarantine: ['Held', 'bad'], reject: ['Refused', 'bad'], drop: ['Dropped', 'bad'], discard: ['Dropped', 'bad'], defer: ['Asked to wait', 'bad'] };
  const none = log.action === 'continue' && /^no |none|not /i.test(log.message);
  const [text, tone] = none ? [log.message.replace(/^./, letter => letter.toUpperCase()), 'plain' as Tone] : word[log.action] ?? [log.action, 'plain' as Tone];
  return { text: `${text}, ${log.duration_ms} ms`, tone };
}
export function verdict(result: PipelineTestResult): { title: string; detail: string } {
  const title = ({ continue: 'Delivered', accept: 'Delivered', quarantine: 'Held for review', reject: 'Refused', drop: 'Dropped', discard: 'Dropped', defer: 'Asked to wait' } as Record<string, string>)[result.action] ?? result.action;
  const stopped = result.logs.findIndex(log => log.action !== 'continue');
  const time = result.logs.reduce((total, log) => total + log.duration_ms, 0);
  return { title, detail: stopped >= 0 ? `Stopped at step ${stopped + 1}, in ${time} ms.` : `Went through ${result.logs.length} ${result.logs.length === 1 ? 'step' : 'steps'}, in ${time} ms.` };
}

const sample = { from: 'sender@example.com', to: 'you@example.com', subject: 'Test for mail filters', text: 'This is a test.' };
const asEmail = (form: typeof sample) => ({ from: form.from, to: form.to.split(/[,\s]+/).filter(Boolean), subject: form.subject, body: { content_type: 'text/plain', content: form.text }, headers: { 'Message-ID': '<test-001@example.com>', Date: new Date().toUTCString() } });

function TryMessage({ flow, onResult, result }: { flow: number; result: PipelineTestResult | null; onResult: (result: PipelineTestResult | null) => void }) {
  const [form, setForm] = useState(sample);
  const [json, setJson] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const run = async (event: FormEvent) => {
    event.preventDefault();
    let email: Record<string, unknown>;
    try { email = json === null ? asEmail(form) : JSON.parse(json); } catch { toast.error('That is not valid JSON'); return; }
    setBusy(true);
    onResult(null);
    try { onResult((await api.testPipeline(flow, email)).data); } catch (error) { toast.error(reason(error, 'The test did not run')); } finally { setBusy(false); }
  };
  const field = (key: keyof typeof sample, label: string) => <label>{label}{key === 'text' ? <textarea rows={3} data-testid={`filter-test-${key}`} value={form[key]} onChange={event => setForm({ ...form, [key]: event.target.value })} /> : <input data-testid={`filter-test-${key}`} value={form[key]} onChange={event => setForm({ ...form, [key]: event.target.value })} />}</label>;
  const outcome = result && verdict(result);
  return <aside className="rm-try" aria-label="Test a message">
    <h2>Try a message</h2><p>Nothing gets delivered.</p>
    <form onSubmit={event => void run(event)}>
      {json === null ? <>{field('from', 'From')}{field('to', 'To')}{field('subject', 'Subject')}{field('text', 'Message')}</> : <label>Message as JSON<textarea rows={15} spellCheck={false} data-testid="filter-test-json" value={json} onChange={event => setJson(event.target.value)} /></label>}
      <div className="rm-deep-buttons"><button className="rm-deep-accent rm-fill" data-testid="filter-test-run" disabled={busy}>{busy ? 'Running…' : 'Run the test'}</button><button type="button" className="rm-deep-button" data-testid="filter-test-mode" onClick={() => setJson(json === null ? JSON.stringify(asEmail(form), null, 2) : null)}>{json === null ? 'Edit as JSON' : 'Simple form'}</button></div>
    </form>
    {outcome && <div className="rm-verdict" role="status" data-testid="filter-test-result"><b>{outcome.title}</b><span>{outcome.detail}</span></div>}
  </aside>;
}

export function Filters() {
  const [flows, setFlows] = useState<PipelineData[] | null>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const [steps, setSteps] = useState<FilterConfig[]>([]);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<PipelineTestResult | null>(null);
  const load = useCallback(async (keep: number | null) => {
    try {
      const data = (await api.listPipelines()).data ?? [];
      const open = data.find(flow => flow.id === keep) ?? data[0];
      setFlows(data); setSelected(open?.id ?? null); setSteps(open?.filters ?? []); setDirty(false); setError('');
    } catch (problem) { setFlows([]); setError(reason(problem, 'Could not load the mail filters.')); }
  }, []);
  useEffect(() => { void load(null); }, [load]);
  const flow = flows?.find(item => item.id === selected);
  const pick = (item: PipelineData) => {
    if (dirty && !window.confirm('Leave without saving your changes?')) return;
    setSelected(item.id); setSteps(item.filters ?? []); setDirty(false); setResult(null);
  };
  const change = (next: FilterConfig[]) => { setSteps(next); setDirty(true); };
  const move = (index: number, by: -1 | 1) => { const next = [...steps]; [next[index], next[index + by]] = [next[index + by], next[index]]; change(next); };
  const store = async (patch: { filters?: FilterConfig[]; active?: boolean }, done: string) => {
    if (!flow) return;
    setBusy(true);
    try { await api.updatePipeline(flow.id, patch); toast.success(done); await load(flow.id); } catch (problem) { toast.error(reason(problem, 'Could not save')); } finally { setBusy(false); }
  };
  return <div className="rm-deep" data-testid="filters-page">
    <DeepNav title="Mail filters" label="Mail flows" other="delivery">{(flows ?? []).map(item => <button key={item.id} className="rm-deep-place" data-testid={`flow-${item.id}`} aria-pressed={item.id === selected} onClick={() => pick(item)}><b>{flowName(item)}</b><span>Domain {item.domain_id}</span></button>)}</DeepNav>
    <main className="rm-page rm-deep-main">
      {flow ? <>
        <header><div><h1>{flowName(flow)}</h1><p>Every message goes down this list, top to bottom.</p></div>
          <button className="rm-deep-button" data-testid="flow-active" disabled={busy || dirty} onClick={() => void store({ active: !flow.active }, flow.active ? 'Filters are off' : 'Filters are on')}>{flow.active ? 'Turn all off' : 'Turn on'}</button>
          <button className="rm-deep-accent" data-testid="flow-save" disabled={busy || !dirty} onClick={() => void store({ filters: steps }, 'Saved')}>{busy ? 'Saving…' : 'Save'}</button></header>
        {steps.length === 0 ? <p>No filters here yet.</p> : <ol className="rm-steps" data-off={!flow.active}>{steps.map((step, index) => {
          const [name, about] = filterName(step.name);
          const outcome = stepResult(step, result?.logs.find(log => log.filter === step.name), !!result);
          return <li key={`${step.name}-${index}`} data-tone={outcome.tone} data-on={step.enabled}>
            <i aria-hidden="true" /><div><b>{name}</b><span>{about}</span></div><em title={result?.logs.find(log => log.filter === step.name)?.message}>{outcome.text}</em>
            <Menu label={`${name} options`} testId={`step-menu-${index}`} trigger={<MoreHorizontal size={17} aria-hidden="true" />}>
              <button data-testid={`step-up-${index}`} disabled={index === 0} onClick={() => move(index, -1)}>Move up</button>
              <button data-testid={`step-down-${index}`} disabled={index === steps.length - 1} onClick={() => move(index, 1)}>Move down</button>
              <button className="rm-danger" data-testid={`step-remove-${index}`} onClick={() => change(steps.filter((_, at) => at !== index))}>Remove</button>
            </Menu>
            <Switch label={name} testId={`step-${index}`} checked={step.enabled} onChange={enabled => change(steps.map((item, at) => at === index ? { ...item, enabled } : item))} />
          </li>;
        })}</ol>}
      </> : error ? <><h1>Mail filters</h1><Failed retry={() => void load(null)}>{error}</Failed></> : <p role="status">{flows ? 'This server has no mail filters.' : 'Loading…'}</p>}
    </main>
    {flow && <TryMessage flow={flow.id} result={result} onResult={setResult} />}
  </div>;
}
