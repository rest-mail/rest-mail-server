import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';
import { layoutPreferences } from '../layout';

const half = 28, cap = 28, inset = 14;

/**
 * The brand brace between the list and the open message. Its point follows the
 * selected row, and dragging it (or the arrow keys) changes the width of the list.
 */
export function BraceDivider({ list, horizontal, follow }: { list: RefObject<HTMLElement | null>; horizontal: boolean; follow: unknown }) {
  const root = useRef<HTMLDivElement>(null);
  const place = () => {
    const brace = root.current;
    if (!brace) return;
    if (horizontal) { brace.style.setProperty('--nib', `${Math.max(0, brace.clientWidth / 2 - inset - cap - half)}px`); return; }
    const row = list.current?.querySelector<HTMLElement>('[data-selected="true"]');
    const box = brace.getBoundingClientRect(), target = row?.getBoundingClientRect();
    const centre = target ? target.top + target.height / 2 - box.top : box.height / 2;
    const most = Math.max(0, box.height - 2 * (inset + cap + half));
    brace.style.setProperty('--nib', `${Math.max(0, Math.min(most, centre - inset - cap - half))}px`);
  };
  useLayoutEffect(place);
  useEffect(() => {
    const scroller = list.current?.querySelector<HTMLElement>('.rm-rows');
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(place);
    if (root.current) observer?.observe(root.current);
    if (scroller) observer?.observe(scroller);
    scroller?.addEventListener('scroll', place, { passive: true });
    return () => { observer?.disconnect(); scroller?.removeEventListener('scroll', place); };
  }, [horizontal, follow]); // eslint-disable-line react-hooks/exhaustive-deps
  const size = () => { const { columnsWidth, stackedHeight } = layoutPreferences.get(); return horizontal ? stackedHeight : columnsWidth; };
  const drag = (event: React.PointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    const target = event.currentTarget, start = horizontal ? event.clientY : event.clientX, from = size();
    target.setPointerCapture?.(event.pointerId);
    const move = (next: PointerEvent) => layoutPreferences.resize(from + (horizontal ? next.clientY : next.clientX) - start);
    const stop = () => { target.removeEventListener('pointermove', move); target.removeEventListener('pointerup', stop); target.removeEventListener('pointercancel', stop); };
    target.addEventListener('pointermove', move);
    target.addEventListener('pointerup', stop);
    target.addEventListener('pointercancel', stop);
  };
  const keys = (event: React.KeyboardEvent) => {
    const step = (horizontal ? { ArrowUp: -16, ArrowDown: 16 } : { ArrowLeft: -16, ArrowRight: 16 })[event.key as 'ArrowUp'];
    if (!step) return;
    event.preventDefault();
    event.stopPropagation();
    layoutPreferences.resize(size() + step);
  };
  return <div ref={root} className="rm-brace" data-horizontal={horizontal} role="separator" tabIndex={0} aria-label="Resize message list" aria-orientation={horizontal ? 'horizontal' : 'vertical'} aria-valuenow={size()} aria-valuemin={horizontal ? 150 : 260} aria-valuemax={horizontal ? 900 : 600} data-testid="list-divider" onPointerDown={drag} onKeyDown={keys}>
    {horizontal ? <>
      <svg width="28" height="44" viewBox="0 0 28 44" aria-hidden="true"><path d="M3 40C3 31 12 28 28 28" /></svg><i className="rm-brace-before" />
      <svg width="56" height="44" viewBox="0 0 56 44" aria-hidden="true"><path d="M0 28C18 28 26 22 28 5C30 22 38 28 56 28" /></svg><i className="rm-brace-after" />
      <svg width="28" height="44" viewBox="0 0 28 44" aria-hidden="true"><path d="M0 28C16 28 25 31 25 40" /></svg>
    </> : <>
      <svg width="44" height="28" viewBox="0 0 44 28" aria-hidden="true"><path d="M40 3C31 3 28 12 28 28" /></svg><i className="rm-brace-before" />
      <svg width="44" height="56" viewBox="0 0 44 56" aria-hidden="true"><path d="M28 0C28 18 22 26 5 28C22 30 28 38 28 56" /></svg><i className="rm-brace-after" />
      <svg width="44" height="28" viewBox="0 0 44 28" aria-hidden="true"><path d="M28 0C28 16 31 25 40 25" /></svg>
    </>}
  </div>;
}
