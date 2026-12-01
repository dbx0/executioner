import type { JSX } from 'react'
import { useRef } from 'react'
import { cn } from '../lib/utils.js'

/**
 * A one-time code as a row of single-character boxes, the way the sites that
 * send these codes draw them. Typing moves to the next box, Backspace steps
 * back, and a pasted code fills the row from the box it lands in. The value is
 * one string; the boxes are only how it is entered.
 */
export function CodeBoxes({
  length,
  value,
  onChange,
  onComplete,
  disabled = false,
}: {
  length: number
  value: string
  onChange: (value: string) => void
  /** Enter on a full row. */
  onComplete?: () => void
  disabled?: boolean
}): JSX.Element {
  const boxes = useRef<(HTMLInputElement | null)[]>([])
  const chars = Array.from({ length }, (_, i) => value[i] ?? '')
  const focus = (i: number): void => boxes.current[Math.min(Math.max(i, 0), length - 1)]?.focus()

  /** Put `text` in starting at box `at`, dropping anything that is not a letter or digit. */
  const write = (at: number, text: string): void => {
    const clean = text.replace(/[^0-9a-z]/gi, '')
    if (clean === '') return
    const next = (value.slice(0, at) + clean + value.slice(at + clean.length)).slice(0, length)
    onChange(next)
    focus(at + clean.length)
  }

  return (
    <div role="group" aria-label={`${String(length)}-character code`} className="flex justify-center gap-2">
      {chars.map((char, i) => (
        <input
          key={i}
          ref={(el) => {
            boxes.current[i] = el
          }}
          aria-label={`Character ${String(i + 1)} of ${String(length)}`}
          inputMode="numeric"
          autoComplete="off"
          spellCheck={false}
          autoFocus={i === 0}
          disabled={disabled}
          maxLength={length}
          value={char}
          onFocus={(e) => e.target.select()}
          onChange={(e) => write(i, e.target.value)}
          onPaste={(e) => {
            e.preventDefault()
            write(i, e.clipboardData.getData('text'))
          }}
          onKeyDown={(e) => {
            if (e.key === 'Backspace') {
              e.preventDefault()
              // Clear this box, or the one before it when this one is already empty.
              const at = char !== '' ? i : i - 1
              if (at < 0) return
              onChange(value.slice(0, at))
              focus(at)
            } else if (e.key === 'ArrowLeft') {
              e.preventDefault()
              focus(i - 1)
            } else if (e.key === 'ArrowRight') {
              e.preventDefault()
              focus(i + 1)
            } else if (e.key === 'Enter' && value.length === length) {
              e.preventDefault()
              onComplete?.()
            }
          }}
          className={cn(
            'h-12 w-10 rounded-[10px] border border-glass-border bg-glass text-center font-mono text-[20px] tabular-nums outline-none transition-colors',
            'focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:opacity-50',
            length > 6 && 'h-11 w-9 text-[18px]',
          )}
        />
      ))}
    </div>
  )
}
