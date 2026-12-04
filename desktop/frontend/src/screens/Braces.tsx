import type { ReactNode } from 'react';

/** One curly brace that stretches: the ends and the point keep their shape, only the straight parts grow. */
export function TallBrace({ flip = false }: { flip?: boolean }) {
  return <span className="rm-tall-brace" data-flip={flip} aria-hidden="true">
    <svg width="44" height="28" viewBox="0 0 44 28"><path d="M42 2C31 2 28 8 28 19V28" /></svg><i />
    <svg width="44" height="56" viewBox="0 0 44 56"><path d="M28 0V10C28 20 22 26 4 28C22 30 28 36 28 46V56" /></svg><i />
    <svg width="44" height="28" viewBox="0 0 44 28"><path d="M28 0V9C28 20 31 26 42 26" /></svg>
  </span>;
}

export function Braces({ children, className = '' }: { children: ReactNode; className?: string }) {
  return <div className={`rm-braces ${className}`}><TallBrace /><div className="rm-braces-inside">{children}</div><TallBrace flip /></div>;
}
