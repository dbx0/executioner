import type { FileEntry } from '../../api/files.js'

/** Pure helpers for the explorer tree: paths, names, and the flat list of visible rows. */

/** Join a child name onto its parent directory path (root parent is ''). */
export function joinPath(parent: string, name: string): string {
  return parent === '' ? name : `${parent}/${name}`
}

/** The directory holding `path` ('' for a top-level entry). */
export function parentOf(path: string): string {
  const cut = path.lastIndexOf('/')
  return cut === -1 ? '' : path.slice(0, cut)
}

export function baseName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1)
}

/** Whether `path` is `ancestor` or lies under it. */
export function isUnder(path: string, ancestor: string): boolean {
  return path === ancestor || path.startsWith(`${ancestor}/`)
}

/** The same place after `from` was renamed or moved to `to`; unrelated paths come back unchanged. */
export function remapPath(path: string, from: string, to: string): string {
  return isUnder(path, from) ? to + path.slice(from.length) : path
}

/** Why a typed name cannot be used, or null when it can. `taken` holds the sibling names. */
export function nameProblem(name: string, taken: readonly string[]): string | null {
  const trimmed = name.trim()
  if (trimmed === '') return 'A name is required.'
  if (trimmed === '.' || trimmed === '..') return 'That name is reserved.'
  if (/[/\\]/.test(trimmed)) return 'A name cannot contain a slash.'
  if (taken.includes(trimmed)) return 'That name is already taken here.'
  return null
}

/**
 * A free name for a copy next to the original: "notes copy.txt", then
 * "notes copy 2.txt". The suffix goes before the extension so the copy keeps
 * its file type.
 */
export function copyName(name: string, taken: readonly string[]): string {
  const dot = name.lastIndexOf('.')
  // A leading dot is a dotfile, not an extension.
  const stem = dot > 0 ? name.slice(0, dot) : name
  const ext = dot > 0 ? name.slice(dot) : ''
  for (let n = 1; ; n++) {
    const candidate = `${stem} copy${n === 1 ? '' : ` ${String(n)}`}${ext}`
    if (!taken.includes(candidate)) return candidate
  }
}

/** How much of a name a rename pre-selects: the stem, so typing keeps the extension. */
export function stemLength(name: string): number {
  const dot = name.lastIndexOf('.')
  return dot > 0 ? dot : name.length
}

export interface TreeRow {
  path: string
  name: string
  type: 'file' | 'dir'
  depth: number
}

/** The rows on screen, top to bottom: every loaded entry whose ancestors are all expanded. */
export function visibleRows(dirs: Record<string, FileEntry[]>, expanded: ReadonlySet<string>): TreeRow[] {
  const rows: TreeRow[] = []
  const walk = (parent: string, depth: number): void => {
    for (const entry of dirs[parent] ?? []) {
      const path = joinPath(parent, entry.name)
      rows.push({ path, name: entry.name, type: entry.type, depth })
      if (entry.type === 'dir' && expanded.has(path)) walk(path, depth + 1)
    }
  }
  walk('', 0)
  return rows
}

/** An absolute path for the clipboard, in the separator the engagement root already uses. */
export function absolutePath(root: string, rel: string): string {
  if (rel === '') return root
  const sep = root.includes('\\') && !root.includes('/') ? '\\' : '/'
  return root.replace(/[/\\]+$/, '') + sep + rel.split('/').join(sep)
}
