import type { JSX, ReactNode, RefObject } from 'react'
import { useLayoutEffect, useState } from 'react'
import { cn } from '../../lib/utils.js'
import { POPOVER_SURFACE } from './surface.js'

const GAP = 4
/** Kept clear between the list and the edge of the window. */
const MARGIN = 12
const MAX_HEIGHT = 320
/** With less room than this below the field, the list opens on the roomier side. */
const MIN_HEIGHT = 200

interface Place {
  left: number
  width: number
  maxHeight: number
  top?: number
  bottom?: number
}

/** Where a list hanging from a field at `rect` fits in a window `viewport` tall. */
export function placeList(rect: Pick<DOMRect, 'left' | 'top' | 'bottom' | 'width'>, viewport: number): Place {
  const below = viewport - rect.bottom - GAP - MARGIN
  const above = rect.top - GAP - MARGIN
  const side = { left: rect.left, width: rect.width }
  return below >= MIN_HEIGHT || below >= above
    ? { ...side, top: rect.bottom + GAP, maxHeight: Math.min(MAX_HEIGHT, below) }
    : { ...side, bottom: viewport - rect.top + GAP, maxHeight: Math.min(MAX_HEIGHT, above) }
}

/**
 * A list hanging from a text field inside a `Dialog`, free of the dialog's
 * scrolling and clipping. It stays in the dialog's tree, so focus and the wheel
 * keep working, and is fixed to the window instead. An ancestor with a transform
 * or a backdrop filter that does not fill the window would misplace it.
 */
export function AnchoredList({ anchor, children }: { anchor: RefObject<HTMLElement | null>; children: ReactNode }): JSX.Element {
  const [place, setPlace] = useState<Place | null>(null)

  useLayoutEffect(() => {
    const el = anchor.current
    if (el === null) return
    const measure = (): void => setPlace(placeList(el.getBoundingClientRect(), window.innerHeight))
    measure()
    // The field moves as the dialog grows around it, is scrolled, or the window changes.
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure)
    observer?.observe(el)
    const dialog = el.closest('[role="dialog"]')
    if (dialog !== null) observer?.observe(dialog)
    window.addEventListener('resize', measure)
    window.addEventListener('scroll', measure, true)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', measure)
      window.removeEventListener('scroll', measure, true)
    }
  }, [anchor])

  return (
    <div style={place ?? { visibility: 'hidden' }} className={cn(POPOVER_SURFACE, 'scrollbar-sleek fixed z-20 overflow-auto p-1')}>
      {children}
    </div>
  )
}
