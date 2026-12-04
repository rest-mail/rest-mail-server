import { useCallback, useEffect, useRef, type CSSProperties, type ReactNode } from 'react';
import { Columns3, PanelsTopLeft, PanelLeft, PanelBottom, ArrowLeft, MessagesSquare, Moon, Paintbrush, Plus } from 'lucide-react';
import { ComposeView, type ComposeLifecycle } from '@webmail/components/compose/ComposeView';
import { useAuthStore } from '@webmail/stores/authStore';
import { useMailStore } from '@webmail/stores/mailStore';
import { useUIStore } from '@webmail/stores/uiStore';
import { mailPlatform } from '@webmail/platform';
import { layoutNames, layoutPreferences, mailLayouts, useLayoutPreferences } from './layout';
import { TallBrace } from './screens/Braces';
import { Menu } from './screens/Menu';
import { tabs, useDesktopTabs, type ComposeTab } from './tabs';
import { native } from './native';
import type { RuntimeEvents } from './session';
import { appearanceSettings } from './appearance/engine';
import './screens/compose.css';

function Draft({ tab, events }: { tab: ComposeTab; events: RuntimeEvents }) {
  const save = useRef<() => Promise<boolean>>(async () => false);
  const update = useCallback<NonNullable<ComposeLifecycle['onStateChange']>>(status => { tabs.update(tab.id, status); native.syncCompose(tab.id, status); }, [tab.id]);
  const register = useCallback<NonNullable<ComposeLifecycle['onSaveHandler']>>(handler => { save.current = handler; }, []);
  useEffect(() => events.on('native:save-close', async id => {
    if (id !== tab.id) return;
    if (await save.current()) native.completeCompose(tab.id);
    else native.cancelClose(tab.id);
  }), [events, tab.id]);
  return <div className="rm-page rm-compose"><TallBrace /><ComposeView initialState={tab.initialState} initialFrom={tab.from} onStateChange={update} onSaveHandler={register}
    heldAttachments={tab.attachments} onRemoveAttachment={id => native.removeAttachment(tab.id, id)} onPickAttachments={native.pickAttachments}
    onClose={() => native.requestClose(tab.id)} onSent={() => native.completeCompose(tab.id, true)} onDiscarded={() => native.completeCompose(tab.id)} /><TallBrace flip /></div>;
}

const layoutIcons = { columns: Columns3, stacked: PanelsTopLeft, turns: MessagesSquare, night: Moon };

function ViewMenu() {
  const preferences = useLayoutPreferences();
  const panes = preferences.layout === 'columns' || preferences.layout === 'stacked';
  return <div className="rm-view-menu" role="group" aria-label="Mail layout">
    {panes && <button data-testid="pane-folders" aria-label="Show folder pane" title="Show or hide the folders (⌘⌥S)" aria-pressed={preferences.folders} onClick={layoutPreferences.toggleFolders}><PanelLeft size={17} aria-hidden="true" /></button>}
    <Menu label="View" testId="view-menu" trigger={<Columns3 size={17} aria-hidden="true" />}>
      {mailLayouts.map(layout => { const Icon = layoutIcons[layout]; return <button key={layout} data-testid={`layout-${layout}`} aria-pressed={preferences.layout === layout} onClick={() => layoutPreferences.select(layout)}><Icon size={16} aria-hidden="true" /><span>{layoutNames[layout]}</span></button>; })}
      <hr />
      {panes && <button data-testid="pane-reader" aria-label="Show reader pane" aria-pressed={preferences.reader} onClick={layoutPreferences.toggleReader}><PanelBottom size={16} aria-hidden="true" /><span>{preferences.reader ? 'Hide the reader' : 'Show the reader'}</span></button>}
      <button data-testid="appearance-open" aria-label="Appearance settings" onClick={appearanceSettings.open}><Paintbrush size={16} aria-hidden="true" /><span>Appearance</span></button>
    </Menu>
  </div>;
}

