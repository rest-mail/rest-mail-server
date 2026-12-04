import { useEffect, useRef, useState, type ReactNode } from 'react';

/** A button with a small panel of choices. Closes on choice, Escape or a click elsewhere. */
export function Menu({ trigger, label, testId, children, className = '', placement = 'bottom', keepOpen = false }: { trigger: ReactNode; label: string; testId: string; children: ReactNode; className?: string; placement?: 'top' | 'bottom'; keepOpen?: boolean }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const outside = (event: Event) => { if (!root.current?.contains(event.target as Node)) setOpen(false); };
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') { event.stopPropagation(); setOpen(false); button.current?.focus(); } };
    document.addEventListener('pointerdown', outside);
    window.addEventListener('blur', outside);
    document.addEventListener('keydown', escape);
    return () => { document.removeEventListener('pointerdown', outside); window.removeEventListener('blur', outside); document.removeEventListener('keydown', escape); };
  }, [open]);
  return <div className={`rm-menu ${className}`} ref={root} data-open={open}>
    <button ref={button} className="rm-menu-button" data-testid={testId} aria-label={label} aria-haspopup="true" aria-expanded={open} onClick={() => setOpen(value => !value)}>{trigger}</button>
    {open && <div className="rm-menu-panel" data-placement={placement} role="group" aria-label={label} onClick={event => { if (!keepOpen && (event.target as Element).closest('button, a')) setOpen(false); }}>{children}</div>}
  </div>;
}
