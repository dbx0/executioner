import type { JSX } from 'react'
import { cn } from '../../lib/utils.js'

const EFFORT_LABELS: Record<string, string> = { xhigh: 'Extra high' }

export function effortLabel(effort: string): string {
  return EFFORT_LABELS[effort] ?? effort.charAt(0).toUpperCase() + effort.slice(1)
}

/** Where stop `i` of `count` sits. The inset is half the handle, so it stays inside the track at both ends. */
function stopAt(i: number, count: number): string {
  return `calc(8px + (100% - 16px) * ${count < 2 ? 0.5 : i / (count - 1)})`
}

/**
 * How hard the model thinks, one stop per level it takes. Left on the agent's
 * default there is no handle, since the CLI does not say which level that is.
 */
export function EffortSlider({
  efforts,
  value,
  onChange,
}: {
  efforts: readonly string[]
  value: string | null
  onChange: (effort: string | null) => void
}): JSX.Element {
  const index = value === null ? -1 : efforts.indexOf(value)
  const set = index >= 0
  // An unset range still needs a position to be dragged or stepped from.
  const position = set ? index : Math.floor((efforts.length - 1) / 2)
  const choose = (i: number): void => onChange(efforts[i] ?? null)

  return (
    <div className="flex flex-col gap-1.5 px-2.5 pb-2 pt-1">
      <div className="flex h-6 items-center text-[13px]">
        <span className="text-muted-foreground">Effort</span>
        <span className="ml-2 font-medium">{value === null ? 'Default' : effortLabel(value)}</span>
        {value !== null && (
          <button
            type="button"
            onClick={() => onChange(null)}
            className="ml-auto rounded-control px-1.5 py-0.5 text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50"
          >
            Use default
          </button>
        )}
      </div>
      <div className="relative h-5">
        <input
          type="range"
          aria-label="Effort"
          aria-valuetext={value === null ? 'Default' : effortLabel(value)}
          min={0}
          max={efforts.length - 1}
          step={1}
          value={position}
          onChange={(e) => choose(Number(e.target.value))}
          // Landing on the resting position of an unset range changes nothing, so it fires no change event.
          onClick={() => !set && choose(position)}
          className="peer absolute inset-0 z-10 m-0 h-full w-full cursor-pointer opacity-0"
        />
        <div className="absolute inset-x-0 top-1/2 h-1.5 -translate-y-1/2 overflow-hidden rounded-full bg-glass-active">
          {set && <div className="h-full rounded-full bg-primary transition-[width]" style={{ width: stopAt(index, efforts.length) }} />}
        </div>
        {efforts.map((effort, i) => (
          <span
            key={effort}
            className={cn('absolute top-1/2 size-1 -translate-x-1/2 -translate-y-1/2 rounded-full', set && i < index ? 'bg-primary-foreground' : 'bg-tertiary-foreground')}
            style={{ left: stopAt(i, efforts.length) }}
          />
        ))}
        <span
          className={cn(
            'absolute top-1/2 size-4 -translate-x-1/2 -translate-y-1/2 rounded-full border border-glass-border bg-background shadow-glass transition-[left] peer-focus-visible:ring-[3px] peer-focus-visible:ring-ring/50',
            !set && 'opacity-0 peer-focus-visible:opacity-60',
          )}
          style={{ left: stopAt(position, efforts.length) }}
        />
      </div>
      <div className="flex justify-between text-[11px] text-muted-foreground">
        <span>Faster</span>
        <span>Smarter</span>
      </div>
    </div>
  )
}
