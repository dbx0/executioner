import { realpathSync } from 'node:fs'
import path from 'node:path'

/** True when `abs` is `root` itself or lies beneath it. */
function isWithin(root: string, abs: string): boolean {
  return abs === root || abs.startsWith(root.endsWith(path.sep) ? root : root + path.sep)
}

/**
 * The absolute path of an engagement-relative entry, or null when it would
 * leave the engagement folder, as written or through a symlinked folder on the
 * way. The entry itself is not followed: trashing or revealing a link acts on
 * the link, which is what the operator pointed at.
 *
 * `allowRoot` lets the engagement folder itself through (revealing it is fine,
 * trashing it never is).
 */
export function engagementEntry(root: string, rel: string, allowRoot = false): string | null {
  const base = path.resolve(root)
  const abs = path.resolve(base, rel)
  if (!isWithin(base, abs)) return null
  if (abs === base) return allowRoot ? base : null
  try {
    const realBase = realpathSync(base)
    const realParent = realpathSync(path.dirname(abs))
    if (!isWithin(realBase, realParent)) return null
  } catch {
    return null
  }
  return abs
}
