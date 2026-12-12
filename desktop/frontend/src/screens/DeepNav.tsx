import type { ReactNode } from 'react';
import { useUIStore } from '@webmail/stores/uiStore';
import { openSettings } from './SettingsNav';

/** The list of places on the dark server pages. */
export function DeepNav({ title, label, other, children }: { title: string; label: string; other: 'filters' | 'delivery'; children: ReactNode }) {
  return <nav className="rm-deep-nav" aria-label={label}>
    <div className="rm-side-top" aria-hidden="true" />
    <h2>{title}</h2>
    <div className="rm-deep-places">{children}</div>
    <button className="rm-deep-link" data-testid={`deep-${other}`} onClick={() => openSettings(other)}>{other === 'filters' ? 'Mail filters' : 'Delivery security'}</button>
    <button className="rm-deep-link" data-testid="deep-settings" onClick={() => openSettings('account')}><b>Back to settings</b></button>
    <button className="rm-deep-link" data-testid="settings-back" onClick={() => useUIStore.getState().setView('mail')}>Back to mail</button>
  </nav>;
}
