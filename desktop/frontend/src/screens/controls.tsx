import { useId, type ReactNode } from 'react';

export function Switch({ label, checked, onChange, disabled = false, testId }: { label: string; checked: boolean; onChange: (checked: boolean) => void; disabled?: boolean; testId?: string }) {
  return <button type="button" role="switch" className="rm-switch" aria-checked={checked} aria-label={label} disabled={disabled} data-testid={testId} onClick={() => onChange(!checked)}><span aria-hidden="true" /></button>;
}

/** One line of a settings page: what it is, what it does, and the control. */
export function SettingRow({ title, note, error, children, testId }: { title: string; note: ReactNode; error?: string; children?: ReactNode; testId?: string }) {
  const id = useId();
  return <section className="rm-set" aria-labelledby={id} data-testid={testId}>
    <h2 id={id}>{title}</h2>
    <div className="rm-set-line"><div className="rm-set-note">{note}{error && <p className="rm-error" role="alert">{error}</p>}</div>{children}</div>
  </section>;
}

export function Field({ label, children, hint }: { label: string; children: ReactNode; hint?: ReactNode }) {
  return <label className="rm-field"><span>{label}</span>{children}{hint && <small>{hint}</small>}</label>;
}

/** A bare HTTP status such as “Not Found” tells nobody anything, so the fallback replaces it. */
const bare = /^(API error \d+: ?)?(Bad Gateway|Not Found|Not Implemented|Forbidden|Internal Server Error|Service Unavailable|Gateway Timeout)?$/;
export const reason = (error: unknown, fallback: string) => error instanceof Error && !bare.test(error.message) ? error.message : fallback;

/** What went wrong while a page loaded, and the way to try again. */
export function Failed({ children, retry }: { children: ReactNode; retry: () => void }) {
  return <div className="rm-error" role="alert"><p>{children}</p><button type="button" className="rm-chip-button" data-testid="try-again" onClick={retry}>Try again</button></div>;
}
