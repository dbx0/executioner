import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { open, readdir, stat as statAsync } from 'node:fs/promises'
import path from 'node:path'
import { Hono } from 'hono'
import { z } from 'zod'
import type { Project } from '@exe/project'
import { confinePath } from '../infra/confine.js'
import { engineLog, errorFields } from '../infra/log.js'

/** What PUT /files takes: a path inside the engagement and its new text. */
const writeSchema = z.object({
  path: z.string().min(1),
  content: z.string(),
  /** Refuse to touch a file that already exists: "New File" must never overwrite. */
  create: z.boolean().optional(),
})
const pathSchema = z.object({ path: z.string().min(1) })
const transferSchema = z.object({ from: z.string().min(1), to: z.string().min(1) })

/** Folders a search never descends into: huge, and never what the operator means. */
const SEARCH_SKIP = new Set(['.git', 'node_modules'])
const SEARCH_MAX_RESULTS = 200
const SEARCH_MAX_ENTRIES = 20_000
const SEARCH_MAX_FILE_BYTES = 1_000_000
const SEARCH_BUDGET_MS = 3000
const SEARCH_LINE_CHARS = 200

export interface NameMatch {
  path: string
  type: 'file' | 'dir'
}
export interface ContentMatch {
  path: string
  /** 1-based line number. */
  line: number
  text: string
}

/** The text of a file worth searching, or null for a binary, oversized or unreadable one. */
async function searchableText(abs: string): Promise<string | null> {
  let handle
  try {
    handle = await open(abs, 'r')
    const { size } = await handle.stat()
    if (size === 0 || size > SEARCH_MAX_FILE_BYTES) return null
    const buffer = Buffer.alloc(size)
    const { bytesRead } = await handle.read(buffer, 0, size, 0)
    const bytes = buffer.subarray(0, bytesRead)
    // A NUL in the head is the usual tell of a binary.
    if (bytes.subarray(0, 8000).includes(0)) return null
    return bytes.toString('utf8')
  } catch {
    return null
  } finally {
    await handle?.close().catch(() => undefined)
  }
}

/**
 * Walk the engagement for a name or content match. Symlinks are never followed
 * or read: one inside the root can point anywhere on the machine. Bounded by a
 * result cap, an entry cap and a time budget, so a huge tree answers partially
 * (`truncated`) instead of hanging the engine.
 */
async function searchTree(
  root: string,
  query: string,
  kind: 'name' | 'content',
): Promise<{ names: NameMatch[]; matches: ContentMatch[]; truncated: boolean }> {
  const needle = query.toLowerCase()
  const names: NameMatch[] = []
  const matches: ContentMatch[] = []
  const deadline = Date.now() + SEARCH_BUDGET_MS
  let seen = 0
  let truncated = false
  const queue: string[] = ['']

  const full = (): boolean => names.length >= SEARCH_MAX_RESULTS || matches.length >= SEARCH_MAX_RESULTS

  while (queue.length > 0 && !truncated) {
    const rel = queue.shift() as string
    let dirents
    try {
      dirents = await readdir(path.join(root, rel), { withFileTypes: true })
    } catch {
      continue
    }
    dirents.sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()))
    for (const d of dirents) {
      if (d.isSymbolicLink()) continue
      const isDir = d.isDirectory()
      if (!isDir && !d.isFile()) continue
      if (++seen > SEARCH_MAX_ENTRIES || Date.now() > deadline || full()) {
        truncated = true
        break
      }
      const childRel = rel === '' ? d.name : `${rel}/${d.name}`
      if (isDir) {
        if (SEARCH_SKIP.has(d.name)) continue
        queue.push(childRel)
      }
      if (kind === 'name') {
        if (d.name.toLowerCase().includes(needle)) names.push({ path: childRel, type: isDir ? 'dir' : 'file' })
        continue
      }
      if (isDir) continue
      const text = await searchableText(path.join(root, childRel))
      if (text === null || !text.toLowerCase().includes(needle)) continue
      const lines = text.split('\n')
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i] as string
        if (!line.toLowerCase().includes(needle)) continue
        if (matches.length >= SEARCH_MAX_RESULTS) {
          truncated = true
          break
        }
        // Keep the hit on screen when the line is long (a minified bundle).
        const at = line.toLowerCase().indexOf(needle)
        const start = Math.max(0, Math.min(at - 40, line.length - SEARCH_LINE_CHARS))
        matches.push({ path: childRel, line: i + 1, text: line.slice(start, start + SEARCH_LINE_CHARS).trim() })
      }
    }
  }
  return { names, matches, truncated }
}

