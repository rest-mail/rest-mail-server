import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { appearance, appearanceSettings, resolveTheme, themeProperties, useAppearance, type RemixSpec } from './engine';
import { fontFamilies, fontStack, monoFamilies, type FontFamily } from './fonts';
import { builtInThemes, themeByName, type Theme } from './themes';
import { Field } from '../screens/controls';
import { LayoutPictures } from '../screens/Looks';
import { SettingsNav } from '../screens/SettingsNav';
import './appearance.css';

const categories = [{ key: 'colours', label: 'Colours', detail: 'Grounds and accents' }, { key: 'typefaces', label: 'Type', detail: 'Headings, lists, messages, code' }, { key: 'shape', label: 'Shape', detail: 'Corners and spacing' }] as const;

export function ThemePreview({ theme }: { theme: Theme }) {
  return <div className="appearance-preview" style={themeProperties(theme) as CSSProperties} aria-label="Live theme preview" data-testid="appearance-preview">
    <div className="appearance-preview-sidebar"><strong>REST Mail</strong><span className="appearance-preview-compose">＋ New message</span><span className="appearance-preview-inbox">Inbox <b>3</b></span><span>Sent</span><span>Drafts</span></div>
    <div className="appearance-preview-list"><small>Today</small><div><b>Ada Lovelace</b><span>A little inspiration</span><small>Something worth opening.</small></div><div><b>The Sunday Edit</b><span>Room to think.</span><small>A fresh perspective.</small></div></div>
    <div className="appearance-preview-reader"><small>From Ada</small><h3>A little<br />room to think.</h3><p>Less noise. More of what matters.</p></div>
  </div>;
}

function ThemeCard({ theme, selected, onSelect }: { theme: Theme; selected: boolean; onSelect: () => void }) {
  return <button className="appearance-theme-card" data-testid={`theme-${theme.id}`} aria-pressed={selected} title={theme.character} onClick={onSelect}>
    <span className="appearance-chip" aria-hidden="true" style={{ background: theme.colours.reader }}><i style={{ background: theme.colours.sidebar }} /><i style={{ background: theme.colours.accent }} /></span>
    <span className="appearance-theme-name">{theme.name}</span><span className="rm-sr">{theme.character}</span>
  </button>;
}

const rowHeights = [['tight', 'Tight', 30], ['normal', 'Normal', undefined], ['roomy', 'Roomy', 44]] as const;
const rowHeight = (density?: number) => density === undefined ? 'normal' : density <= 32 ? 'tight' : density >= 42 ? 'roomy' : 'normal';

/** The built-in theme in use, when nothing but the row height was changed. */
function plainTheme({ colours, typefaces, shape, overrides }: RemixSpec) {
  return colours === typefaces && colours === shape && Object.keys(overrides).every(key => key === 'density') ? colours : null;
}

