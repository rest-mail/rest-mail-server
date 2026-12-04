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

export const reason = (error: unknown, fallback: string) => error instanceof Error && error.message ? error.message : fallback;
