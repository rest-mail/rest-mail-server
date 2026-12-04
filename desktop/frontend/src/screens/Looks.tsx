import type { ReactNode } from 'react';
import { layoutPreferences, useLayoutPreferences, type MailLayout } from '../layout';

const Bar = ({ width, tone = '' }: { width: string; tone?: string }) => <i className={tone} style={{ width }} />;

const pictures: Record<'columns' | 'turns' | 'night', ReactNode> = {
  columns: <span className="rm-pic rm-pic-brace">
    <span className="rm-pic-side"><i className="new" /><Bar width="26px" tone="dim" /><Bar width="32px" tone="dim" /><Bar width="22px" tone="dim" /></span>
    <span className="rm-pic-list"><span><Bar width="54px" /></span><span className="on"><Bar width="60px" /><Bar width="44px" tone="dim" /></span><span><Bar width="48px" /><Bar width="62px" tone="faint" /></span><span><Bar width="56px" /><Bar width="40px" tone="faint" /></span></span>
    <svg viewBox="0 0 22 184" width="22" height="184"><path d="M19 8C14 8 13 13 13 20V46C13 55 10 59 3 60C10 61 13 65 13 74V164C13 171 14 176 19 176" /></svg>
    <span className="rm-pic-message"><Bar width="74%" tone="big" /><Bar width="100%" tone="faint" /><Bar width="92%" tone="faint" /><Bar width="60%" tone="faint" /></span>
  </span>,
  turns: <span className="rm-pic rm-pic-turns">
    <span className="mine"><b>Your turn</b><Bar width="82%" /><Bar width="64%" /><Bar width="74%" /></span>
    <span><b>Their turn</b><Bar width="76%" /><Bar width="56%" /><Bar width="68%" /></span>
  </span>,
  night: <span className="rm-pic rm-pic-night">{['80%', '66%', '72%', '54%', '78%', '60%'].map((width, index) => <span key={width} className={index === 1 ? 'on' : ''}><Bar width="100%" /><Bar width={width} tone="bright" /><Bar width="100%" /></span>)}</span>,
};
const words: Record<'columns' | 'turns' | 'night', [string, string]> = {
  columns: ['Brace', 'List and message side by side'],
  turns: ['Turns', 'What you owe, what others owe'],
  night: ['Night desk', 'Dark, tight, made for the keyboard'],
};

/** Three pictures, one for each way to lay out the mail. */
export function LayoutPictures() {
  const { layout } = useLayoutPreferences();
  const current: MailLayout = layout === 'stacked' ? 'columns' : layout;
  return <div className="rm-layouts" role="group" aria-label="Layout">{(['columns', 'turns', 'night'] as const).map(id =>
    <button key={id} data-testid={`look-${id}`} aria-pressed={current === id} onClick={() => { if (current !== id) layoutPreferences.select(id); }}>
      <span aria-hidden="true">{pictures[id]}</span><b>{words[id][0]}</b><span className="rm-look-note">{words[id][1]}</span>
    </button>)}</div>;
}
