import { useRef, type ComponentType, type ReactNode } from 'react';
import { useMailStore } from '@webmail/stores/mailStore';
import { useUIStore, type View } from '@webmail/stores/uiStore';
import { resolveTheme, useAppearance } from '../appearance/engine';
import { useLayoutPreferences } from '../layout';
import type { SessionBinding } from '../session';
import { Account } from './Account';
import { AddAccount } from './AddAccount';
import { Away } from './Away';
import { BraceDivider } from './BraceDivider';
import { Delivery } from './Delivery';
import { Filters } from './Filters';
import { Held } from './Held';
import { MailList } from './MailList';
import { Night } from './Night';
import { Picked } from './Picked';
import { Reader } from './Reader';
import { Scheduled } from './Scheduled';
import { SearchScreen } from './SearchScreen';
import { Security } from './Security';
import { SettingsNav, type SettingsPlace } from './SettingsNav';
import { Side } from './Side';
import { listState, useMailbox, useShownMessages } from './mailbox';
import { searchState } from './search';
import { Turns } from './Turns';
import './shell.css';
import './settings.css';
import './deep.css';
import './turns.css';
import './night.css';

const settings: Partial<Record<View, [SettingsPlace, ComponentType<{ session: SessionBinding }>]>> = {
  settings: ['account', Account], accountSettings: ['account', Account], accountDetails: ['account', Account],
  vacation: ['away', Away], security: ['security', Security], addAccount: ['add', AddAccount],
};

/** The list, the brace and the open message: the default layout, in columns or stacked. */
function Panes({ stacked, reader, results }: { stacked: boolean; reader: boolean; results: boolean }) {
  const list = useRef<HTMLElement>(null);
  const { selectedMessageId, loadingMessages } = useMailStore();
  const { all } = useShownMessages();
  const { picked } = listState.use();
  const chosen = all.filter(message => picked.includes(message.id));
  const right: ReactNode = chosen.length ? <Picked messages={chosen} /> : <Reader />;
  if (!reader) return <div className="rm-panes rm-panes-single">{chosen.length || selectedMessageId !== null ? right : <MailList ref={list} results={results} />}</div>;
  return <div className="rm-panes" data-stacked={stacked}>
    <MailList ref={list} results={results} />
    <BraceDivider list={list} horizontal={stacked} follow={`${selectedMessageId} ${all.length} ${loadingMessages} ${chosen.length}`} />
    {right}
  </div>;
}

export function Shell({ session }: { session: SessionBinding }) {
  useMailbox();
  const view = useUIStore(state => state.view);
  const { layout, folders, reader } = useLayoutPreferences();
  const search = searchState.use();
  const { selectedMessageId: selected, activeFolder, waitingMessages } = useMailStore();
  const { asList, dueOnly } = listState.use();
  const { density } = resolveTheme(useAppearance().spec).shape;
  const rows = density <= 31 ? 'tight' : density >= 42 ? 'roomy' : 'normal';
  const page = settings[view];
  if (page) { const [place, Page] = page; return <div className="rm-shell" data-screen={view} data-rows={rows}><SettingsNav active={place} /><Page session={session} /></div>; }
  if (view === 'pipelineConfig' || view === 'pipelineTester') return <div className="rm-shell" data-screen="filters"><Filters /></div>;
  if (view === 'tlsReports') return <div className="rm-shell" data-screen="delivery"><Delivery /></div>;
  const screen = view === 'mail' && search.open && selected === null ? 'search' : view;
  const board = view === 'mail' && !search.open && activeFolder === 'INBOX' && waitingMessages === null && !asList && !dueOnly;
  if (layout === 'turns' && board) return <div className="rm-shell" data-screen="turns" data-rows={rows}><Turns /></div>;
  if (layout === 'night') return <div className="rm-shell" data-screen="night" data-rows={rows}><Night>{view === 'scheduled' ? <Scheduled /> : view === 'quarantine' ? <Held /> : undefined}</Night></div>;
  return <div className="rm-shell" data-screen={screen} data-layout={layout} data-folders={folders} data-rows={rows}>
    {folders && <Side />}
    {screen === 'scheduled' ? <Scheduled /> : screen === 'quarantine' ? <Held /> : screen === 'search' ? <SearchScreen /> : <Panes stacked={layout === 'stacked'} reader={reader} results={search.open} />}
  </div>;
}
