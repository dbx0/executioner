import type { JSX } from 'react'
import { BrandGlyph } from './BrandGlyph.js'

/**
 * The NotHoly mark: a red four-pointed star. Nominative use: the mark
 * identifies a NotHoly agent session. Self-contained inline SVG (no external
 * asset, no network). `className` controls sizing (e.g. `size-4`).
 */
export function NotHolyLogo({ className }: { className?: string }): JSX.Element {
  return (
    <BrandGlyph className={className} fill="#F90B2B">
      <path d="M12.11 1.11C13.19 8.07 15.81 10.77 22.54 11.89Q22.64 12 22.54 12.11C15.81 13.23 13.19 15.93 12.11 22.89Q12 23 11.89 22.89C10.81 15.93 8.19 13.23 1.46 12.11Q1.36 12 1.46 11.89C8.19 10.77 10.81 8.07 11.89 1.11Q12 1 12.11 1.11Z" />
    </BrandGlyph>
  )
}
