'use client';

import { useId, useState } from 'react';
import { Info } from 'lucide-react';

type AiTransparencySwitchProps = {
  /** On: the persona presents itself as an AI assistant. Off: it answers as the persona. */
  on: boolean;
  saving: boolean;
  onToggle: () => void;
  label: string;
  tooltip: string;
  /** Shown under the switch while it is off. */
  offHint: string;
  infoButtonLabel: string;
};

/**
 * Per-persona AI transparency switch for the Live screen. While it is off, the Art. 50 note sits
 * under the switch: always visible from `md` up, and behind the info symbol on small screens.
 */
export function AiTransparencySwitch({
  on,
  saving,
  onToggle,
  label,
  tooltip,
  offHint,
  infoButtonLabel,
}: AiTransparencySwitchProps) {
  const id = useId();
  const labelId = `${id}-label`;
  const tooltipId = `${id}-tooltip`;
  const hintId = `${id}-hint`;
  const [hintOpen, setHintOpen] = useState(false);

  // Below `md` the wrapper is `contents`: the switch row and the note become items of the parent
  // wrapping row, so opening the note puts it on a line of its own and the switch stays where it
  // is. From `md` up the wrapper is a column and the note hangs under the switch.
  return (
    <div className="contents md:flex md:flex-col md:gap-1">
      <div className="flex min-h-10 items-center gap-2">
        <div className="group relative flex items-center gap-2">
          <span
            id={labelId}
            className="text-sm font-medium text-gray-400"
            style={{ fontFamily: '"Inter", sans-serif', fontWeight: '500' }}
          >
            {label}
          </span>
          <button
            type="button"
            role="switch"
            aria-checked={on}
            aria-labelledby={labelId}
            aria-describedby={tooltipId}
            aria-busy={saving}
            disabled={saving}
            onClick={() => {
              setHintOpen(false);
              onToggle();
            }}
            className={`peer relative inline-flex h-6 w-12 items-center rounded-full border border-gray-300 transition-colors focus:outline-none focus:ring-2 focus:ring-[#f3aacb] focus:ring-offset-2 disabled:cursor-wait disabled:opacity-60 ${
              on ? 'bg-green-500' : 'bg-gray-300'
            }`}
          >
            <span
              className={`inline-block h-5 w-5 transform rounded-full bg-white shadow transition-transform duration-200 ${
                on ? 'translate-x-6' : 'translate-x-1'
              }`}
            />
          </button>
          <span
            id={tooltipId}
            role="tooltip"
            className="pointer-events-none absolute bottom-full left-0 z-20 mb-2 w-56 rounded-md border border-white/10 bg-gray-900 px-3 py-2 text-xs font-normal text-white opacity-0 shadow-lg transition-opacity duration-150 group-hover:opacity-100 peer-focus-visible:opacity-100"
          >
            {tooltip}
          </span>
        </div>
        {!on && (
          <button
            type="button"
            aria-expanded={hintOpen}
            aria-controls={hintId}
            aria-label={infoButtonLabel}
            onClick={() => setHintOpen((open) => !open)}
            className="inline-flex h-6 w-6 items-center justify-center rounded-full text-yellow-200 hover:text-yellow-100 focus:outline-none focus:ring-2 focus:ring-[#f3aacb] md:hidden"
          >
            <Info className="h-5 w-5" aria-hidden="true" />
          </button>
        )}
      </div>
      {!on && (
        <p
          id={hintId}
          className={`${hintOpen ? 'block' : 'hidden'} -mt-2 max-w-xs basis-full text-xs leading-snug text-yellow-100/90 md:mt-0 md:block md:basis-auto`}
        >
          {offHint}
        </p>
      )}
    </div>
  );
}
