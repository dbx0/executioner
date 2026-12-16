/**
 * The Google Antigravity mark: an arch with flared feet, blue at the base and
 * Google's warm colors across the top. This is nominative use: the mark
 * identifies an Antigravity agent session. Self-contained inline SVG (no
 * external asset, no network). `className` controls sizing (e.g. `size-4`).
 */
import type { JSX } from 'react'
import { BrandGlyph } from './BrandGlyph.js'

const ARCH =
  'M12 3c3.1 0 4.7 3 5.8 6.8 1 3.4 2 6.1 3.7 8 .9 1 .6 2.2-.4 2.3-1.2.1-2.4-.9-3.7-2.7-1.7-2.4-3.2-4.2-5.4-4.2s-3.7 1.8-5.4 4.2c-1.3 1.8-2.5 2.8-3.7 2.7-1-.1-1.3-1.3-.4-2.3 1.7-1.9 2.7-4.6 3.7-8C7.3 6 8.9 3 12 3Z'

export function AntigravityLogo({ className }: { className?: string }): JSX.Element {
  return (
    <BrandGlyph className={className}>
      <defs>
        <linearGradient id="antigravityLogoTop" x1="7" y1="8" x2="17" y2="8" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#34A853" />
          <stop offset="0.4" stopColor="#FBBC04" />
          <stop offset="0.75" stopColor="#EA4335" />
        </linearGradient>
        <linearGradient id="antigravityLogoBase" x1="12" y1="4.5" x2="12" y2="12.5" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#3186FF" stopOpacity="0" />
          <stop offset="1" stopColor="#3186FF" />
        </linearGradient>
      </defs>
      <path fill="url(#antigravityLogoTop)" d={ARCH} />
      <path fill="url(#antigravityLogoBase)" d={ARCH} />
    </BrandGlyph>
  )
}