/**
 * File browser and manager rooted at the engagement directory. Mounted under the
 * bearer-guarded /api router. Every path is resolved against project.root and
 * rejected if it escapes the root, as written or through a symlink, so the
 * client can never read or write outside the engagement folder.
 */
export function filesRoutes(project: Project): Hono {
  const app = new Hono()
  const root = path.resolve(project.root)

  const resolve = (rel: string): { abs: string; rel: string } | null => confinePath(root, rel)

  app.get('/files', (c) => {
    const requested = c.req.query('path') ?? ''
    const target = resolve(requested)
    if (target === null) return c.json({ error: 'invalid path' }, 400)

    let dirents
    try {
      const stat = statSync(target.abs)
      if (!stat.isDirectory()) return c.json({ error: 'not found' }, 404)
      dirents = readdirSync(target.abs, { withFileTypes: true })
    } catch {
      return c.json({ error: 'not found' }, 404)
    }

    const entries = dirents
      .map((d) => {
        try {
          const type: 'file' | 'dir' = d.isDirectory() ? 'dir' : 'file'
          return { name: d.name, type }
        } catch {
          return null
        }
      })
      .filter((e): e is { name: string; type: 'file' | 'dir' } => e !== null)
      .sort((a, b) => {
        if (a.type !== b.type) return a.type === 'dir' ? -1 : 1
        return a.name.toLowerCase().localeCompare(b.name.toLowerCase())
      })

    return c.json({ path: target.rel, entries })
  })

  app.get('/files/read', (c) => {
    const CAP = 200_000
    const requested = c.req.query('path') ?? ''
    if (requested === '') return c.json({ error: 'not found' }, 404)
    const target = resolve(requested)
    if (target === null) return c.json({ error: 'invalid path' }, 400)

    let stat
    try {
      stat = statSync(target.abs)
    } catch {
      return c.json({ error: 'not found' }, 404)
    }
    if (stat.isDirectory()) return c.json({ error: 'not a file' }, 400)

    let content
    try {
      content = readFileSync(target.abs, 'utf8')
    } catch {
      return c.json({ error: 'not found' }, 404)
    }

    const truncated = content.length > CAP
    if (truncated) content = content.slice(-CAP)
    return c.json({
      path: target.rel,
      content,
      truncated,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
    })
  })

  /**
   * Cheap change hint for an open editor tab: mtime and size without reading the
   * bytes. Guarded exactly like /files/read — the client polls this while a file
   * is open, so it must stay as cheap as a stat call and never leak outside the
   * engagement root.
   */
  app.get('/files/stat', (c) => {
    const requested = c.req.query('path') ?? ''
    if (requested === '') return c.json({ error: 'not found' }, 404)
    const target = resolve(requested)
    if (target === null) return c.json({ error: 'invalid path' }, 400)

    let stat
    try {
      stat = statSync(target.abs)
    } catch {
      return c.json({ error: 'not found' }, 404)
    }
    if (stat.isDirectory()) return c.json({ error: 'not a file' }, 400)

    return c.json({ path: target.rel, mtimeMs: stat.mtimeMs, size: stat.size })
  })

  /**
   * Write a text file back into the engagement. The path is resolved and
   * root-guarded exactly like the read route (traversal escapes are rejected).
   * We refuse to write over a directory, and refuse to create arbitrary new
   * trees: the target's parent directory must already exist (so writing a brand
   * new file into an existing folder is fine, but scattering nested paths is not).
   */
  app.put('/files', async (c) => {
    const parsed = writeSchema.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) return c.json({ error: 'invalid body' }, 400)
    const target = resolve(parsed.data.path)
    const { content } = parsed.data
    const create = parsed.data.create === true
    if (target === null || target.rel === '') return c.json({ error: 'invalid path' }, 400)

    try {
      // Overwriting an existing file is fine; overwriting a directory is not.
      if (statSync(target.abs).isDirectory()) return c.json({ error: 'not a file' }, 400)
      if (create) return c.json({ error: 'already exists' }, 409)
    } catch {
      // The file doesn't exist yet — allowed only when its parent dir already does.
      const parent = path.dirname(target.abs)
      try {
        if (!statSync(parent).isDirectory()) return c.json({ error: 'invalid path' }, 400)
      } catch {
        return c.json({ error: 'invalid path' }, 400)
      }
    }

    let written
    try {
      // `wx` closes the gap between the check above and the write for a create.
      writeFileSync(target.abs, content, { encoding: 'utf8', flag: create ? 'wx' : 'w' })
      // The client rebaselines its changed-on-disk detection from this stat, so
      // it has to describe the bytes we just wrote — re-stat rather than reuse
      // any value read earlier.
      written = statSync(target.abs)
    } catch (e) {
      engineLog.warn('files', 'File write failed', errorFields(e))
      return c.json({ error: 'write failed' }, 500)
    }
    return c.json({
      path: target.rel,
      ok: true,
      mtimeMs: written.mtimeMs,
      size: written.size,
    })
  })

  /** Whether `abs` exists and is a directory. */
  const isDir = (abs: string): boolean => {
    try {
      return statSync(abs).isDirectory()
    } catch {
      return false
    }
  }

  /** Create one folder. Like a new file, only inside a folder that already exists. */
  app.post('/files/mkdir', async (c) => {
    const parsed = pathSchema.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) return c.json({ error: 'invalid body' }, 400)
    const target = resolve(parsed.data.path)
    if (target === null || target.rel === '') return c.json({ error: 'invalid path' }, 400)
    if (existsSync(target.abs)) return c.json({ error: 'already exists' }, 409)
    if (!isDir(path.dirname(target.abs))) return c.json({ error: 'invalid path' }, 400)
    try {
      mkdirSync(target.abs)
    } catch (e) {
      engineLog.warn('files', 'Folder create failed', errorFields(e))
      return c.json({ error: 'create failed' }, 500)
    }
    return c.json({ path: target.rel, ok: true })
  })

  /**
   * Resolve a rename/move or a copy: both ends inside the root, the source
   * present, the destination free and inside an existing folder, and never a
   * folder into itself. Returns the HTTP error to send, or the two ends.
   */
  const transfer = (
    body: unknown,
  ):
    | { error: string; status: 400 | 404 | 409 }
    | { from: { abs: string; rel: string }; to: { abs: string; rel: string } } => {
    const parsed = transferSchema.safeParse(body)
    if (!parsed.success) return { error: 'invalid body', status: 400 }
    const from = resolve(parsed.data.from)
    const to = resolve(parsed.data.to)
    if (from === null || to === null || from.rel === '' || to.rel === '') return { error: 'invalid path', status: 400 }
    if (!existsSync(from.abs)) return { error: 'not found', status: 404 }
    if (to.abs === from.abs || to.abs.startsWith(from.abs + path.sep)) return { error: 'invalid path', status: 400 }
    if (existsSync(to.abs)) return { error: 'already exists', status: 409 }
    if (!isDir(path.dirname(to.abs))) return { error: 'invalid path', status: 400 }
    return { from, to }
  }

  /** Rename or move a file or folder. Never replaces what is already at the destination. */
  app.post('/files/move', async (c) => {
    const ends = transfer(await c.req.json().catch(() => null))
    if ('error' in ends) return c.json({ error: ends.error }, ends.status)
    try {
      renameSync(ends.from.abs, ends.to.abs)
    } catch (e) {
      engineLog.warn('files', 'Move failed', errorFields(e))
      return c.json({ error: 'move failed' }, 500)
    }
    return c.json({ from: ends.from.rel, path: ends.to.rel, ok: true })
  })

  /** Copy a file, or a folder with everything in it. Never replaces what is already there. */
  app.post('/files/copy', async (c) => {
    const ends = transfer(await c.req.json().catch(() => null))
    if ('error' in ends) return c.json({ error: ends.error }, ends.status)
    try {
      cpSync(ends.from.abs, ends.to.abs, { recursive: true, errorOnExist: true, force: false })
    } catch (e) {
      engineLog.warn('files', 'Copy failed', errorFields(e))
      return c.json({ error: 'copy failed' }, 500)
    }
    return c.json({ from: ends.from.rel, path: ends.to.rel, ok: true })
  })

  /**
   * Find entries by name (`kind=name`, the default) or lines by content
   * (`kind=content`) anywhere under the root. Case-insensitive substring match.
   */
  app.get('/files/search', async (c) => {
    const q = (c.req.query('q') ?? '').trim()
    const kind = c.req.query('kind') === 'content' ? 'content' : 'name'
    if (q === '') return c.json({ query: q, kind, names: [], matches: [], truncated: false })
    try {
      await statAsync(root)
    } catch {
      return c.json({ error: 'not found' }, 404)
    }
    const found = await searchTree(root, q, kind)
    return c.json({ query: q, kind, ...found })
  })

  return app
}
