import { useEffect } from 'react';
import { resolveTheme, useAppearance } from './engine';
import { surfaceTokens } from './tokens';
import { embeddedFontCSS, fontStack } from './fonts';
import { defaultTheme, type Theme } from './themes';

/** Light themes give a message their own paper. Dark themes keep it on a white card, because pictures in mail are drawn for white. */
export function framePaper(theme: Theme) {
  if (theme.dark) return { paper: '#ffffff', ink: '#1a2a4a', link: '#2c4373', muted: '#53627a', line: '#7b879b', padding: '18px 20px' };
  const { paper, ink, focus, muted, line } = surfaceTokens(theme);
  return { paper, ink, link: focus, muted, line, padding: '2px 2px 8px' };
}

export function framePaperStyle(readingFont: string, { paper, ink, link, muted, line, padding } = framePaper(defaultTheme)) {
  return `:root { color-scheme: light; } body { background: ${paper}; color: ${ink}; font-family: ${readingFont}; font-size: 16px; line-height: 1.6; padding: ${padding}; } a { color: ${link}; } blockquote { color: ${muted}; border-color: ${line}; } th, td, hr { border-color: ${line}; }`;
}

export function useReaderPaper() {
  const state = useAppearance();
  const theme = resolveTheme(state.spec);
  const family = theme.fonts.reading;
  const style = framePaperStyle(fontStack(family), framePaper(theme));
  useEffect(() => {
    let active = true;
    const paint = async (frame: HTMLIFrameElement) => {
      try {
        const fonts = await embeddedFontCSS(family).catch(() => '');
        if (!active || !frame.isConnected) return;
        const current = frame.getAttribute('srcdoc');
        if (!current || !current.includes('</head>')) return;
        const original = current.replace(/<style data-desktop-paper>[\s\S]*?<\/style>/g, '');
        const patched = original.replace('</head>', `<style data-desktop-paper>${fonts}\n${style}</style></head>`);
        if (current !== patched) frame.setAttribute('srcdoc', patched);
      } catch {}
    };
    const scan = () => {
      for (const frame of document.querySelectorAll<HTMLIFrameElement>('.desktop-reader-content iframe[title="Message content"]')) {
        void paint(frame);
      }
    };
    const observer = new MutationObserver(scan);
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['srcdoc'] });
    scan();
    return () => { active = false; observer.disconnect(); };
  }, [family, style]);
}