export function AppearanceSettings() {
  const state = useAppearance();
  const theme = resolveTheme(state.spec);
  const [section, setSection] = useState<'collection' | 'remix' | 'saved'>('collection');
  const [sourceA, setSourceA] = useState(state.spec.colours);
  const [sourceB, setSourceB] = useState(state.spec.typefaces !== state.spec.colours ? state.spec.typefaces : state.spec.colours === 'midnight' ? 'letterpress' : 'midnight');
  const [name, setName] = useState('');
  const [notice, setNotice] = useState('');
  const dialog = useRef<HTMLDivElement>(null);
  const plain = plainTheme(state.spec);
  const rows = rowHeight(state.spec.overrides.density);
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    dialog.current?.querySelector<HTMLElement>('[data-testid="appearance-done"]')?.focus();
    const keyboard = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); appearanceSettings.close(); }
      if (event.key !== 'Tab') return;
      const controls = [...dialog.current!.querySelectorAll<HTMLElement>('button, input, select, [tabindex="0"]')].filter(element => !element.matches(':disabled'));
      const first = controls[0], last = controls[controls.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
      if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    };
    document.addEventListener('keydown', keyboard);
    return () => { document.removeEventListener('keydown', keyboard); previous?.focus(); };
  }, []);
  const changeSource = (side: 'a' | 'b', id: string) => {
    const previous = side === 'a' ? sourceA : sourceB;
    if (side === 'a') setSourceA(id); else setSourceB(id);
    const patch: Partial<RemixSpec> = {};
    for (const category of categories) if (state.spec[category.key] === previous) patch[category.key] = id;
    appearance.remix(patch);
  };
  const choose = (id: string) => {
    const { density } = state.spec.overrides;
    appearance.select(id);
    if (plain && density !== undefined) appearance.override({ density });
    setSourceA(id); setSourceB(id === 'midnight' ? 'letterpress' : 'midnight'); setNotice('');
  };
  const chooseRows = (density?: number) => {
    const { density: _, ...others } = state.spec.overrides;
    if (density === undefined && plain) appearance.select(plain);
    else if (density === undefined) appearance.remix({ overrides: others });
    else appearance.override({ density });
  };
  const surprise = () => { appearance.surprise(); const spec = appearance.get().spec; setSourceA(spec.colours); setSourceB(spec.typefaces); setNotice('New mix made.'); };
  const save = () => { try { const saved = appearance.save(name); setName(''); setNotice(`Saved “${saved.name}”.`); } catch (error) { setNotice(error instanceof Error ? error.message : 'Could not save theme.'); } };
  return <div className="rm-shell appearance-settings" role="dialog" aria-modal="true" aria-labelledby="appearance-title" ref={dialog} data-testid="appearance-settings">
    <SettingsNav active="appearance" backTestId="appearance-done" onLeave={appearanceSettings.close} />
    <main className="rm-page rm-settings-main appearance-main">
      <header className="appearance-head"><h1 id="appearance-title">Appearance</h1>
        <div className="rm-segments" role="tablist" aria-label="Appearance sections">{([['collection', 'Layout and colours'], ['remix', 'Make your own'], ['saved', state.saved.length ? `Your themes (${state.saved.length})` : 'Your themes']] as const).map(([id, label]) => <button role="tab" key={id} id={`appearance-tab-${id}`} aria-controls={`appearance-panel-${id}`} data-testid={`appearance-${id}`} aria-selected={section === id} onClick={() => { setSection(id); setNotice(''); }}>{label}</button>)}</div></header>
      {section === 'collection' && <section role="tabpanel" id="appearance-panel-collection" aria-labelledby="appearance-tab-collection">
        <h2>Layout</h2><LayoutPictures />
        <h2>Colours</h2>
        <div className="appearance-collection" role="group" aria-label="Colours">{builtInThemes.map(item => <ThemeCard key={item.id} theme={item} selected={state.selected === item.id || plain === item.id} onSelect={() => choose(item.id)} />)}</div>
        <div className="appearance-rows"><h2>Row height</h2>
          <div className="rm-segments" role="group" aria-label="Row height">{rowHeights.map(([id, label, density]) => <button key={id} data-testid={`rows-${id}`} aria-pressed={rows === id} onClick={() => chooseRows(density)}>{label}</button>)}</div>
          <span className="rm-fill" />
          <button className="rm-chip-button" data-testid="appearance-surprise" onClick={surprise}>Surprise me</button>
          <button className="rm-chip-button" data-testid="appearance-make" onClick={() => setSection('remix')}>Make your own</button></div>
      </section>}
      {section === 'remix' && <section role="tabpanel" id="appearance-panel-remix" aria-labelledby="appearance-tab-remix" className="appearance-remix">
        <div className="appearance-remix-main"><h2>Mix two themes</h2>
          <div className="rm-two">{([['a', 'Theme A', sourceA], ['b', 'Theme B', sourceB]] as const).map(([side, label, source]) => <Field key={side} label={label}><select className="rm-select" aria-label={label} data-testid={`remix-source-${side}`} value={source} onChange={event => changeSource(side, event.target.value)}>{builtInThemes.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></Field>)}</div>
          <div className="appearance-categories">{categories.map(category => <div key={category.key}><span><b>{category.label}</b><small>{category.detail}</small></span><div className="rm-segments" role="group" aria-label={`${category.label} source`}>{[sourceA, sourceB].map((source, index) => <button key={`${index}-${source}`} data-testid={`remix-${category.key}-${index === 0 ? 'a' : 'b'}`} aria-label={`${themeByName(source).name} ${category.label.toLowerCase()}`} aria-pressed={state.spec[category.key] === source} onClick={() => appearance.remix({ [category.key]: source })}>{index === 0 ? 'A' : 'B'}</button>)}</div></div>)}</div>
          <h2>Preview</h2><ThemePreview theme={theme} />
        </div>
        <div className="appearance-overrides"><div className="appearance-overrides-title"><h2>Fine details</h2><button className="rm-link" data-testid="theme-reset" onClick={() => { appearance.reset(); setSourceA(state.spec.colours); setNotice('Back to the original theme.'); }}>Reset</button></div>
          <label className="appearance-accent"><span>Accent colour</span><code>{theme.colours.accent.toUpperCase()}</code><input type="color" aria-label="Accent colour" data-testid="theme-accent" value={theme.colours.accent} onChange={event => appearance.override({ accent: event.target.value })} /></label>
          <div className="rm-two">{(['display', 'ui', 'reading', 'mono'] as const).map(role => <Field key={role} label={({ display: 'Headings', ui: 'Buttons and lists', reading: 'Messages', mono: 'Code' })[role]}><select className="rm-select" aria-label={`${role} font`} data-testid={`theme-font-${role}`} value={theme.fonts[role]} style={{ fontFamily: fontStack(theme.fonts[role]) }} onChange={event => appearance.override({ [role]: event.target.value as FontFamily })}>{(role === 'mono' ? monoFamilies : fontFamilies).map(family => <option key={family} value={family}>{family}</option>)}</select></Field>)}</div>
          <label className="appearance-slider"><span>Corners <output>{theme.shape.radius} px</output></span><input type="range" aria-label="Corner radius" data-testid="theme-radius" min="0" max="24" value={theme.shape.radius} onChange={event => appearance.override({ radius: Number(event.target.value) })} /></label>
          <label className="appearance-slider"><span>Row height <output>{theme.shape.density} px</output></span><input type="range" aria-label="Row spacing" data-testid="theme-density" min="28" max="48" value={theme.shape.density} onChange={event => appearance.override({ density: Number(event.target.value) })} /></label>
          <form className="appearance-save" onSubmit={event => { event.preventDefault(); save(); }}><Field label="Keep this mix"><input className="rm-input" data-testid="theme-save-name" placeholder="Name it" maxLength={60} value={name} onChange={event => setName(event.target.value)} /></Field><button className="rm-button rm-solid" data-testid="theme-save">Save theme</button></form>
        </div>
      </section>}
      {section === 'saved' && <section role="tabpanel" id="appearance-panel-saved" aria-labelledby="appearance-tab-saved">{state.saved.length ? <div className="appearance-saved">{state.saved.map(item => <div key={item.id}><ThemeCard theme={{ ...resolveTheme(item.spec), id: item.id, name: item.name, character: `${themeByName(item.spec.colours).name} colours, ${themeByName(item.spec.typefaces).name} type` }} selected={state.selected === item.id} onSelect={() => { appearance.select(item.id); setSourceA(item.spec.colours); setSourceB(item.spec.typefaces); }} /><button className="rm-chip-button" aria-label={`Delete ${item.name}`} data-testid={`theme-delete-${item.id}`} onClick={() => { appearance.remove(item.id); setNotice(`Deleted “${item.name}”.`); }}>Delete</button></div>)}</div> : <div className="appearance-empty"><h2>No themes of your own yet</h2><p>Mix two themes, then give the mix a name.</p><button className="rm-button rm-solid" onClick={() => setSection('remix')}>Make your own</button></div>}</section>}
      <p role="status" className="appearance-notice" data-testid="appearance-notice">{notice}</p>
    </main>
  </div>;
}
