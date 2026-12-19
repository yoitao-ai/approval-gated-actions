import { useState } from 'react';
import type { TimelineEvent } from '../../src/harness/types';
import { FILTERS, TONE, TONE_CLASS, describe, shortHash } from './format';

function offset(start: string, at: string): string {
  const ms = Math.max(0, Date.parse(at) - Date.parse(start));
  return ms < 60_000 ? `+${(ms / 1000).toFixed(3)}s` : `+${Math.floor(ms / 60_000)}m${((ms % 60_000) / 1000).toFixed(0)}s`;
}

export function Timeline({ events, start }: { events: TimelineEvent[]; start: string }) {
  const [filter, setFilter] = useState('All');
  const [open, setOpen] = useState<number | null>(null);
  const shown = events.filter(FILTERS[filter]!);

  return (
    <section>
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <h2 className="mr-3 font-display text-3xl italic">Timeline</h2>
        {Object.keys(FILTERS).map((name) => (
          <button
            key={name}
            onClick={() => setFilter(name)}
            className={`border px-3 py-1 text-[11px] uppercase tracking-[0.12em] transition-colors ${
              filter === name ? 'border-ink bg-ink text-paper' : 'border-rule bg-card text-muted hover:border-ink hover:text-ink'
            }`}
          >
            {name} <span className="opacity-60">{events.filter(FILTERS[name]!).length}</span>
          </button>
        ))}
      </div>

      <ol className="relative border border-rule bg-card">
        {shown.map((event, i) => {
          const tone = TONE_CLASS[TONE[event.type]];
          const expanded = open === event.seq;
          const hash = event.detail?.payloadHash;
          return (
            <li
              key={event.seq}
              className={`rise border-b border-rule/70 last:border-b-0 ${tone.wash}`}
              style={{ animationDelay: `${Math.min(i, 30) * 18}ms` }}
            >
              <button
                onClick={() => setOpen(expanded ? null : event.seq)}
                className="grid w-full grid-cols-[44px_84px_6px_168px_72px_1fr] items-baseline gap-x-3 px-3 py-2 text-left text-[12.5px] hover:bg-ink/[0.03]"
              >
                <span className="text-right tabular-nums text-muted">#{event.seq}</span>
                <span className="tabular-nums text-muted">{offset(start, event.at)}</span>
                <span className={`h-full min-h-4 w-[3px] self-stretch ${tone.bar}`} />
                <span className={`font-semibold ${tone.text}`}>{event.type}</span>
                <span className="text-muted">{event.stepId ?? ''}</span>
                <span className="leading-snug">
                  {describe(event)}
                  {typeof hash === 'string' && <span className="ml-2 text-muted">sha256 {shortHash(hash)}</span>}
                </span>
              </button>
              {expanded && (
                <pre className="mx-3 mb-3 ml-[148px] overflow-x-auto border-l-2 border-ink/20 bg-paper/70 px-3 py-2 text-[11px] leading-relaxed text-ink/80">
                  {JSON.stringify(event.detail ?? {}, null, 2)}
                </pre>
              )}
            </li>
          );
        })}
      </ol>
    </section>
  );
}
