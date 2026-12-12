import { fontStack, type FontFamily } from './fonts';
import { contrast, type Theme } from './themes';

/**
 * Every surface, ink and accent the desktop screens use, derived from one theme
 * palette. Screens read these as --d-<name> custom properties and never name a
 * colour of their own, so all themes (and every remix) get the same design.
 */

const channels = (hex: string) => hex.slice(1).match(/../g)!.map(channel => parseInt(channel, 16));

/** The colour `amount` of the way from `from` to `to`. */
export function mix(from: string, to: string, amount: number): string {
  const start = channels(from), end = channels(to);
  return `#${start.map((value, index) => Math.max(0, Math.min(255, Math.round(value + (end[index] - value) * amount))).toString(16).padStart(2, '0')).join('')}`;
}

/** Moves `colour` toward `toward` until it reads at `target`:1 on every background. */
export function reach(colour: string, backgrounds: string[], target: number, toward: string): string {
  let result = colour;
  for (let amount = .04; amount <= 1.001 && backgrounds.some(background => contrast(result, background) < target); amount += .04) result = mix(colour, toward, Math.min(amount, 1));
  return result;
}

// Display, interface and reading faces sit at different sizes on the same pixel
// height; these keep every family at the size the layout was drawn for.
const displayScale: Partial<Record<FontFamily, [scale: number, weight: number]>> = {
  'DM Serif Display': [1.04, 400], Silkscreen: [.78, 400], Unbounded: [.72, 700], Syne: [.94, 700],
  Fraunces: [1, 600], 'Space Grotesk': [.98, 700], 'Atkinson Hyperlegible': [1.04, 700], 'JetBrains Mono': [.9, 700], 'Geist Mono': [.9, 700], 'Parcel Mono': [.9, 700],
};
const uiScale: Partial<Record<FontFamily, number>> = {
  'Parcel Mono': .92, 'Geist Mono': .92, 'JetBrains Mono': .9, 'Atkinson Hyperlegible': 1.04, Manrope: .97, 'Space Grotesk': .97, Unbounded: .8, Silkscreen: .84, Syne: .96, 'DM Serif Display': 1.04, Literata: .97, Newsreader: 1.06,
};
const readingScale: Partial<Record<FontFamily, number>> = { Newsreader: 1.08, Literata: 1.02, 'Roboto Slab': .97, 'DM Serif Display': 1.05, 'Atkinson Hyperlegible': 1.03, Unbounded: .8, Silkscreen: .86, 'Parcel Mono': .92, 'Geist Mono': .92, 'JetBrains Mono': .9 };

const white = '#ffffff', black = '#000000';
/** Pure black or white: the only pair that reads on every colour somebody can pick as an accent. */
const contrastInk = (ground: string) => contrast(white, ground) >= contrast(black, ground) ? white : black;

function paperTokens(theme: Theme, side: string, deep: string) {
  const { reader: paper, ink, accent, selection, border, danger, success, list, muted: mutedSource } = theme.colours;
  const { dark, surfaces } = theme;
  const tint = dark ? ink : selection;
  const soft = surfaces?.soft ?? mix(paper, tint, dark ? .08 : .06);
  const chip = surfaces?.chip ?? mix(paper, tint, dark ? .15 : .12);
  const muted = reach(mutedSource, [paper, soft, list, chip], 4.7, ink);
  const highlight = surfaces?.highlight ?? (dark ? .2 : .42);
  const hi = mix(paper, accent, highlight);
  const accentOnDeep = contrast(accent, deep) >= 3;
  const accentInk = dark ? (contrast(side, accent) >= 4.5 ? side : contrastInk(accent)) : contrast(deep, accent) >= 4.5 ? deep : contrastInk(accent);
  const dangerText = reach(danger, [paper, hi, soft], 4.6, ink);
  const dangerBackground = mix(paper, danger, dark ? .16 : .13);
  const solid = dark ? ink : deep;
  const solidInk = dark ? paper : mix(deep, white, .97);
  const toggle = dark ? accent : deep;
  return {
    paper, ink, list, soft, chip, muted, hi,
    hover: surfaces?.hover ?? mix(paper, tint, dark ? .06 : .05),
    track: mix(paper, tint, dark ? .2 : .16),
    line: surfaces?.line ?? mix(paper, border, .42),
    dots: mix(paper, border, .6),
    mark: mix(paper, accent, dark ? .36 : Math.min(.9, highlight + .35)),
    mutedhi: reach(muted, [hi], 4.6, ink),
    brace: dark ? reach(accent, [paper], 3, ink) : reach(ink, [paper], 3, black),
    focus: reach(selection, [paper, soft], 3, ink),
    solid, solidink: solidInk, solidacc: dark ? paper : accentOnDeep ? accent : white, solidmuted: mix(solid, solidInk, .8),
    ton: toggle, tknob: dark ? accentInk : accentOnDeep ? accent : white, toff: mix(paper, border, .75),
    acc: accent, accink: accentInk, accsoft: reach(mix(accentInk, accent, .22), [accent], 4.6, accentInk),
    accsolid: accentInk, accsolidink: reach(dark ? accent : white, [accentInk], 4.6, contrastInk(accentInk)),
    danger: dangerText, dangerbg: dangerBackground, dangerink: reach(danger, [dangerBackground], 4.8, ink),
    ok: reach(success, [paper, soft], 4.6, ink), warn: reach(dark ? '#ffcf8a' : '#7a4b00', [paper, hi], 4.6, ink),
    bar: mix(paper, tint, .62), warnbar: danger,
  };
}

