import { describe, expect, it } from 'vitest';
import { resolveTheme } from './engine';
import { builtInThemes, contrast } from './themes';
import { mix, reach, surfaceTokens, tokenProperties } from './tokens';

type Token = keyof ReturnType<typeof surfaceTokens>;
const pairs: [text: Token, ground: Token, minimum: number][] = [
  ['ink', 'paper', 7], ['ink', 'soft', 4.5], ['ink', 'chip', 4.5], ['ink', 'hi', 4.5], ['ink', 'mark', 4.5], ['ink', 'hover', 4.5],
  ['muted', 'paper', 4.5], ['muted', 'soft', 4.5], ['muted', 'list', 4.5], ['mutedhi', 'hi', 4.5],
  ['solidink', 'solid', 4.5], ['solidmuted', 'solid', 4.5], ['solidacc', 'solid', 3], ['tknob', 'ton', 3],
  ['accink', 'acc', 4.5], ['accsoft', 'acc', 4.5], ['accsolidink', 'accsolid', 4.5],
  ['danger', 'paper', 4.5], ['danger', 'hi', 4.4], ['dangerink', 'dangerbg', 4.5], ['ok', 'paper', 4.5], ['warn', 'paper', 4.5],
  ['brace', 'paper', 3], ['focus', 'paper', 3], ['brace', 'soft', 2.5],
  ['sideink', 'side', 4.5], ['sideselink', 'sidesel', 4.5], ['sidemuted', 'side', 4.5], ['newink', 'new', 4.5],
  ['popink', 'pop', 4.5], ['popfieldink', 'popfield', 4.5], ['popsolidink', 'popsolid', 4.5], ['popink', 'pophover', 4.5], ['popbrace', 'pop', 3], ['popdanger', 'pop', 4.5],
  ['dink', 'deep', 7], ['dbright', 'deep', 7], ['dsoft', 'deep', 4.5], ['dmuted', 'deep', 4.5], ['dmuted', 'dpanel', 4.5], ['dmuted', 'deep2', 4.4], ['dink', 'dchip', 4.5], ['dink', 'dpanel', 4.5],
  ['dacc', 'deep', 4.5], ['dacc', 'dpanel', 4.5], ['dok', 'deep', 4.5], ['dwarn', 'deep', 4.5],
];

describe.each(builtInThemes)('$name screen surfaces', theme => {
  const tokens = surfaceTokens(theme);
  it.each(pairs)('%s / %s ≥ %s:1', (text, ground, minimum) => {
    expect(contrast(tokens[text], tokens[ground]), `${theme.name}: ${text} ${tokens[text]} on ${ground} ${tokens[ground]}`).toBeGreaterThanOrEqual(minimum);
  });
});

describe('screen surface derivation', () => {
  it('keeps text readable for any accent somebody picks, in every theme', () => {
    for (const colours of builtInThemes) for (const accent of ['#000000', '#ffffff', '#ff0088', '#777777', '#1a2a4a', '#ffee00']) {
      const tokens = surfaceTokens(resolveTheme({ colours: colours.id, typefaces: colours.id, shape: colours.id, overrides: { accent } }));
      for (const [text, ground] of [['accink', 'acc'], ['newink', 'new'], ['popink', 'pop'], ['popsolidink', 'popsolid'], ['ink', 'paper'], ['solidink', 'solid'], ['accsolidink', 'accsolid'], ['dacc', 'deep']] as [Token, Token][]) {
        expect(contrast(tokens[text], tokens[ground]), `${colours.name} with ${accent}: ${text} on ${ground}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });
  it('follows the remixed corner radius and row height, and squares toggles in sharp themes', () => {
    const theme = resolveTheme({ colours: 'rest-mail', typefaces: 'rest-mail', shape: 'rest-mail', overrides: { radius: 0, density: 48 } });
    const properties = tokenProperties(theme);
    expect(properties['--d-r12']).toBe('0px');
    expect(properties['--d-rtog']).toBe('0px');
    expect(properties['--d-row']).toBe('98px');
    expect(tokenProperties(builtInThemes[0])['--d-rtog']).toBe('14px');
  });
  it('gives REST Mail the approved surfaces', () => {
    expect(surfaceTokens(builtInThemes[0])).toMatchObject({ side: '#e4eaf5', deep: '#1a2a4a', hi: '#fff0b3', soft: '#eef2f9', new: '#ffcc00', newink: '#1a2a4a', pop: '#ffcc00' });
  });
  it('mixes and nudges colours', () => {
    expect(mix('#000000', '#ffffff', .5)).toBe('#808080');
    expect(contrast(reach('#888888', ['#ffffff'], 7, '#000000'), '#ffffff')).toBeGreaterThanOrEqual(7);
  });
});
