import { useEffect, useState } from 'react';
import * as api from '@webmail/api/client';
import type { TLSReport } from '@webmail/api/client';
import { DeepNav } from './DeepNav';
import { Failed, reason } from './controls';

const page = 20;
const number = (value: number) => value.toLocaleString();
const day = (value: string) => new Date(value).toLocaleDateString([], { day: 'numeric', month: 'long', timeZone: 'UTC' });
export const policyName = (type: string) => ({ sts: 'Policy (MTA-STS)', tlsa: 'DNS record (TLSA)', 'no-policy-found': 'No policy' } as Record<string, string>)[type] ?? type;

export function safeLine(reports: Pick<TLSReport, 'total_successful' | 'total_failure'>[]): string {
  const good = reports.reduce((sum, report) => sum + report.total_successful, 0), bad = reports.reduce((sum, report) => sum + report.total_failure, 0);
  if (!good && !bad) return 'No connections were reported';
  return bad ? `${number(good)} of ${number(good + bad)} connections were safe` : `All ${number(good)} connections were safe`;
}

export function Delivery() {
  const [reports, setReports] = useState<TLSReport[] | null>(null);
  const [total, setTotal] = useState(0);
  const [offset, setOffset] = useState(0);
  const [domain, setDomain] = useState('');
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    api.listTLSReports({ limit: page, offset }).then(response => { if (active) { setReports(response.data ?? []); setTotal(response.pagination?.total ?? response.data?.length ?? 0); setError(''); } })
      .catch(problem => { if (active) { setReports([]); setError(reason(problem, 'Could not load the reports.')); } });
    return () => { active = false; };
  }, [offset, attempt]);
  const domains = [...new Set((reports ?? []).map(report => report.policy_domain))];
  const shown = (reports ?? []).filter(report => !domain || report.policy_domain === domain);
  const failures = shown.filter(report => report.total_failure > 0).sort((first, second) => second.total_failure - first.total_failure);
  let last = '';
  return <div className="rm-deep" data-testid="delivery-page">
    <DeepNav title="Delivery" label="Domains" other="filters">{domains.map(name => { const on = domain ? domain === name : domains.length === 1; const count = (reports ?? []).filter(report => report.policy_domain === name).length; return <button key={name} className="rm-deep-place" data-testid={`delivery-${name}`} aria-pressed={on} onClick={() => setDomain(domain === name ? '' : name)}><b>{name}</b><span>{count} {count === 1 ? 'report' : 'reports'}</span></button>; })}</DeepNav>
    <main className="rm-page rm-deep-main rm-delivery">
      {reports === null ? <p role="status">Loading…</p> : error ? <><h1>Delivery</h1><Failed retry={() => setAttempt(attempt + 1)}>{error}</Failed></> : !shown.length ? <><h1>No reports yet</h1><p>Other mail services report each day if they reached you over an encrypted line. The first reports can take a day.</p></> : <>
        <h1>{safeLine(shown)}</h1><p>Other mail services report each day if they reached you over an encrypted line.</p>
        {failures.slice(0, 2).map(report => <section className="rm-fail" key={report.id}><b>{number(report.total_failure)}</b><div><h2>{report.reporting_org} could not reach you safely</h2><p>{number(report.total_failure)} of {number(report.total_failure + report.total_successful)} tries failed on {day(report.start_date)}. {report.total_successful ? `The other ${number(report.total_successful)} worked.` : 'None worked.'}</p></div></section>)}
        <table><thead><tr><th scope="col">Day</th><th scope="col">Reported by</th><th scope="col">Checked with</th><th scope="col">Safe</th><th scope="col">Failed</th></tr></thead>
          <tbody>{shown.map(report => { const date = day(report.start_date), repeat = date === last; last = date; return <tr key={report.id} data-failed={report.total_failure > 0}><td>{repeat ? <span className="rm-sr">{date}</span> : date}</td><td>{report.reporting_org}</td><td>{policyName(report.policy_type)}</td><td>{number(report.total_successful)}</td><td>{number(report.total_failure)}</td></tr>; })}</tbody></table>
        {total > page && <div className="rm-deep-buttons"><button className="rm-deep-button" data-testid="delivery-newer" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - page))}>Newer</button><span>{offset + 1} to {Math.min(offset + page, total)} of {total}</span><button className="rm-deep-button" data-testid="delivery-older" disabled={offset + page >= total} onClick={() => setOffset(offset + page)}>Older</button></div>}
      </>}
    </main>
  </div>;
}