function sideTokens(theme: Theme, side: string, deep: string) {
  const { dark, colours } = theme;
  const ink = contrast(colours.ink, side) >= 7 ? colours.ink : contrastInk(side);
  const selected = dark ? mix(side, ink, .16) : contrast(colours.reader, side) > 1.06 ? colours.reader : white;
  // A sidebar in the accent colour would swallow an accent button.
  const same = contrast(colours.accent, side) < 1.25;
  const accentInk = contrast(deep, colours.accent) >= 4.5 ? deep : contrastInk(colours.accent);
  return {
    side, sideink: ink, sidemuted: reach(colours.muted, [side, selected], 4.6, ink), sidesel: selected, sideselink: reach(ink, [selected], 7, contrastInk(selected)),
    sideline: mix(side, ink, .18), sidehover: mix(side, ink, .08),
    new: same ? deep : colours.accent, newink: same ? reach(colours.accent, [deep], 4.5, white) : accentInk,
  };
}

function popTokens(theme: Theme, side: string, deep: string) {
  const { dark, colours: { accent, ink, reader: paper } } = theme;
  if (dark) {
    const pop = mix(side, accent, .12);
    return { pop, popink: ink, popfield: mix(side, black, .25), popfieldink: ink, popsolid: accent, popsolidink: contrast(side, accent) >= 4.5 ? side : contrastInk(accent), popbrace: accent, pophover: mix(pop, accent, .16), popline: mix(pop, ink, .3), popdanger: reach(theme.colours.danger, [pop], 4.6, ink) };
  }
  const readable = contrast(ink, accent) >= 7 ? ink : contrast(deep, accent) >= 4.5 ? deep : contrastInk(accent);
  return { pop: accent, popink: readable, popfield: paper, popfieldink: ink, popsolid: deep, popsolidink: reach(white, [deep], 4.6, white), popbrace: readable === ink ? reach(deep, [accent], 3, ink) : readable, pophover: mix(accent, contrast(readable, white) > contrast(readable, black) ? white : black, .4), popline: mix(accent, readable, .3), popdanger: reach(theme.colours.danger, [accent], 4.6, readable) };
}

function nightTokens(theme: Theme, deep: string) {
  const { dark, colours, surfaces } = theme;
  const bright = dark ? colours.ink : mix(white, colours.accent, .06);
  const near = contrast(deep, black) < 1.12;
  const panel = surfaces?.nightPanel ?? mix(deep, bright, .075), chip = surfaces?.nightChip ?? mix(deep, bright, .17);
  return {
    deep, deep2: near ? mix(deep, white, .09) : mix(deep, black, .22), dpanel: panel, dchip: chip,
    dline: mix(deep, bright, .2), dtrack: mix(deep, bright, .28), ddim: mix(deep, bright, .36), dink: mix(deep, bright, .94), dbright: bright, dsoft: mix(deep, bright, .82),
    dmuted: reach(mix(deep, bright, .66), [deep, panel, chip], 4.6, bright),
    dacc: reach(colours.accent, [deep, panel], 5, white),
    dok: reach(dark ? colours.success : '#8fddb0', [deep, panel], 5, white), dwarn: reach(dark ? colours.danger : '#ffa48f', [deep, panel], 5, white),
  };
}

/** Colour tokens for one theme, without the --d- prefix. */
export function surfaceTokens(theme: Theme) {
  const side = theme.surfaces?.side ?? theme.colours.sidebar;
  const deep = theme.surfaces?.deep ?? theme.colours.sidebar;
  return { ...paperTokens(theme, side, deep), ...sideTokens(theme, side, deep), ...popTokens(theme, side, deep), ...nightTokens(theme, deep) };
}

/** Everything the screens read, as custom properties. */
export function tokenProperties(theme: Theme): Record<string, string> {
  const { radius } = theme.shape;
  const round = (size: number) => `${Math.min(28, Math.round(size * radius / 10))}px`;
  const [display, weight] = displayScale[theme.fonts.display] ?? [1, 700];
  const ui = (uiScale[theme.fonts.ui] ?? 1) * (theme.shape.scale > 1 ? 1 + (theme.shape.scale - 1) / 2 : 1);
  const texture = theme.texture;
  return {
    ...Object.fromEntries(Object.entries(surfaceTokens(theme)).map(([name, value]) => [`--d-${name}`, value])),
    '--d-scheme': theme.dark ? 'dark' : 'light', '--d-mailpaper': theme.dark ? '#ffffff' : 'var(--d-paper)',
    '--d-texside': theme.surfaces?.texturedSide ? texture : 'none', '--d-texdeep': theme.dark || theme.surfaces?.texturedDeep ? texture : 'none', '--d-texpop': theme.dark ? texture : 'none',
    '--d-fd': fontStack(theme.fonts.display), '--d-fu': fontStack(theme.fonts.ui), '--d-fr': fontStack(theme.fonts.reading),
    '--d-ds': String(display), '--d-dw': String(weight), '--d-us': ui.toFixed(3), '--d-rs': String(readingScale[theme.fonts.reading] ?? 1),
    '--d-r6': round(6), '--d-r8': round(8), '--d-r10': round(10), '--d-r12': round(12), '--d-r14': round(14), '--d-r16': round(16), '--d-r18': round(18),
    '--d-rtog': radius > 3 ? '14px' : `${radius}px`, '--d-rknob': radius > 3 ? '50%' : `${radius}px`, '--d-row': `${theme.shape.density * 2 + 2}px`,
  };
}
