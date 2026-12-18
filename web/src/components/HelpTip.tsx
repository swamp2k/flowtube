import { useEffect, useRef, useState } from 'react';

interface HelpTipProps {
  text: string;
  label?: string;
}

/**
 * Compact "?" tooltip bubble explaining a setting and how it interacts with related controls.
 * Works on hover, keyboard focus, and tap/click (ideal for touch & remote browsing).
 */
export function HelpTip({ text, label }: HelpTipProps) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLSpanElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onOutside = (e: MouseEvent | TouchEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onOutside);
    document.addEventListener('touchstart', onOutside);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onOutside);
      document.removeEventListener('touchstart', onOutside);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <span
      ref={wrapRef}
      className="relative inline-flex items-center align-middle"
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
    >
      <button
        type="button"
        aria-label={label ? `Explain ${label}` : 'Explain setting'}
        aria-expanded={open}
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          setOpen((v) => !v);
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        className="ml-1 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full border border-zinc-300 bg-zinc-200/90 text-[10px] font-extrabold leading-none text-zinc-800 transition hover:border-[#1d4ed8] hover:bg-[#1d4ed8] hover:text-white focus:outline-none focus:ring-2 focus:ring-[#1d4ed8]/40"
      >
        ?
      </button>
      {open && (
        <span
          role="tooltip"
          className="pointer-events-auto absolute bottom-full left-1/2 z-50 mb-2 w-64 -translate-x-1/2 rounded-lg border border-zinc-800 bg-[#18181b] px-3 py-2 text-[11px] font-normal leading-relaxed text-zinc-100 shadow-xl"
        >
          {text}
        </span>
      )}
    </span>
  );
}