export function DesktopTabs({ children, events }: { children: ReactNode; events: RuntimeEvents }) {
  const state = useDesktopTabs();
  const preferences = useLayoutPreferences();
  const email = useAuthStore(auth => auth.user?.email ?? '');
  const signedIn = useAuthStore(auth => auth.isAuthenticated && !auth.setupRequired.length);
  const selectedMessageId = useMailStore(mail => mail.selectedMessageId);
  const view = useUIStore(ui => ui.view);
  const reading = signedIn && !preferences.reader && selectedMessageId !== null && view === 'mail';
  useEffect(() => { layoutPreferences.restore(mailPlatform().serverHost?.() ?? '', signedIn ? email : ''); }, [signedIn, email]);
  useEffect(() => { if (!signedIn) tabs.clear(); }, [signedIn]);
  const sizes = { '--desktop-list-width': `${preferences.columnsWidth}px`, '--desktop-list-height': `${preferences.stackedHeight}px` } as CSSProperties;
  const drafts = signedIn && state.tabs.length > 0;
  const mailView = view === 'mail' || view === 'scheduled' || view === 'quarantine';
  const chrome = view === 'pipelineConfig' || view === 'pipelineTester' || view === 'tlsReports' || mailView && preferences.layout === 'night' ? 'deep' : view === 'mail' && preferences.layout === 'turns' && selectedMessageId !== null ? 'accent' : 'side';
  return <div style={sizes} data-layout={preferences.layout} data-folders={preferences.folders} data-reader={preferences.reader} data-reading={reading} data-drafts={drafts} data-view={view} data-chrome={drafts ? 'side' : chrome} data-file-drop-target={signedIn ? '' : undefined} className={`desktop-tabs ${signedIn ? 'desktop-tabs-ready' : ''}`}>
    {signedIn && <header className="rm-titlebar">
      <div className="rm-brand" aria-label="REST Mail"><img src="/rest-mail-icon.svg" alt="" width="32" height="32" /><span>REST Mail</span></div>
      <div className="rm-tabs" role="tablist" aria-label="Mail and drafts">
        <div className="rm-tab" data-active={state.active === 'mail'}><button role="tab" data-testid="tab-mail" aria-selected={state.active === 'mail'} aria-controls="panel-mail" onClick={() => tabs.select('mail')}>Mail</button></div>
        {state.tabs.map(tab => <div className="rm-tab" key={tab.id} data-active={state.active === tab.id}>
          <button role="tab" data-testid={`tab-${tab.id}`} aria-selected={state.active === tab.id} aria-controls={`panel-${tab.id}`} onClick={() => tabs.select(tab.id)}>{tab.dirty ? '• ' : ''}{tab.title}</button>
          <button className="rm-tab-close" data-testid={`tab-close-${tab.id}`} aria-label={`Close ${tab.title}`} title="Close draft (⌘W)" onClick={() => native.requestClose(tab.id)}>×</button>
        </div>)}
        <button data-testid="tab-new" aria-label="New message" title="New Message (⌘N)" onClick={() => native.openCompose()}><Plus size={16} aria-hidden="true" /></button>
      </div>
      {mailView && state.active === 'mail' && <ViewMenu />}
    </header>}
    {reading && state.active === 'mail' && preferences.layout !== 'turns' && preferences.layout !== 'night' && <div className="desktop-reader-back"><button data-testid="reader-back" onClick={() => useMailStore.setState({ selectedMessageId: null, selectedMessage: null })}><ArrowLeft size={16} />Back to messages</button></div>}
    <div className="desktop-tab-panel" id="panel-mail" role="tabpanel" hidden={signedIn && state.active !== 'mail'}>{children}</div>
    {signedIn && state.tabs.map(tab => <div className="desktop-tab-panel" id={`panel-${tab.id}`} role="tabpanel" hidden={state.active !== tab.id} key={tab.id}><Draft tab={tab} events={events} /></div>)}
  </div>;
}
